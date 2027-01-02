const { readsOnly } = require('./admin-auth-helper');
const { readAll, chunks } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

const VALID_FILTERS = ['all', 'pending_review', 'resubmitted', 'paid', 'pending', 'rejected', 'admin_added'];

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
      if (filter === 'admin_added') query = query.eq('admin_added', true).neq('payment_status', 'Cancelled');
      return query.order('created_at', { ascending: false }).order('id');
    });

    // The screenshots are shown by payment-proofs-combined; these lists never use them.
    const reservations = rows.map(({ payment_proof_url, ...r }) => r);
    if (filter === 'admin_added') { // the volunteers tab also shows each person's PYC number
      const ids = [...new Set(reservations.map(r => r.registration_id).filter(Boolean))];
      const regs = (await Promise.all(chunks(ids, 100).map(part => supabase.from('registrations').select('id, confirmation_number').in('id', part)))).flatMap(x => x.data || []);
      reservations.forEach(r => { r.confirmation_number = (regs.find(x => x.id === r.registration_id) || {}).confirmation_number || ''; });
    }
    return { statusCode: 200, headers, body: JSON.stringify({ success: true, reservations }) };
  } catch (error) {
    console.error('Accommodation list error:', error.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error' }) };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin', 'accommodation'], exports.handler);
