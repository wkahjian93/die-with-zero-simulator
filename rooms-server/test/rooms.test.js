import { describe, it, expect, beforeEach } from 'vitest';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import { handleOwner } from '../src/owner.js';
import { ownerEmail } from '../src/auth.js';
import { RECONNECT_MS, RESULTS_MS, RETENTION_MS } from '../src/workshop.js';

const BASE = 'https://rooms.test';
const stub = () => env.WORKSHOP.get(env.WORKSHOP.idFromName('main'));
const inDO = fn => runInDurableObject(stub(), inst => fn(inst));

async function call(method, path, { token, body, headers } = {}) {
  const res = await SELF.fetch(BASE + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, headers: res.headers };
}
const post = (path, token, body) => call('POST', path, { token, body: body || {} });
const get = (path, token) => call('GET', path, { token });

async function student(name) {
  const r = await post('/api/session', null, { name });
  expect(r.status).toBe(200);
  return { name, token: r.json.token, id: r.json.session.id };
}
const createRoom = async (leader, name) => (await post('/api/rooms', leader.token, { name })).json.room;
// Builds a room with `n` accepted players, all ready.
async function fullRoom(n, name = 'Room ' + crypto.randomUUID().slice(0, 8)) {
  const leader = await student('Leader');
  const room = await createRoom(leader, name);
  const others = [];
  for (let i = 1; i < n; i++) {
    const s = await student('P' + i);
    await post(`/api/rooms/${room.id}/join`, s.token);
    await post(`/api/rooms/${room.id}/members/${s.id}/approve`, leader.token);
    await post(`/api/rooms/${room.id}/ready`, s.token, { ready: true });
    others.push(s);
  }
  return { leader, room, others };
}
const status = async token => (await get('/api/me', token)).json.room?.status;
async function playing(n = 2) {
  const r = await fullRoom(n);
  if (n < 5) await post(`/api/rooms/${r.room.id}/submit`, r.leader.token);
  await stub().ownerApprove(r.room.id);
  await post(`/api/rooms/${r.room.id}/start`, r.leader.token);
  return r;
}

beforeEach(async () => {
  await stub().ownerEndWorkshop();
  await inDO(i => { i.clockOffset = 0; });
  await stub().ownerOpenWorkshop();
});

