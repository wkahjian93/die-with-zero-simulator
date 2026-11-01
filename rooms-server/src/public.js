// Student-facing Worker. Passes only /api/* to the Workshop object. There are no Owner routes here.
export { Workshop } from './workshop.js';

const allowed = (env, origin) => (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean).includes(origin);

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin'
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), origin = request.headers.get('Origin');
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    if (origin && !allowed(env, origin)) return new Response('Forbidden', { status: 403 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: origin ? cors(origin) : {} });

    const res = await env.WORKSHOP.get(env.WORKSHOP.idFromName('main')).fetch(request);
    if (res.status === 101 || !origin) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors(origin))) out.headers.set(k, v);
    return out;
  }
};
