// All workshop data lives in this one Durable Object. It handles one request at a time,
// so an approval or End Workshop can never race with a player's action.
import { DurableObject } from 'cloudflare:workers';

export const MAX_PLAYERS = 5;
export const MIN_PLAYERS = 2;
export const RECONNECT_MS = 5 * 60e3;        // seat held after a disconnect
export const RESULTS_MS = 30 * 60e3;         // final results stay readable, then the room is gone
export const RETENTION_MS = 30 * 864e5;      // closed rooms are deleted after 30 days
const SOCKET_STALE_MS = 90e3;                // clients ping every 25 s
const PRESENT_MS = 90e3;                     // a player with no live link counts as here for this long
const SWEEP_MS = 30e3;
const MAX_PENDING = 10;
const MAX_STATE_BYTES = 256 * 1024;
const MAX_ACTIVE_ROOMS = 60;
const MAX_SESSIONS = 500;
const RATE_PER_MIN = 3000;                   // one uni Wi-Fi can put 50 devices on one IP

const LIVE = ['lobby', 'awaiting_owner', 'approved', 'playing'];
const liveSQL = LIVE.map(s => `'${s}'`).join(',');
const CLOSED_NOTICE = {
  rejected: 'The Game Owner did not approve this room.',
  revoked: 'The Game Owner has closed this room.',
  abandoned: 'This room was closed because everyone left.',
  completed: 'This game has finished.'
};

// The dare being voted on, if any: Option B on the turn, or the Divorce / Breakup dare once it is shown.
const dareOf = st => st && st.pending && st.pending.k === 'career' ? 'career:' + st.pending.dare
  : st && st.phase === 'risk' && st.risk && st.risk.wait && st.risk.dareShown ? 'divorce:' + st.risk.dare : null;