describe('room flow', () => {
  it('runs name, room, leader approval, 5 ready, Owner, start', async () => {
    const { leader, room, others } = await fullRoom(5);
    expect(others).toHaveLength(4);
    expect(await status(leader.token)).toBe('awaiting_owner');
    expect((await post(`/api/rooms/${room.id}/start`, leader.token)).status).toBe(409);
    expect((await stub().ownerApprove(room.id)).ok).toBe(true);
    expect(await status(others[0].token)).toBe('approved');
    const s = await post(`/api/rooms/${room.id}/start`, leader.token);
    expect(s.status).toBe(200);
    expect(s.json.names).toEqual(['Leader', 'P1', 'P2', 'P3', 'P4']);
    expect(await status(leader.token)).toBe('playing');
  });
  it('lists only open rooms that have seats', async () => {
    const { room: full } = await fullRoom(5);
    const a = await student('A'), open = await createRoom(a, 'Open room'), b = await student('B');
    const list = (await get('/api/rooms', b.token)).json.rooms.map(r => r.id);
    expect(list).toContain(open.id);
    expect(list).not.toContain(full.id);
  });
  it('rejects duplicate live room names and a second room for one player', async () => {
    const a = await student('A'), b = await student('B');
    await createRoom(a, 'Table 1');
    expect((await post('/api/rooms', b.token, { name: 'table 1' })).status).toBe(409);
    expect((await post('/api/rooms', a.token, { name: 'Other' })).json.code).toBe('already_in_room');
  });
  it('stops a sixth player and a rejected player rejoining', async () => {
    const { leader, room } = await fullRoom(4);
    const five = await student('Five'), six = await student('Six'), no = await student('No');
    await post(`/api/rooms/${room.id}/join`, five.token);
    await post(`/api/rooms/${room.id}/join`, six.token);
    await post(`/api/rooms/${room.id}/join`, no.token);
    await post(`/api/rooms/${room.id}/members/${five.id}/approve`, leader.token);
    expect((await post(`/api/rooms/${room.id}/members/${six.id}/approve`, leader.token)).json.code).toBe('room_full');
    await post(`/api/rooms/${room.id}/members/${no.id}/reject`, leader.token);
    expect((await get('/api/me', no.token)).json.room).toBe(null);
    expect((await get('/api/me', no.token)).json.notice).toMatch(/did not accept/);
    expect((await post(`/api/rooms/${room.id}/join`, no.token)).json.code).toBe('cannot_rejoin');
  });
  it('lets a smaller room go to the Owner only when everyone is ready', async () => {
    const leader = await student('L'), room = await createRoom(leader, 'Small'), p = await student('P');
    expect((await post(`/api/rooms/${room.id}/submit`, leader.token)).json.code).toBe('too_few');
    await post(`/api/rooms/${room.id}/join`, p.token);
    await post(`/api/rooms/${room.id}/members/${p.id}/approve`, leader.token);
    expect((await post(`/api/rooms/${room.id}/submit`, leader.token)).json.code).toBe('not_ready');
    await post(`/api/rooms/${room.id}/ready`, p.token, { ready: true });
    expect((await post(`/api/rooms/${room.id}/submit`, leader.token)).status).toBe(200);
    expect(await status(p.token)).toBe('awaiting_owner');
  });
  it('sends a room back to forming if a player un-readies or leaves before approval', async () => {
    const { leader, room, others } = await fullRoom(5);
    await post(`/api/rooms/${room.id}/ready`, others[0].token, { ready: false });
    expect(await status(leader.token)).toBe('lobby');
    expect((await stub().ownerApprove(room.id)).ok).toBe(false);
    await post(`/api/rooms/${room.id}/ready`, others[0].token, { ready: true });
    expect(await status(leader.token)).toBe('awaiting_owner');
    await post(`/api/rooms/${room.id}/leave`, others[1].token);
    expect(await status(leader.token)).toBe('lobby');
  });
  it('passes leadership on when the leader leaves, and closes an empty room', async () => {
    const { leader, room, others } = await fullRoom(2);
    await post(`/api/rooms/${room.id}/leave`, leader.token);
    expect((await get('/api/me', others[0].token)).json.room.isLeader).toBe(true);
    await post(`/api/rooms/${room.id}/leave`, others[0].token);
    expect((await stub().ownerOverview()).rooms.find(r => r.id === room.id).status).toBe('abandoned');
  });
});

