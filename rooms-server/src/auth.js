// Owner login check. Cloudflare Access does the email PIN login; this verifies its signed token
// again in the Worker, so a misconfigured Access rule still can't open the Owner actions.
import { createRemoteJWKSet, jwtVerify } from 'jose';

let keys = null, keysFor = null;

export async function ownerEmail(request, env, keySet) {
  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD, owner = (env.OWNER_EMAIL || '').trim().toLowerCase();
  if (!team || !aud || !owner) return null;   // not configured: closed, never open
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  const issuer = `https://${team}`;
  if (!keySet) {
    if (keysFor !== issuer) { keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)); keysFor = issuer; }
    keySet = keys;
  }
  try {
    const { payload } = await jwtVerify(token, keySet, { issuer, audience: aud, algorithms: ['RS256'] });
    const email = String(payload.email || '').toLowerCase();
    return email === owner ? email : null;
  } catch {
    return null;
  }
}