export class ApiError extends Error {
  constructor(status, code, message, extra) { super(message); Object.assign(this, { status, code, extra }); }
}

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const toHex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const newToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hashToken = async t => toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const cleanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export class Workshop extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.clockOffset = 0;   // moved only by tests that run inside this object
    this.hits = new Map();
    this.lastController = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workshops(id TEXT PRIMARY KEY, status TEXT NOT NULL, opened_at INTEGER NOT NULL, ended_at INTEGER);
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, workshop_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
        leader_id TEXT NOT NULL, leader_name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        submitted_at INTEGER, approved_at INTEGER, started_at INTEGER, closed_at INTEGER, player_count INTEGER NOT NULL DEFAULT 1,
        state TEXT, state_version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, workshop_id TEXT NOT NULL, name TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, room_id TEXT, notice TEXT);
      CREATE TABLE IF NOT EXISTS members(room_id TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
        ready INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, PRIMARY KEY(room_id, session_id));
      CREATE INDEX IF NOT EXISTS rooms_status ON rooms(status);
      CREATE INDEX IF NOT EXISTS members_session ON members(session_id);`);
    const cols = this.rows(`SELECT name FROM pragma_table_info('rooms')`).map(c => c.name);
    if (!cols.includes('seats')) this.sql.exec(`ALTER TABLE rooms ADD COLUMN seats TEXT`);
    if (!cols.includes('turn_seat')) this.sql.exec(`ALTER TABLE rooms ADD COLUMN turn_seat INTEGER NOT NULL DEFAULT -1`);
    if (!cols.includes('voting')) this.sql.exec(`ALTER TABLE rooms ADD COLUMN voting INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('votes')) this.sql.exec(`ALTER TABLE rooms ADD COLUMN votes TEXT`);
  }

  now() { return Date.now() + this.clockOffset; }
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  first(q, ...a) { return this.rows(q, ...a)[0] || null; }

  /* ---------- HTTP entry (players only; Owner actions are the RPC methods further down) ---------- */
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/live') return this.openSocket(request);
    try {
      this.rateLimit(request.headers.get('CF-Connecting-IP') || 'local');
      const text = request.method === 'POST' ? await request.text() : '';
      if (text.length > MAX_STATE_BYTES + 1024) throw new ApiError(413, 'too_large', 'That update is too large.');
      let body = {};
      if (text) { try { body = JSON.parse(text); } catch { throw new ApiError(400, 'bad_json', 'Bad request.'); } }
      const out = await this.route(request.method, url.pathname, body, (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
      await this.ensureAlarm();
      return json(out);
    } catch (e) {
      if (e instanceof ApiError) return json({ ok: false, code: e.code, error: e.message, ...e.extra }, e.status);
      console.error(e);
      return json({ ok: false, code: 'server_error', error: 'Something went wrong. Please try again.' }, 500);
    }
  }

  rateLimit(ip) {
    const minute = Math.floor(this.now() / 60e3), h = this.hits.get(ip);
    if (!h || h.minute !== minute) {
      if (this.hits.size > 5000) this.hits.clear();
      return void this.hits.set(ip, { minute, n: 1 });
    }
    if (++h.n > RATE_PER_MIN) throw new ApiError(429, 'rate_limited', 'Too many requests. Please wait a moment.');
  }

  async route(method, path, body, token) {
    if (method === 'GET' && path === '/api/status') return { ok: true, open: !!this.workshop(), now: this.now() };
    if (method === 'POST' && path === '/api/session') return this.createSession(body);
    const s = await this.authorize(token);
    if (method === 'GET' && path === '/api/me') return this.me(s);
    if (method === 'GET' && path === '/api/rooms') return { ok: true, rooms: this.joinableRooms() };
    if (method === 'POST' && path === '/api/rooms') return this.createRoom(s, body);
    const m = path.match(/^\/api\/rooms\/([0-9a-f-]{36})(?:\/(.+))?$/);
    if (!m) throw new ApiError(404, 'not_found', 'Not found.');
    const id = m[1], act = m[2];
    if (method === 'GET' && act === 'state') return this.getState(s, id);
    if (method === 'POST') {
      if (act === 'join') return this.joinRoom(s, id);
      if (act === 'ready') return this.setReady(s, id, !!body.ready);
      if (act === 'submit') return this.submitRoom(s, id);
      if (act === 'leave') return this.leaveRoom(s, id);
      if (act === 'start') return this.startGame(s, id);
      if (act === 'state') return this.saveState(s, id, body);
      if (act === 'vote') return this.castVote(s, id, !!body.pass);
      const d = (act || '').match(/^members\/([0-9a-f-]{36})\/(approve|reject)$/);
      if (d) return this.decideMember(s, id, d[1], d[2] === 'approve');
    }
    throw new ApiError(404, 'not_found', 'Not found.');
  }

  /* ---------- workshop + sessions ---------- */
  workshop() { return this.first(`SELECT * FROM workshops WHERE status='open'`); }

  async authorize(token) {
    if (!token) throw new ApiError(401, 'session_invalid', 'Please enter your name to continue.');
    const s = this.first(`SELECT * FROM sessions WHERE token_hash=?`, await hashToken(token));
    const w = this.workshop();
    if (!s || !w || s.workshop_id !== w.id) throw new ApiError(401, 'session_invalid', 'Your session has ended. Please enter your name to continue.');
    // A write per poll would burn the free limit, so presence is stored once a minute.
    if (this.now() - s.last_seen > 60e3) { s.last_seen = this.now(); this.sql.exec(`UPDATE sessions SET last_seen=? WHERE id=?`, s.last_seen, s.id); }
    return s;
  }

  async createSession(body) {
    const w = this.workshop();
    if (!w) throw new ApiError(403, 'workshop_closed', 'The workshop is not open yet.');
    const name = cleanText(body.name, 18);
    if (name.length < 1) throw new ApiError(400, 'bad_name', 'Please enter your name.');
    if (this.first(`SELECT COUNT(*) n FROM sessions`).n >= MAX_SESSIONS) throw new ApiError(429, 'workshop_full', 'The workshop is full. Please ask the host.');
    const token = newToken(), id = crypto.randomUUID(), t = this.now();
    this.sql.exec(`INSERT INTO sessions(id, token_hash, workshop_id, name, created_at, last_seen) VALUES(?,?,?,?,?,?)`, id, await hashToken(token), w.id, name, t, t);
    return { ok: true, token, session: { id, name } };
  }

  me(s) {
    return { ok: true, session: { id: s.id, name: s.name }, notice: s.notice || null, room: s.room_id ? this.roomView(s.room_id, s.id) : null, rooms: s.room_id ? [] : this.joinableRooms() };
  }

  /* ---------- rooms ---------- */
  joinableRooms() {
    return this.rows(`SELECT id, name, leader_name, player_count FROM rooms WHERE status='lobby' AND player_count<? ORDER BY created_at`, MAX_PLAYERS)
      .map(r => ({ id: r.id, name: r.name, leader: r.leader_name, players: r.player_count, capacity: MAX_PLAYERS }));
  }

  room(id) {
    const r = this.first(`SELECT * FROM rooms WHERE id=?`, id);
    if (!r) throw new ApiError(404, 'room_gone', 'This room is no longer available.');
    return r;
  }
  members(id, status = 'approved') { return this.rows(`SELECT * FROM members WHERE room_id=? AND status=? ORDER BY joined_at, rowid`, id, status); }
  member(roomId, sid) { return this.first(`SELECT * FROM members WHERE room_id=? AND session_id=?`, roomId, sid); }
  requireLeader(r, s) { if (r.leader_id !== s.id) throw new ApiError(403, 'not_leader', 'Only the Room Leader can do this.'); }
  requireStatus(r, ...allowed) {
    if (allowed.includes(r.status)) return;
    throw new ApiError(409, 'wrong_status', CLOSED_NOTICE[r.status] || 'This is not available right now.', { status: r.status });
  }
  // Detach from a closed room so the player can start again. A closed room itself can never reopen.
  freeSession(s) {
    if (!s.room_id) return;
    const r = this.first(`SELECT status FROM rooms WHERE id=?`, s.room_id);
    if (r && LIVE.includes(r.status)) {
      const m = this.member(s.room_id, s.id);
      if (m && (m.status === 'approved' || m.status === 'pending')) throw new ApiError(409, 'already_in_room', 'You are already in a room.');
    }
    this.sql.exec(`UPDATE sessions SET room_id=NULL, notice=NULL WHERE id=?`, s.id);
    s.room_id = null;
  }
  touch(r, status) {
    const t = this.now(), n = this.members(r.id).length;
    if (status) r.status = status;
    this.sql.exec(`UPDATE rooms SET status=?, updated_at=?, player_count=? WHERE id=?`, r.status, t, n, r.id);
  }

  createRoom(s, body) {
    const w = this.workshop();
    this.freeSession(s);
    const name = cleanText(body.name, 30);
    if (!name) throw new ApiError(400, 'bad_name', 'Please give the room a name.');
    if (this.first(`SELECT COUNT(*) n FROM rooms WHERE status IN (${liveSQL})`).n >= MAX_ACTIVE_ROOMS) throw new ApiError(429, 'too_many_rooms', 'Too many rooms are open. Please ask the host.');
    if (this.first(`SELECT 1 x FROM rooms WHERE status IN (${liveSQL}) AND lower(name)=lower(?)`, name)) throw new ApiError(409, 'name_taken', 'That room name is taken. Please choose another.');
    const id = crypto.randomUUID(), t = this.now();
    this.sql.exec(`INSERT INTO rooms(id, workshop_id, name, status, leader_id, leader_name, created_at, updated_at) VALUES(?,?,?,'lobby',?,?,?,?)`, id, w.id, name, s.id, s.name, t, t);
    this.sql.exec(`INSERT INTO members(room_id, session_id, name, status, ready, joined_at) VALUES(?,?,?,'approved',1,?)`, id, s.id, s.name, t);
    this.sql.exec(`UPDATE sessions SET room_id=? WHERE id=?`, id, s.id);
    this.broadcast(id);
    return { ok: true, room: this.roomView(id, s.id) };
  }

  joinRoom(s, id) {
    this.freeSession(s);
    const r = this.room(id);
    this.requireStatus(r, 'lobby');
    if (this.member(id, s.id)) throw new ApiError(403, 'cannot_rejoin', 'You cannot request this room again. Please choose another.');
    if (this.members(id).length >= MAX_PLAYERS) throw new ApiError(409, 'room_full', 'This room is full.');
    if (this.members(id, 'pending').length >= MAX_PENDING) throw new ApiError(409, 'room_busy', 'This room has too many requests waiting.');
    this.sql.exec(`INSERT INTO members(room_id, session_id, name, status, joined_at) VALUES(?,?,?,'pending',?)`, id, s.id, s.name, this.now());
    this.sql.exec(`UPDATE sessions SET room_id=? WHERE id=?`, id, s.id);
    this.broadcast(id);
    return { ok: true, room: this.roomView(id, s.id) };
  }

  decideMember(s, id, sid, approve) {
    const r = this.room(id);
    this.requireLeader(r, s);
    this.requireStatus(r, 'lobby');
    const m = this.member(id, sid);
    if (!m || m.status !== 'pending') throw new ApiError(409, 'not_pending', 'That request has already been handled.');
    if (approve && this.members(id).length >= MAX_PLAYERS) throw new ApiError(409, 'room_full', 'This room is full.');
    this.sql.exec(`UPDATE members SET status=? WHERE room_id=? AND session_id=?`, approve ? 'approved' : 'rejected', id, sid);
    if (!approve) this.sql.exec(`UPDATE sessions SET room_id=NULL, notice=? WHERE id=?`, 'The Room Leader did not accept your request.', sid);
    this.touch(r);
    this.broadcast(id, approve ? [] : [sid]);
    return { ok: true, room: this.roomView(id, s.id) };
  }

  setReady(s, id, ready) {
    const r = this.room(id);
    this.requireStatus(r, 'lobby', 'awaiting_owner');
    const m = this.member(id, s.id);
    if (!m || m.status !== 'approved') throw new ApiError(403, 'not_member', 'You are not in this room.');
    this.sql.exec(`UPDATE members SET ready=? WHERE room_id=? AND session_id=?`, ready ? 1 : 0, id, s.id);
    if (!ready && r.status === 'awaiting_owner') this.toLobby(r);
    this.advance(r);
    this.touch(r);
    this.broadcast(id);
    return { ok: true, room: this.roomView(id, s.id) };
  }

  allReady(id) { const ms = this.members(id); return ms.length >= MIN_PLAYERS && ms.every(m => m.ready); }
  // A full room goes to the Owner by itself; a smaller one waits for the leader's confirmation.
  advance(r) {
    if (r.status === 'lobby' && this.members(r.id).length === MAX_PLAYERS && this.allReady(r.id)) this.toOwner(r);
  }
  toOwner(r) {
    r.status = 'awaiting_owner';
    this.sql.exec(`UPDATE rooms SET status='awaiting_owner', submitted_at=? WHERE id=?`, this.now(), r.id);
    // Waiting requests can no longer be accepted.
    for (const m of this.members(r.id, 'pending')) this.dropRequest(r.id, m.session_id, 'This room is now full.');
  }
  toLobby(r) {
    r.status = 'lobby';
    this.sql.exec(`UPDATE rooms SET status='lobby', submitted_at=NULL WHERE id=?`, r.id);
  }
  dropRequest(roomId, sid, notice) {
    this.sql.exec(`DELETE FROM members WHERE room_id=? AND session_id=?`, roomId, sid);
    this.sql.exec(`UPDATE sessions SET room_id=NULL, notice=? WHERE id=?`, notice, sid);
  }

  submitRoom(s, id) {
    const r = this.room(id);
    this.requireLeader(r, s);
    this.requireStatus(r, 'lobby');
    if (this.members(id).length < MIN_PLAYERS) throw new ApiError(409, 'too_few', `A room needs at least ${MIN_PLAYERS} players.`);
    if (!this.allReady(id)) throw new ApiError(409, 'not_ready', 'Every player must be ready first.');
    this.toOwner(r);
    this.touch(r);
    this.broadcast(id);
    return { ok: true, room: this.roomView(id, s.id) };
  }

  leaveRoom(s, id) {
    if (s.room_id !== id) throw new ApiError(403, 'not_member', 'You are not in this room.');
    const r = this.room(id);
    if (!LIVE.includes(r.status)) { this.freeSession(s); this.broadcast(null); return { ok: true }; }
    this.removeMember(r, s.id, null);
    this.broadcast(id, [s.id]);
    return { ok: true };
  }

  // Before approval a seat is given up. After approval the roster is locked, so seats stay as they are.
  removeMember(r, sid, notice) {
    const m = this.member(r.id, sid);
    if (!m) return;
    this.sql.exec(`UPDATE sessions SET room_id=NULL, notice=? WHERE id=?`, notice, sid);
    if (m.status === 'pending') return void this.sql.exec(`DELETE FROM members WHERE room_id=? AND session_id=?`, r.id, sid);
    this.sql.exec(`UPDATE members SET status='left', ready=0 WHERE room_id=? AND session_id=?`, r.id, sid);
    const rest = this.members(r.id);
    if (!rest.length) return this.closeRoom(r, 'abandoned');
    if (r.leader_id === sid) this.setLeader(r, rest[0]);
    if (r.status === 'awaiting_owner') this.toLobby(r);
    this.touch(r);
  }
  setLeader(r, m) {
    r.leader_id = m.session_id; r.leader_name = m.name;
    this.sql.exec(`UPDATE rooms SET leader_id=?, leader_name=? WHERE id=?`, m.session_id, m.name, r.id);
  }

  closeRoom(r, status) {
    const t = this.now();
    r.status = status;
    // Only a finished game keeps its state, for the short results window.
    this.sql.exec(`UPDATE rooms SET status=?, closed_at=?, updated_at=?, state=CASE WHEN ?='completed' THEN state ELSE NULL END WHERE id=?`, status, t, t, status, r.id);
    for (const m of this.members(r.id, 'pending')) this.dropRequest(r.id, m.session_id, CLOSED_NOTICE[status] || null);
  }

  startGame(s, id) {
    const r = this.room(id);
    this.requireLeader(r, s);
    this.requireStatus(r, 'approved');
    const t = this.now(), seats = JSON.stringify(this.members(id).map(m => m.session_id));
    this.sql.exec(`UPDATE rooms SET status='playing', started_at=?, updated_at=?, state=NULL, state_version=0, seats=?, turn_seat=-1 WHERE id=?`, t, t, seats, id);
    this.broadcast(id);
    return { ok: true, room: this.roomView(id, s.id), names: this.members(id).map(m => m.name) };
  }

  /* ---------- game state: only the device whose turn it is can write ---------- */
  present(sid, online) {
    if (online.has(sid)) return true;
    const s = this.first(`SELECT last_seen FROM sessions WHERE id=?`, sid);
    return !!s && s.last_seen > this.now() - PRESENT_MS;
  }
  // The player on turn controls the game. The leader runs the screens between turns and covers an absent player.
  controller(r, online = this.connectedIds()) {
    if (r.status !== 'playing') return null;
    const sid = JSON.parse(r.seats || '[]')[r.turn_seat];
    if (!sid || !r.state) return r.leader_id;
    const m = this.member(r.id, sid);
    return m && m.status === 'approved' && this.present(sid, online) ? sid : r.leader_id;
  }
  saveState(s, id, body) {
    const r = this.room(id);
    this.requireStatus(r, 'playing');
    if (this.controller(r) !== s.id) throw new ApiError(403, 'not_your_turn', 'It is not your turn.');
    if (!Number.isInteger(body.version) || body.version !== r.state_version + 1) throw new ApiError(409, 'stale_version', 'Out of date.', { version: r.state_version });
    const st = body.state;
    if (!st || typeof st !== 'object' || Array.isArray(st) || typeof st.phase !== 'string') throw new ApiError(400, 'bad_state', 'Bad game state.');
    const text = JSON.stringify(st);
    if (text.length > MAX_STATE_BYTES) throw new ApiError(413, 'too_large', 'That update is too large.');
    if (text.includes('<')) throw new ApiError(400, 'bad_state', 'Bad game state.');   // every phone draws this state
    const t = this.now(), done = st.phase === 'final';
    if (done && r.leader_id !== s.id) throw new ApiError(403, 'not_leader', 'Only the Room Leader can end the game.');
    const seat = (st.phase === 'turn' || st.phase === 'risk') && Number.isInteger(st.cur) ? st.cur : -1;
    const dare = dareOf(st), voting = dare ? 1 : 0, wasVoting = r.voting;
    const before = wasVoting ? dareOf(JSON.parse(r.state)) : null, tally = this.voteView(r, s.id);
    if (wasVoting && !voting && tally && tally.total && tally.pass + tally.fail && !tally.result) throw new ApiError(409, 'vote_open', 'The other players are still voting.');
    const votes = voting && before === dare ? r.votes : null;
    this.sql.exec(`UPDATE rooms SET state=?, state_version=?, updated_at=?, turn_seat=?, voting=?, votes=? WHERE id=?`, text, body.version, t, seat, voting, votes, id);
    Object.assign(r, { state: text, state_version: body.version, turn_seat: seat, voting, votes });
    if (done) this.closeRoom(r, 'completed');
    const controller = this.controller(r);
    this.pushState(id, s.id, text, body.version, controller);
    if (done || voting !== wasVoting) this.broadcast(id);
    return { ok: true, version: body.version, status: r.status, controller };
  }

  /* ---------- Option B and Divorce / Breakup dares: the other players decide, and at least 50% PASS wins ---------- */
  voteView(r, sid, online = this.connectedIds()) {
    if (!r.voting || r.status !== 'playing') return null;
    const seats = JSON.parse(r.seats || '[]'), on = seats[r.turn_seat], votes = JSON.parse(r.votes || '{}');
    const voters = seats.filter(id => { const m = this.member(r.id, id); return id !== on && m && m.status === 'approved' && this.present(id, online); });
    const pass = voters.filter(id => votes[id] === true).length, fail = voters.filter(id => votes[id] === false).length;
    const total = voters.length, need = Math.ceil(total / 2);
    return { pass, fail, total, need, result: !total ? null : pass >= need ? 'pass' : fail > total - need ? 'fail' : null, mine: sid in votes ? votes[sid] : null };
  }
  castVote(s, id, pass) {
    const r = this.room(id), seats = JSON.parse(r.seats || '[]');
    this.requireStatus(r, 'playing');
    if (s.room_id !== id || !seats.includes(s.id)) throw new ApiError(403, 'not_member', 'You are not in this room.');
    if (!r.voting) throw new ApiError(409, 'no_vote', 'There is nothing to vote on.');
    if (seats[r.turn_seat] === s.id) throw new ApiError(403, 'own_dare', 'The other players vote on your dare.');
    const votes = JSON.parse(r.votes || '{}');
    if (s.id in votes) throw new ApiError(409, 'already_voted', 'You have already voted.');
    votes[s.id] = pass;
    this.sql.exec(`UPDATE rooms SET votes=? WHERE id=?`, JSON.stringify(votes), id);
    this.broadcast(id);
    return { ok: true };
  }

  getState(s, id) {
    const r = this.room(id), m = this.member(id, s.id);
    if (s.room_id !== id || !m || m.status !== 'approved') throw new ApiError(403, 'not_member', 'You are not in this room.');
    this.requireStatus(r, 'playing', 'completed');
    return { ok: true, version: r.state_version, status: r.status, leader: r.leader_id === s.id, state: r.state ? JSON.parse(r.state) : null };
  }

  roomView(id, sid) {
    const r = this.first(`SELECT * FROM rooms WHERE id=?`, id);
    if (!r) return null;
    const isLeader = r.leader_id === sid, online = this.connectedIds(), players = this.members(id);
    const member = this.member(id, sid);
    return {
      id: r.id, name: r.name, status: r.status, leader: r.leader_name, isLeader, capacity: MAX_PLAYERS, minPlayers: MIN_PLAYERS,
      controller: this.controller(r, online), startedAt: r.started_at, seat: JSON.parse(r.seats || '[]').indexOf(sid), vote: this.voteView(r, sid, online),
      myStatus: member ? member.status : null,
      notice: CLOSED_NOTICE[r.status] && r.status !== 'completed' ? CLOSED_NOTICE[r.status] : null,
      stateVersion: r.state_version,
      players: players.map(m => ({ id: m.session_id, name: m.name, ready: !!m.ready, leader: m.session_id === r.leader_id, online: online.has(m.session_id) })),
      requests: isLeader ? this.members(id, 'pending').map(m => ({ id: m.session_id, name: m.name })) : []
    };
  }

  /* ---------- Owner actions: RPC only, reachable through the Access-protected Owner Worker ---------- */
  ownerOverview() {
    const w = this.workshop(), t = this.now();
    const rooms = this.rows(`SELECT * FROM rooms WHERE status IN (${liveSQL}) OR (closed_at IS NOT NULL AND closed_at>?) ORDER BY CASE status WHEN 'awaiting_owner' THEN 0 ELSE 1 END, created_at DESC`, t - 6 * 3600e3);
    return {
      workshop: w ? { id: w.id, openedAt: w.opened_at } : null,
      now: t,
      students: w ? this.first(`SELECT COUNT(*) n FROM sessions`).n : 0,
      rooms: rooms.map(r => ({
        id: r.id, name: r.name, leader: r.leader_name, status: r.status, players: this.members(r.id).length, capacity: MAX_PLAYERS,
        names: this.members(r.id).map(m => m.name), requests: this.members(r.id, 'pending').length,
        createdAt: r.created_at, submittedAt: r.submitted_at, startedAt: r.started_at, closedAt: r.closed_at
      }))
    };
  }
  ownerRoom(id, ...allowed) {
    const r = this.first(`SELECT * FROM rooms WHERE id=?`, id);
    if (!r) return { error: 'Room not found.' };
    if (!allowed.includes(r.status)) return { error: 'This room has changed. Refreshing.' };
    return { room: r };
  }
  async ownerOpenWorkshop() {
    if (this.workshop()) return { ok: false, error: 'A workshop is already open.' };
    this.sql.exec(`INSERT INTO workshops(id, status, opened_at) VALUES(?, 'open', ?)`, crypto.randomUUID(), this.now());
    await this.ensureAlarm();
    this.broadcastAll({ type: 'workshop', open: true });
    return { ok: true };
  }
  async ownerEndWorkshop() {
    const w = this.workshop();
    if (!w) return { ok: false, error: 'No workshop is open.' };
    const t = this.now();
    this.sql.exec(`UPDATE workshops SET status='ended', ended_at=? WHERE id=?`, t, w.id);
    this.sql.exec(`UPDATE rooms SET status='ended', closed_at=COALESCE(closed_at,?), updated_at=?, state=NULL WHERE workshop_id=? AND status IN (${liveSQL},'completed')`, t, t, w.id);
    this.sql.exec(`DELETE FROM members`);
    this.sql.exec(`DELETE FROM sessions`);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify({ type: 'ended' })); ws.close(4001, 'workshop ended'); } catch {}
    }
    await this.ensureAlarm();
    return { ok: true };
  }
  async ownerApprove(id) {
    const { room: r, error } = this.ownerRoom(id, 'awaiting_owner');
    if (error) return { ok: false, error };
    r.status = 'approved';
    this.sql.exec(`UPDATE rooms SET status='approved', approved_at=?, updated_at=? WHERE id=?`, this.now(), this.now(), id);
    this.broadcast(id);
    return { ok: true };
  }
  async ownerReject(id) {
    const { room: r, error } = this.ownerRoom(id, 'awaiting_owner');
    if (error) return { ok: false, error };
    this.closeRoom(r, 'rejected');
    this.broadcast(id);
    return { ok: true };
  }
  async ownerRevoke(id) {
    const { room: r, error } = this.ownerRoom(id, ...LIVE);
    if (error) return { ok: false, error };
    this.closeRoom(r, 'revoked');
    this.broadcast(id);
    return { ok: true };
  }

  /* ---------- live updates ---------- */
  openSocket(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ ok: false, code: 'upgrade_required' }, 426);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ at: this.now(), sid: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  // The token travels in the first message, never in the URL, so it can't land in access logs.
  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 1024) return;
    let m; try { m = JSON.parse(message); } catch { return; }
    if (m.type === 'fx') return this.relayEffect(ws, m.fx);
    if (m.type !== 'auth') return;
    try {
      const s = await this.authorize(m.token);
      ws.serializeAttachment({ at: this.now(), sid: s.id });
      this.sql.exec(`UPDATE sessions SET last_seen=? WHERE id=?`, this.now(), s.id);
      ws.send(JSON.stringify({ type: 'me', ...this.me(s) }));
      await this.ensureAlarm();
      if (s.room_id) this.broadcast(s.room_id);
    } catch {
      ws.close(4003, 'not allowed');
    }
  }
  // Sounds and animations: passed straight to the room, never stored.
  relayEffect(ws, fx) {
    const a = ws.deserializeAttachment();
    if (!a || !a.sid || !fx) return;
    const s = this.first(`SELECT room_id FROM sessions WHERE id=?`, a.sid);
    const r = s && s.room_id ? this.first(`SELECT * FROM rooms WHERE id=?`, s.room_id) : null;
    if (!r || this.controller(r) !== a.sid) return;
    for (const other of this.ctx.getWebSockets()) {
      const b = other.deserializeAttachment();
      if (!b || !b.sid || b.sid === a.sid) continue;
      const t = this.first(`SELECT room_id FROM sessions WHERE id=?`, b.sid);
      if (t && t.room_id === r.id) this.send(other, { type: 'fx', fx });
    }
  }
  async webSocketClose(ws) { this.socketGone(ws); }
  async webSocketError(ws) { this.socketGone(ws); }
  socketGone(ws) {
    const a = ws.deserializeAttachment();
    if (!a || !a.sid) return;
    this.sql.exec(`UPDATE sessions SET last_seen=? WHERE id=?`, this.now(), a.sid);
    const s = this.first(`SELECT room_id FROM sessions WHERE id=?`, a.sid);
    if (s && s.room_id) this.broadcast(s.room_id);
  }
  socketLive(ws) {
    const a = ws.deserializeAttachment() || {};
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    return Math.max(a.at || 0, pinged ? pinged.getTime() + this.clockOffset : 0) > this.now() - SOCKET_STALE_MS;
  }
  connectedIds() {
    const ids = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.sid && this.socketLive(ws)) ids.add(a.sid);
    }
    return ids;
  }
  // Tell a room's members (plus anyone removed, and everyone browsing rooms) what changed.
  broadcast(roomId, extraIds = []) {
    const rooms = this.joinableRooms();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.sid) continue;
      const s = this.first(`SELECT * FROM sessions WHERE id=?`, a.sid);
      if (!s) continue;
      if (s.room_id === roomId && roomId || extraIds.includes(s.id)) this.send(ws, { type: 'me', ok: true, session: { id: s.id, name: s.name }, notice: s.notice || null, room: s.room_id ? this.roomView(s.room_id, s.id) : null, rooms: s.room_id ? [] : rooms });
      else if (!s.room_id) this.send(ws, { type: 'rooms', rooms });
    }
  }
  broadcastAll(msg) { for (const ws of this.ctx.getWebSockets()) this.send(ws, msg); }
  pushState(roomId, fromId, text, version, controller) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.sid || a.sid === fromId) continue;
      const s = this.first(`SELECT room_id FROM sessions WHERE id=?`, a.sid);
      if (s && s.room_id === roomId) this.send(ws, { type: 'state', version, controller, state: JSON.parse(text) });
    }
  }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }

  /* ---------- timers: seats, results window, retention ---------- */
  async ensureAlarm() {
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
  }
  async alarm() {
    this.sweep();
    const busy = this.first(`SELECT 1 x FROM rooms WHERE status IN (${liveSQL}) OR (status='completed' AND state IS NOT NULL) LIMIT 1`) || this.ctx.getWebSockets().length;
    const any = this.first(`SELECT 1 x FROM rooms LIMIT 1`) || this.first(`SELECT 1 x FROM workshops WHERE status='ended' LIMIT 1`);
    if (busy) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    else if (any) await this.ctx.storage.setAlarm(Date.now() + 864e5);
  }

  sweep() {
    const t = this.now(), cutoff = t - RECONNECT_MS;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (!this.socketLive(ws) || (!a.sid && (a.at || 0) < t - SOCKET_STALE_MS)) { try { ws.close(4002, 'stale'); } catch {} }
    }
    const online = this.connectedIds();
    const away = m => {
      if (online.has(m.session_id)) return false;
      const s = this.first(`SELECT last_seen FROM sessions WHERE id=?`, m.session_id);
      return !s || s.last_seen < cutoff;
    };
    for (const r of this.rows(`SELECT * FROM rooms WHERE status IN (${liveSQL})`)) {
      const changed = [];
      if (r.status === 'lobby' || r.status === 'awaiting_owner') {
        for (const m of [...this.members(r.id), ...this.members(r.id, 'pending')]) {
          if (away(m) && LIVE.includes(r.status)) { this.removeMember(r, m.session_id, 'Your seat was released because you were away for 5 minutes.'); changed.push(m.session_id); }
        }
      } else {
        // Roster is locked once approved: only the leader role moves on.
        const ms = this.members(r.id), lead = ms.find(m => m.session_id === r.leader_id);
        if (lead && away(lead)) {
          const next = ms.find(m => m.session_id !== r.leader_id && !away(m));
          if (next) { this.setLeader(r, next); changed.push(next.session_id); }
        }
        // The player on turn dropped out or came back: every phone must learn who controls the game now.
        const c = this.controller(r, online);
        if (c !== this.lastController.get(r.id) || r.voting) { this.lastController.set(r.id, c); changed.push(c); }
      }
      if (changed.length) this.broadcast(r.id, changed);
    }
    // Results window over: the completed room is gone for good.
    for (const r of this.rows(`SELECT id FROM rooms WHERE status='completed' AND closed_at<? AND state IS NOT NULL`, t - RESULTS_MS)) {
      this.sql.exec(`UPDATE rooms SET state=NULL WHERE id=?`, r.id);
      this.sql.exec(`UPDATE sessions SET room_id=NULL, notice='This game has finished.' WHERE room_id=?`, r.id);
      this.sql.exec(`DELETE FROM members WHERE room_id=?`, r.id);
    }
    const old = t - RETENTION_MS;
    this.sql.exec(`DELETE FROM rooms WHERE closed_at IS NOT NULL AND closed_at<?`, old);
    this.sql.exec(`DELETE FROM workshops WHERE status='ended' AND ended_at<?`, old);
  }
}