describe('access rules', () => {
  it('never approves a room automatically', async () => {
    const { room } = await fullRoom(5);
    expect((await stub().ownerOverview()).rooms.find(r => r.id === room.id).status).toBe('awaiting_owner');
  });
  it('blocks every start attempt before Owner approval', async () => {
    const leader = await student('L'), room = await createRoom(leader, 'Sneaky');
    expect((await post(`/api/rooms/${room.id}/start`, leader.token)).status).toBe(409);
    expect((await post(`/api/rooms/${room.id}/state`, leader.token, { version: 1, state: { phase: 'intro' } })).status).toBe(409);
  });
  it('lets only the leader submit or save the game', async () => {
    const { room, others } = await fullRoom(2);
    expect((await post(`/api/rooms/${room.id}/submit`, others[0].token)).json.code).toBe('not_leader');
    const p = await playing(2);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.others[0].token, { version: 1, state: { phase: 'intro' } })).json.code).toBe('not_your_turn');
  });
  it('blocks outsiders and bad tokens from a room', async () => {
    const p = await playing(2), out = await student('Out');
    expect((await get(`/api/rooms/${p.room.id}/state`, out.token)).status).toBe(403);
    expect((await get(`/api/rooms/${p.room.id}/state`, 'made-up-token')).status).toBe(401);
    expect((await get(`/api/rooms/${p.room.id}/state`)).status).toBe(401);
    expect((await get('/api/me', 'a'.repeat(43))).status).toBe(401);
  });
  it('ignores approval flags sent by a client', async () => {
    const leader = await student('L'), room = await createRoom(leader, 'Flags');
    await post(`/api/rooms/${room.id}/start`, leader.token, { approved: true, status: 'approved', owner: true });
    expect(await status(leader.token)).toBe('lobby');
  });
  it('has no Owner routes on the student address', async () => {
    const { room } = await fullRoom(5);
    for (const path of [`/api/rooms/${room.id}/approve`, `/api/rooms/${room.id}/revoke`, '/api/workshop/end', '/api/overview', '/owner', '/']) {
      expect((await SELF.fetch(BASE + path, { method: 'POST', body: '{}' })).status).toBeGreaterThanOrEqual(400);
      expect((await SELF.fetch(BASE + path)).status).toBeGreaterThanOrEqual(400);
    }
    const a = await student('Any');
    for (const act of ['approve', 'revoke', 'reject']) expect((await post(`/api/rooms/${room.id}/${act}`, a.token)).status).toBe(404);
    expect((await post('/api/workshop/end', a.token)).status).toBe(404);
    expect((await stub().ownerOverview()).rooms.find(r => r.id === room.id).status).toBe('awaiting_owner');
  });
  it('stores only a hash of the session token', async () => {
    const s = await student('Hash');
    const row = await inDO(i => i.first(`SELECT token_hash FROM sessions WHERE id=?`, s.id));
    expect(row.token_hash).not.toBe(s.token);
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.token.length).toBeGreaterThanOrEqual(43);
  });
  it('blocks other websites but allows the game site', async () => {
    const bad = await call('GET', '/api/status', { headers: { Origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    const good = await call('GET', '/api/status', { headers: { Origin: 'https://wkahjian93.github.io' } });
    expect(good.headers.get('Access-Control-Allow-Origin')).toBe('https://wkahjian93.github.io');
  });
});

describe('Owner actions', () => {
  it('reject is final', async () => {
    const { leader, room } = await fullRoom(5);
    await stub().ownerReject(room.id);
    expect((await get('/api/me', leader.token)).json.room.notice).toMatch(/did not approve/);
    expect((await stub().ownerApprove(room.id)).ok).toBe(false);
    expect((await post(`/api/rooms/${room.id}/start`, leader.token)).status).toBe(409);
  });
  it('revoke stops a running game at once and it cannot restart', async () => {
    const p = await playing(2);
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'intro' } });
    await stub().ownerRevoke(p.room.id);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 2, state: { phase: 'turn' } })).status).toBe(409);
    expect((await get(`/api/rooms/${p.room.id}/state`, p.others[0].token)).status).toBe(409);
    expect((await post(`/api/rooms/${p.room.id}/start`, p.leader.token)).status).toBe(409);
    expect((await stub().ownerApprove(p.room.id)).ok).toBe(false);
  });
  it('End Workshop locks everyone out at once and new sessions are refused', async () => {
    const p = await playing(2), q = await fullRoom(5);
    expect((await stub().ownerEndWorkshop()).ok).toBe(true);
    for (const t of [p.leader.token, p.others[0].token, q.leader.token]) expect((await get('/api/me', t)).status).toBe(401);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'intro' } })).status).toBe(401);
    expect((await post('/api/session', null, { name: 'Late' })).json.code).toBe('workshop_closed');
    const live = (await stub().ownerOverview()).rooms.filter(r => ['lobby', 'awaiting_owner', 'approved', 'playing'].includes(r.status));
    expect(live).toHaveLength(0);
  });
  it('old sessions stay dead after a new workshop opens, and new rooms need new approval', async () => {
    const p = await playing(2);
    await stub().ownerEndWorkshop();
    await stub().ownerOpenWorkshop();
    expect((await get('/api/me', p.leader.token)).status).toBe(401);
    const fresh = await fullRoom(5);
    expect(await status(fresh.leader.token)).toBe('awaiting_owner');
    expect((await post(`/api/rooms/${fresh.room.id}/start`, fresh.leader.token)).status).toBe(409);
  });
});

