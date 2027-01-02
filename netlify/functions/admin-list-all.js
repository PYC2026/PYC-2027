const { isTest, TEST_MARK } = require('./test-mode');
const { readsOnly, forRole } = require('./admin-auth-helper');
const { readAll, countOf } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

/**
 * The registrations, for the staff pages. Each page asks for the view it needs, so the
 * database and the browser don't move thousands of full records for a handful of fields:
 *
 *   ?view=counts           { total, checkedIn } for the check-in counter
 *   ?view=group&id=...     the people of one group
 *   ?view=groups           everyone who registered in a group, for the check-in page
 *   ?view=list             everyone, for the lists, filters and exports (no screenshots)
 *   ?view=tools            everyone, for the "find missing..." tools; payment_proof_url is only true or null
 *   ?view=pyc              id and PYC number only
 *   ?view=proofs           only payments waiting for review, with the screenshot links
 *   ?view=payments         everyone with a payment; says only whether there is a screenshot
 *   ?view=proof&id=...     one person's screenshot link, asked for when "View" is tapped
 *   (no view)              every column of everyone, as before
 *
 * &tests=1 (admin login) keeps staff test sign-ups in, so a test can be approved like a real one.
 */
const PERSON = 'id, first_name, last_name, confirmation_number, payment_status, checked_in, other_source';
const DESK = PERSON + ', registration_type, group_id, is_primary, tshirt_size, meal_plan';
const VIEWS = {
  group: DESK,
  groups: DESK,
  list: DESK + ', created_at, email, phone, gender, age, pyc_count, location_type, region, city, country, payment_method, payment_account, transaction_reference, total_amount',
  tools: PERSON + ', created_at, email, gender, meal_plan, payment_proof_url',
  pyc: 'id, confirmation_number, other_source',
  proofs: PERSON + ', created_at, email, registration_type, group_id, total_amount, payment_method, payment_account, transaction_reference, payment_proof_url, payment_proof_uploaded_at',
  payments: PERSON + ', created_at, total_amount, payment_method, payment_account, payment_proof_url, payment_proof_uploaded_at',
  proof: 'id, other_source, payment_proof_url'
};
// The smaller logins only get the views their own pages use.
const VIEWS_FOR = { checkin: ['counts', 'group', 'groups'], accommodation: ['pyc', 'list', ''] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

exports.handler = async (event, context) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  const q = event.queryStringParameters || {};
  const view = q.view || '';
  const reply = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
  if (view && view !== 'counts' && !VIEWS[view]) return reply(400, { error: 'Unknown view' });
  if (VIEWS_FOR[event.staffRole] && !VIEWS_FOR[event.staffRole].includes(view)) {
    return reply(403, { error: 'This login can\'t open that. Please use an admin login.' });
  }
  if ((view === 'group' || view === 'proof') && !UUID.test(q.id || '')) return reply(400, { error: 'Missing id' });

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );

    if (view === 'counts') {
      // Paid and Pending Review, without staff tests.
      const people = () => supabase.from('registrations').select('id', { count: 'exact', head: true })
        .in('payment_status', ['Paid', 'Pending Review'])
        .or('other_source.is.null,other_source.neq."' + TEST_MARK + '"');
      const [total, checkedIn] = await Promise.all([countOf(people()), countOf(people().eq('checked_in', true))]);
      return reply(200, { total, checkedIn });
    }

    // Supabase/PostgREST returns at most 1000 rows per request, so readAll pages through
    // until every row is in. Sorting by id as well keeps the pages from overlapping.
    const all = await readAll(later => {
      let query = supabase.from('registrations').select(VIEWS[view] || '*', later ? {} : { count: 'exact' });
      if (view === 'proof') query = query.eq('id', q.id);
      if (view === 'group') query = query.eq('group_id', q.id);
      if (view === 'groups') query = query.eq('registration_type', 'group');
      if (view === 'proofs') query = query.eq('payment_status', 'Pending Review').not('payment_proof_url', 'is', null);
      return query.order('created_at', { ascending: false }).order('id');
    }, { groups: 2, list: 4, tools: 4, pyc: 4, payments: 4 }[view] || 1);

    // Staff test sign-ups stay out of every list and count. The payment review tabs ask for
    // them with ?tests=1 (admin login), so a test can be approved like a real one.
    const withTests = event.staffRole === 'admin' && q.tests === '1';
    let rows = withTests ? all.map(r => (isTest(r) ? Object.assign({ is_test: true }, r) : r)) : all.filter(r => !isTest(r));
    if (view) rows = rows.map(({ other_source, ...r }) => r);
    if (view === 'tools' || view === 'payments') rows.forEach(r => { r.payment_proof_url = r.payment_proof_url ? true : null; });

    return reply(200, forRole(event, rows));

  } catch (error) {
    console.error('Admin list all error:', error && error.message);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to fetch registrations'
      })
    };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin', 'checkin', 'accommodation'], exports.handler);

// Turn payment-screenshot addresses into short-lived signed links (private bucket), only once the login has passed.
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
