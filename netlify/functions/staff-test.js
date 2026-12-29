const { createClient } = require('@supabase/supabase-js');
const { login } = require('./login-guard');
const { requireAdmin, endSession, extractSessionToken } = require('./admin-auth-helper');
const { TEST_MARK } = require('./test-mode');

/**
 * Behind the staff test page. The admin login starts a two hour "tester" session that can
 * use the held sign-up form and manage test sign-ups, and nothing else.
 *
 * POST { action: 'login', username, password }
 *      { action: 'list' }     how many test sign-ups there are
 *      { action: 'remove' }   deletes every test sign-up (volunteer ones too) and its screenshots
 *      { action: 'logout' }
 */
const HOURS = 2;
const BUCKET = 'payment-proofs', FOLDER = 'payment-proofs';
const headers = {
  'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow'
};
const noTable = e => !!e && (e.code === '42P01' || e.code === 'PGRST205'); // the volunteer table may not exist yet
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  let action;
  try { action = JSON.parse(event.body || '{}').action; } catch (e) { return reply(400, { error: 'Invalid request' }); }

  if (action === 'login') {
    const r = await login(event, { admin: 'tester' }, HOURS); // admin name and password only
    return reply(r.status, r.body);
  }
  const denied = await requireAdmin(event, ['tester']);
  if (denied) return denied;

  try {
    if (action === 'logout') { await endSession(extractSessionToken(event)); return reply(200, { success: true }); }
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    if (action === 'list') {
      const { data, error } = await supabase.from('registrations')
        .select('first_name, last_name, confirmation_number, payment_status, created_at')
        .eq('other_source', TEST_MARK).order('created_at', { ascending: false }).limit(1000);
      if (error) throw new Error(error.message);
      const { data: vols, error: volErr } = await supabase.from('volunteer_applications')
        .select('first_name, last_name, created_at').eq('is_test', true).order('created_at', { ascending: false }).limit(1000);
      if (volErr && !noTable(volErr)) throw new Error(volErr.message);
      const tests = data.map(r => ({ name: r.first_name + ' ' + r.last_name, number: r.confirmation_number, status: r.payment_status }))
        .concat((vols || []).map(r => ({ name: r.first_name + ' ' + r.last_name, number: 'Volunteer', status: 'Saved' })));
      return reply(200, { success: true, count: tests.length, tests: tests.slice(0, 20) });
    }

    if (action === 'remove') {
      // Only rows carrying the mark. The public form can't set it.
      const { data, error } = await supabase.from('registrations').delete().eq('other_source', TEST_MARK).select('id');
      if (error) throw new Error(error.message);
      const { data: vols, error: volErr } = await supabase.from('volunteer_applications').delete().eq('is_test', true).select('id');
      if (volErr && !noTable(volErr)) throw new Error(volErr.message);
      // Their screenshots all start with "test-".
      const { data: files, error: listErr } = await supabase.storage.from(BUCKET).list(FOLDER, { limit: 1000, search: 'test-' });
      const paths = (files || []).map(f => f.name).filter(n => /^test-/.test(n)).map(n => FOLDER + '/' + n);
      let picturesLeft = !!listErr;
      if (paths.length) { const { error: rmErr } = await supabase.storage.from(BUCKET).remove(paths); picturesLeft = !!rmErr; }
      return reply(200, { success: true, removed: (data || []).length + (vols || []).length, picturesLeft });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('staff-test error:', e.message);
    return reply(500, { error: 'Something went wrong. Please try again.' });
  }
};
