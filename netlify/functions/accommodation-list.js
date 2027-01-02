const { readsOnly } = require('./admin-auth-helper');
const { readAll } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

const VALID_FILTERS = ['all', 'pending_review', 'resubmitted', 'paid', 'pending', 'rejected'];

exports.handler = async (event, context) => {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    
    const rawFilter = (event.queryStringParameters?.filter || 'all').toLowerCase();
    const filter = VALID_FILTERS.includes(rawFilter) ? rawFilter : 'all';

    const STATUS = { pending_review: 'Pending Review', resubmitted: 'Resubmitted', paid: 'Paid', pending: 'Pending', rejected: 'Rejected' };
    const rows = await readAll(() => {
      let query = supabase
        .from('accommodation_reservations')
        .select('*', { count: 'exact' });
      if (STATUS[filter]) query = query.eq('payment_status', STATUS[filter]);
      return query.order('created_at', { ascending: false }).order('id');
    });

    // The screenshots are shown by payment-proofs-combined; these lists never use them.
    const reservations = rows.map(({ payment_proof_url, ...r }) => r);
    return { statusCode: 200, headers, body: JSON.stringify({ success: true, reservations }) };
  } catch (error) {
    console.error('Accommodation list error:', error.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error' }) };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin', 'accommodation'], exports.handler);