describe('game state and recovery', () => {
  it('recovers the same game after a refresh, for leader and viewers', async () => {
    const p = await playing(3), game = { phase: 'turn', round: 2, players: [{ name: 'Leader', M: 7 }] };
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: game });
    const me = (await get('/api/me', p.leader.token)).json;
    expect(me.room.status).toBe('playing');
    const a = (await get(`/api/rooms/${p.room.id}/state`, p.leader.token)).json;
    const b = (await get(`/api/rooms/${p.room.id}/state`, p.others[1].token)).json;
    expect(a.state).toEqual(game);
    expect(b.state).toEqual(game);
    expect(a.leader).toBe(true);
    expect(b.leader).toBe(false);
  });
  it('refuses out-of-order saves', async () => {
    const p = await playing(2);
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'intro' } });
    const r = await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'turn' } });
    expect(r.status).toBe(409);
    expect(r.json.version).toBe(1);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 5, state: { phase: 'turn' } })).status).toBe(409);
  });
  it('refuses oversized or malformed state', async () => {
    const p = await playing(2);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: 'nope' })).status).toBe(400);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'x', pad: 'y'.repeat(300 * 1024) } })).status).toBe(413);
  });
  it('a completed room expires and cannot be restarted or written to', async () => {
    const p = await playing(2);
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'final', players: [] } });
    expect(await status(p.leader.token)).toBe('completed');
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 2, state: { phase: 'turn' } })).status).toBe(409);
    expect((await post(`/api/rooms/${p.room.id}/start`, p.leader.token)).status).toBe(409);
    expect((await stub().ownerApprove(p.room.id)).ok).toBe(false);
    expect((await get(`/api/rooms/${p.room.id}/state`, p.others[0].token)).status).toBe(200);
    await inDO(i => { i.clockOffset = RESULTS_MS + 1000; i.sweep(); });
    const me = (await get('/api/me', p.leader.token)).json;
    expect(me.room).toBe(null);
    expect(me.notice).toMatch(/finished/);
    expect((await get(`/api/rooms/${p.room.id}/state`, p.leader.token)).status).toBe(403);
  });
  it('a player from a finished room needs new approval for a new room', async () => {
    const p = await playing(2);
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'final', players: [] } });
    const next = await post('/api/rooms', p.leader.token, { name: 'Second game' });
    expect(next.json.room.status).toBe('lobby');
    expect((await post(`/api/rooms/${next.json.room.id}/start`, p.leader.token)).status).toBe(409);
  });
});

describe('each player on their own phone', () => {
  const save = (p, who, version, state) => post(`/api/rooms/${p.room.id}/state`, who.token, { version, state });
  const turn = cur => ({ phase: 'turn', cur, players: [] });

  it('gives control to the player on turn, and back to the leader between turns', async () => {
    const p = await playing(3), [one, two] = p.others;
    expect((await save(p, p.leader, 1, { phase: 'intro', cur: -1 })).json.controller).toBe(p.leader.id);
    expect((await save(p, p.leader, 2, turn(0))).json.controller).toBe(p.leader.id);
    expect((await save(p, p.leader, 3, turn(1))).json.controller).toBe(one.id);
    expect((await save(p, p.leader, 4, turn(1))).json.code).toBe('not_your_turn');
    expect((await save(p, two, 4, turn(1))).json.code).toBe('not_your_turn');
    expect((await save(p, one, 4, { phase: 'risk', cur: 1 })).status).toBe(200);
    expect((await save(p, one, 5, turn(2))).json.controller).toBe(two.id);
    expect((await get('/api/me', two.token)).json.room.controller).toBe(two.id);
    expect((await save(p, two, 6, { phase: 'roundEnd', cur: 2 })).json.controller).toBe(p.leader.id);
  });
  it('tells each phone its seat', async () => {
    const p = await playing(3);
    expect((await get('/api/me', p.leader.token)).json.room.seat).toBe(0);
    expect((await get('/api/me', p.others[1].token)).json.room.seat).toBe(2);
  });
  it('lets only the leader end the game early', async () => {
    const p = await playing(2);
    await save(p, p.leader, 1, turn(1));
    expect((await save(p, p.others[0], 2, { phase: 'final', players: [] })).json.code).toBe('not_leader');
  });
  it('lets the leader cover a player who has gone away, until they return', async () => {
    const p = await playing(2), [one] = p.others;
    await save(p, p.leader, 1, turn(1));
    await runInDurableObject(stub(), s => { s.sql.exec(`UPDATE sessions SET last_seen=0 WHERE id=?`, one.id); });
    expect((await get('/api/me', p.leader.token)).json.room.controller).toBe(p.leader.id);
    expect((await save(p, p.leader, 2, turn(1))).status).toBe(200);
    await get('/api/me', one.token);
    expect((await get('/api/me', p.leader.token)).json.room.controller).toBe(one.id);
    expect((await save(p, p.leader, 3, turn(1))).json.code).toBe('not_your_turn');
  });
  it('refuses markup in names and game state', async () => {
    const s = await student('<img src=x>');
    expect((await get('/api/me', s.token)).json.session.name).not.toContain('<');
    const p = await playing(2);
    expect((await save(p, p.leader, 1, { phase: 'intro', note: '<script>' })).json.code).toBe('bad_state');
  });
});

