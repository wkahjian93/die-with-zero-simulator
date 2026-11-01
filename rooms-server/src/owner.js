// Owner Worker: a separate address, protected by Cloudflare Access. It is the only caller of the Owner actions.
import { ownerEmail } from './auth.js';
import dashboard from './dashboard.html';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const headers = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

export async function handleOwner(request, env, keySet) {
  const email = await ownerEmail(request, env, keySet);
  if (!email) return new Response('Not found', { status: 404 });   // same answer as a page that doesn't exist

  const url = new URL(request.url), stub = env.WORKSHOP.get(env.WORKSHOP.idFromName('main'));
  if (request.method === 'GET' && url.pathname === '/') return new Response(dashboard, { headers });
  if (request.method === 'GET' && url.pathname === '/api/overview') return json({ ...(await stub.ownerOverview()), owner: email });
  if (request.method !== 'POST') return new Response('Not found', { status: 404 });

  // Blocks another site from pressing Owner buttons with the login cookie.
  if (request.headers.get('X-DWZ-Owner') !== '1' || request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  if (url.pathname === '/api/workshop/open') return json(await stub.ownerOpenWorkshop());
  if (url.pathname === '/api/workshop/end') return json(await stub.ownerEndWorkshop());
  const m = url.pathname.match(/^\/api\/rooms\/([0-9a-f-]{36})\/(approve|reject|revoke)$/);
  if (!m) return new Response('Not found', { status: 404 });
  if (m[2] === 'approve') return json(await stub.ownerApprove(m[1]));
  if (m[2] === 'reject') return json(await stub.ownerReject(m[1]));
  return json(await stub.ownerRevoke(m[1]));
}

export default { fetch: (request, env) => handleOwner(request, env) };
