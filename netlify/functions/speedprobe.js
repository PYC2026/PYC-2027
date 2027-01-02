// Temporary: times one small database trip from this server. Returns only times.
const { createClient } = require('@supabase/supabase-js');
const t0 = Date.now(); let calls = 0;
exports.handler = async (event) => {
  calls++; const out = { region: process.env.AWS_REGION, node: process.version, call: calls, settings: !!process.env.SUPABASE_URL };
  if (!(event.queryStringParameters || {}).quick && out.settings) {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY); out.tripMs = [];
    for (let i = 0; i < 8; i++) { const a = process.hrtime.bigint(); const { error } = await db.from('accommodation_types').select('id').limit(1); out.tripMs.push(error ? 'error' : Math.round(Number(process.hrtime.bigint() - a) / 1e6)); }
    const a = process.hrtime.bigint(); await Promise.all([1, 2, 3, 4, 5, 6].map(() => db.from('accommodation_types').select('id').limit(1))); out.sixTogetherMs = Math.round(Number(process.hrtime.bigint() - a) / 1e6);
  }
  out.big = (event.queryStringParameters || {}).big ? Array.from({ length: 20000 }, (_, i) => ({ id: i, name: 'sample row' })) : undefined;
  return { statusCode: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }, body: JSON.stringify(out) };
};