describe('Option B dare vote', () => {
  const save = (p, who, version, state) => post(`/api/rooms/${p.room.id}/state`, who.token, { version, state });
  const vote = (p, who, pass) => post(`/api/rooms/${p.room.id}/vote`, who.token, { pass });
  const dare = cur => ({ phase: 'turn', cur, pending: { k: 'career', dare: 3 }, players: [] });
  const tally = async who => (await get('/api/me', who.token)).json.room.vote;

  it('stops the player on the dare from voting, and passes at 50% of the others', async () => {
    const p = await playing(5), [a, b, c, d] = p.others;
    await save(p, p.leader, 1, dare(0));
    expect((await vote(p, p.leader, true)).json.code).toBe('own_dare');
    expect(await tally(a)).toMatchObject({ total: 4, need: 2, pass: 0, fail: 0, result: null });
    await vote(p, a, true);
    expect((await vote(p, a, true)).json.code).toBe('already_voted');
    await vote(p, b, false);
    expect((await tally(c)).result).toBe(null);
    await vote(p, c, true);
    expect(await tally(p.leader)).toMatchObject({ pass: 2, fail: 1, result: 'pass' });
    expect((await tally(d)).mine).toBe(null);
  });
  it('fails once 50% PASS can no longer be reached', async () => {
    const p = await playing(4), [a, b, c] = p.others;
    await save(p, p.leader, 1, dare(0));
    await vote(p, a, false);
    expect((await tally(a)).result).toBe(null);
    await vote(p, b, false);
    expect((await tally(c)).result).toBe('fail');
  });
  it('cannot be cancelled or undone once votes are in, until the vote is decided', async () => {
    const p = await playing(4), [a, b] = p.others;
    await save(p, p.leader, 1, dare(0));
    await vote(p, a, true);
    await post(`/api/rooms/${p.room.id}/vote`, b.token, { pass: false });
    await save(p, p.leader, 2, dare(0));
    expect((await tally(a)).pass).toBe(1);
    const q = await playing(5).catch(() => null);
    if (q) {
      await save(q, q.leader, 1, dare(0));
      await vote(q, q.others[0], false);
      expect((await save(q, q.leader, 2, { phase: 'turn', cur: 0, pending: null, players: [] })).json.code).toBe('vote_open');
    }
  });
  it('starts the count again for a new dare', async () => {
    const p = await playing(4), [a] = p.others;
    await save(p, p.leader, 1, dare(0));
    await save(p, p.leader, 2, { phase: 'turn', cur: 0, pending: null, players: [] });
    await save(p, p.leader, 3, dare(0));
    await vote(p, a, true);
    await save(p, p.leader, 4, { ...dare(0), pending: { k: 'career', dare: 4 } });
    expect((await tally(a)).pass).toBe(0);
  });
  it('lets the other players vote on a Divorce dare, but only after the player chooses to do it', async () => {
    const p = await playing(3), [a, b] = p.others;
    const risk = (dareShown, extra = {}) => ({ phase: 'risk', cur: 0, players: [], risk: { card: 'divorce', wait: true, dare: 5, dareShown, lines: [] }, ...extra });
    await save(p, p.leader, 1, risk(false));
    expect((await vote(p, a, true)).json.code).toBe('no_vote');
    await save(p, p.leader, 2, risk(true));
    expect((await vote(p, p.leader, true)).json.code).toBe('own_dare');
    await vote(p, a, false);
    expect((await save(p, p.leader, 3, { phase: 'risk', cur: 0, players: [], risk: { card: 'divorce', wait: false, dare: 5, dareShown: true, lines: [] } })).json.code).toBe('vote_open');
    await vote(p, b, true);
    expect(await tally(a)).toMatchObject({ total: 2, need: 1, pass: 1, fail: 1, result: 'pass' });
    expect((await save(p, p.leader, 3, { phase: 'risk', cur: 0, players: [], risk: { card: 'divorce', wait: false, dare: 5, dareShown: true, lines: [] } })).status).toBe(200);
    expect(await tally(a)).toBe(null);
  });
  it('lets the player finish alone if nobody else is here', async () => {
    const p = await playing(2), [a] = p.others;
    await save(p, p.leader, 1, dare(0));
    await inDO(i => { i.sql.exec(`UPDATE sessions SET last_seen=0 WHERE id=?`, a.id); });
    expect((await tally(p.leader)).total).toBe(0);
  });
});

