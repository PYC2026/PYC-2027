// Temporary: compares ways of making one small database trip from this server. Returns only times.
const { createClient } = require('@supabase/supabase-js'); const https = require('https');
const ms = a => Math.round(Number(process.hrtime.bigint() - a) / 1e6), now = () => process.hrtime.bigint();
const agent = new https.Agent({ keepAlive: true, maxSockets: 10 }); let calls = 0;
const viaHttps = (url, headers, ag) => new Promise((res, rej) => { const q = https.request(url, { agent: ag, headers }, r => { let n = 0; r.on('data', d => n += d.length); r.on('end', () => res({ reused: q.reusedSocket, conn: r.headers.connection, ka: r.headers['keep-alive'], srv: r.headers.server, t: r.headers['x-envoy-upstream-service-time'], status: r.statusCode })); }); q.on('error', rej); q.end(); });
exports.handler = async (event) => {
  calls++; const out = { region: process.env.AWS_REGION, node: process.version, call: calls }; const q = event.queryStringParameters || {};
  if (!q.quick) {
    const K = process.env.SUPABASE_SERVICE_KEY, base = process.env.SUPABASE_URL, url = base + '/rest/v1/accommodation_types?select=id&limit=1', h = { apikey: K, Authorization: 'Bearer ' + K };
    try { out.lib = require('@supabase/supabase-js/package.json').version; } catch (e) { out.lib = 'n/a'; }
    const many = async f => { const r = []; for (let i = 0; i < 6; i++) { const a = now(); await f(i); r.push(ms(a)); } return r; };
    const db = createClient(base, K); const info = [];
    out.library = await many(() => db.from('accommodation_types').select('id').limit(1));
    out.plainFetch = await many(async i => { const r = await fetch(url, { headers: h }); await r.text(); if (i === 1) out.fetchHeaders = { conn: r.headers.get('connection'), ka: r.headers.get('keep-alive'), srv: r.headers.get('server'), timing: r.headers.get('server-timing'), t: r.headers.get('x-envoy-upstream-service-time'), ray: (r.headers.get('cf-ray') || '').split('-')[1], status: r.status }; });
    out.keptOpen = await many(async i => { info[i] = await viaHttps(url, h, agent); }); out.keptOpenInfo = info[2];
    out.health = await many(async () => { const r = await fetch(base + '/auth/v1/health', { headers: { apikey: K } }); await r.text(); });
  }
  return { statusCode: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }, body: JSON.stringify(out) };
};
