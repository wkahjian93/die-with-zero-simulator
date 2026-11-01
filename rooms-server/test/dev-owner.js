// Local testing only, never deployed. One Worker plays both roles: localhost is the student API,
// 127.0.0.1 is the Owner side. It signs its own login so the real Owner checks run unchanged.
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import { handleOwner } from '../src/owner.js';
import student from '../src/public.js';
export { Workshop } from '../src/workshop.js';

const team = 'local.test', aud = 'local', mail = 'owner@local.test';
let priv, keySet;

export default {
  async fetch(request, env) {
    if (new URL(request.url).hostname !== '127.0.0.1') return student.fetch(request, env);
    if (!priv) {
      const pair = await generateKeyPair('RS256', { extractable: true });
      priv = pair.privateKey;
      keySet = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    const jwt = await new SignJWT({ email: mail }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(`https://${team}`).setAudience(aud).setIssuedAt().setExpirationTime('1h').sign(priv);
    const req = new Request(request);
    req.headers.set('Cf-Access-Jwt-Assertion', jwt);
    return handleOwner(req, { ...env, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, OWNER_EMAIL: mail }, keySet);
  }
};