describe('disconnects', () => {
  const later = (ms, touch = []) => inDO(async i => {
    i.clockOffset += ms;
    for (const t of touch) await i.authorize(t);
    i.sweep();
  });
  it('holds a seat for 5 minutes, then releases it before approval', async () => {
    const { leader, others } = await fullRoom(3);
    await later(RECONNECT_MS - 60e3, [leader.token, others[1].token]);
    expect((await get('/api/me', leader.token)).json.room.players).toHaveLength(3);
    await later(2 * 60e3, [leader.token, others[1].token]);
    const me = (await get('/api/me', others[0].token)).json;
    expect(me.room).toBe(null);
    expect(me.notice).toMatch(/5 minutes/);
    expect((await get('/api/me', leader.token)).json.room.players.map(p => p.name)).not.toContain('P1');
  });
  it('sends a waiting room back to forming when a seat is released', async () => {
    const { leader, room, others } = await fullRoom(5);
    await later(RECONNECT_MS + 1000, [leader.token, others[0].token, others[1].token, others[2].token]);
    expect(await status(leader.token)).toBe('lobby');
    expect((await stub().ownerApprove(room.id)).ok).toBe(false);
  });
  it('keeps a game seat after 5 minutes: the player returns as a viewer', async () => {
    const p = await playing(3);
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'turn' } });
    await later(RECONNECT_MS + 1000, [p.leader.token, p.others[1].token]);
    const s = await get(`/api/rooms/${p.room.id}/state`, p.others[0].token);
    expect(s.status).toBe(200);
    expect(s.json.leader).toBe(false);
  });
  it('moves control to the next player if the leader is gone 5 minutes, and locks the old leader out of saving', async () => {
    const p = await playing(3);
    await later(RECONNECT_MS + 1000, [p.others[0].token, p.others[1].token]);
    const me = (await get('/api/me', p.others[0].token)).json;
    expect(me.room.isLeader).toBe(true);
    expect((await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'turn' } })).json.code).toBe('not_your_turn');
    expect((await post(`/api/rooms/${p.room.id}/state`, p.others[0].token, { version: 1, state: { phase: 'turn' } })).status).toBe(200);
  });
  it('does not expire an approved game with time alone', async () => {
    const p = await playing(2);
    await later(6 * 3600e3);
    expect((await stub().ownerOverview()).rooms.find(r => r.id === p.room.id).status).toBe('playing');
  });
  it('deletes closed rooms after 30 days', async () => {
    const { room } = await fullRoom(5);
    await stub().ownerReject(room.id);
    await later(RETENTION_MS + 1000);
    expect(await inDO(i => i.first(`SELECT id FROM rooms WHERE id=?`, room.id))).toBe(null);
  });
});

describe('live connection', () => {
  async function socket(token) {
    const res = await SELF.fetch(BASE + '/api/live', { headers: { Upgrade: 'websocket' } });
    const ws = res.webSocket; ws.accept();
    const msgs = [];
    ws.addEventListener('message', e => msgs.push(JSON.parse(e.data)));
    const closed = new Promise(r => ws.addEventListener('close', e => r(e.code)));
    if (token) ws.send(JSON.stringify({ type: 'auth', token }));
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const m = msgs.find(fn); if (m) return m; await new Promise(r => setTimeout(r, 10)); }
      throw new Error('no message: ' + JSON.stringify(msgs));
    };
    return { ws, msgs, closed, until };
  }
  it('pushes game updates to viewers and a revoke to everyone', async () => {
    const p = await playing(2), v = await socket(p.others[0].token);
    await v.until(m => m.type === 'me');
    await post(`/api/rooms/${p.room.id}/state`, p.leader.token, { version: 1, state: { phase: 'turn', round: 3 } });
    expect((await v.until(m => m.type === 'state')).state.round).toBe(3);
    await stub().ownerRevoke(p.room.id);
    expect((await v.until(m => m.type === 'me' && m.room?.status === 'revoked')).room.notice).toMatch(/closed/);
    v.ws.close();
  });
  it('tells connected devices when the workshop ends', async () => {
    const a = await student('A'), v = await socket(a.token);
    await v.until(m => m.type === 'me');
    await stub().ownerEndWorkshop();
    await v.until(m => m.type === 'ended');
    expect(await v.closed).toBe(4001);
  });
  it('closes a socket with a bad token and gives it nothing', async () => {
    const v = await socket('bad-token');
    expect(await v.closed).toBe(4003);
    expect(v.msgs).toHaveLength(0);
  });
  it('tells browsing students about new rooms', async () => {
    const a = await student('A'), v = await socket(a.token), b = await student('B');
    await v.until(m => m.type === 'me');
    await createRoom(b, 'Fresh');
    expect((await v.until(m => m.type === 'rooms' && m.rooms.length)).rooms[0].name).toBe('Fresh');
    v.ws.close();
  });
});

describe('Owner login', () => {
  const team = 'redefine.cloudflareaccess.com', aud = 'dwz-aud', mail = 'owner@example.com', url = 'https://owner.test';
  let priv, keySet, ownerEnv;
  const sign = (claims = {}, key = priv, opts = {}) => new SignJWT({ email: mail, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss || `https://${team}`).setAudience(opts.aud || aud).setIssuedAt().setExpirationTime(opts.exp || '1h').sign(key);
  beforeEach(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    priv = pair.privateKey;
    keySet = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    ownerEnv = { ...env, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, OWNER_EMAIL: mail };
  });
  const owner = (path, { jwt, method = 'GET', headers = {} } = {}) => handleOwner(new Request(url + path, { method, headers: { ...(jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {}), ...headers } }), ownerEnv, keySet);
  const write = { 'X-DWZ-Owner': '1', Origin: url };

  it('shows the dashboard to the Owner', async () => {
    const r = await owner('/', { jwt: await sign() });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('Owner Dashboard');
    expect((await (await owner('/api/overview', { jwt: await sign() })).json()).owner).toBe(mail);
  });
  it('refuses no token, a wrong key, wrong email, wrong audience, wrong issuer and expired tokens', async () => {
    const other = (await generateKeyPair('RS256', { extractable: true })).privateKey;
    expect((await owner('/')).status).toBe(404);
    expect((await owner('/', { jwt: 'not.a.token' })).status).toBe(404);
    expect((await owner('/', { jwt: await sign({}, other) })).status).toBe(404);
    expect((await owner('/', { jwt: await sign({ email: 'student@example.com' }) })).status).toBe(404);
    expect((await owner('/', { jwt: await sign({}, priv, { aud: 'other' }) })).status).toBe(404);
    expect((await owner('/', { jwt: await sign({}, priv, { iss: 'https://evil.cloudflareaccess.com' }) })).status).toBe(404);
    expect((await owner('/', { jwt: await sign({}, priv, { exp: Math.floor(Date.now() / 1000) - 60 }) })).status).toBe(404);
  });
  it('stays closed when login settings are missing', async () => {
    ownerEnv = { ...env };
    expect((await owner('/', { jwt: await sign() })).status).toBe(404);
    expect(await ownerEmail(new Request(url), {}, keySet)).toBe(null);
  });
  it('approves, revokes and ends through the Owner address, and blocks cross-site clicks', async () => {
    const jwt = await sign(), { room, leader } = await fullRoom(5);
    expect((await owner(`/api/rooms/${room.id}/approve`, { jwt, method: 'POST' })).status).toBe(403);
    expect((await owner(`/api/rooms/${room.id}/approve`, { jwt, method: 'POST', headers: { 'X-DWZ-Owner': '1', Origin: 'https://evil.example' } })).status).toBe(403);
    expect(await status(leader.token)).toBe('awaiting_owner');
    expect(await (await owner(`/api/rooms/${room.id}/approve`, { jwt, method: 'POST', headers: write })).json()).toEqual({ ok: true });
    expect(await status(leader.token)).toBe('approved');
    await owner(`/api/rooms/${room.id}/revoke`, { jwt, method: 'POST', headers: write });
    expect(await status(leader.token)).toBe('revoked');
    await owner('/api/workshop/end', { jwt, method: 'POST', headers: write });
    expect((await get('/api/me', leader.token)).status).toBe(401);
  });
});
