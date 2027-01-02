const { createClient } = require('@supabase/supabase-js');
const { isRateLimited } = require('./abuse-guard');
const { withLodgingOpen, byNumbers, ownFrom, companionFrom, fullName } = require('./lodging-guard');

// A registered person (own email + PYC number) looks up a tent companion by full name + PYC number.
const headers = { 'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const WITH_PROOF = ['Pending Review', 'Resubmitted', 'Paid'];

exports.handler = withLodgingOpen(async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (isRateLimited(event, 'tent-lookup', 15, 10 * 60 * 1000)) return reply(429, { error: 'Too many tries. Please wait a few minutes.' });
  try {
    const b = JSON.parse(event.body || '{}');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const [found, { data: tents, error: e1 }] = await Promise.all([
      byNumbers(supabase, [b.ownPyc, b.pycNumber]),
      supabase.from('tent_reservations').select('members').eq('status', 'Active').in('payment_status', WITH_PROOF)]);
    const me = ownFrom(found, b.email, b.ownPyc);
    if (!me) return reply(403, { found: false, message: 'Please look up your own registration first.' });
    const other = companionFrom(found, b.companionName, b.pycNumber);
    if (!other) return reply(200, { found: false, message: 'No match found. Enter their full name as registered and their PYC number.' });

    const { data: rooms, error: e2 } = await supabase.from('accommodation_reservations').select('id').eq('registration_id', other.id).in('payment_status', WITH_PROOF).limit(1);
    if (e1 || e2) throw new Error((e1 || e2).message);
    return reply(200, {
      found: true, name: fullName(other), pycNumber: other.confirmation_number,
      alreadyReserved: (tents || []).some(t => (Array.isArray(t.members) ? t.members : []).some(m => m.pycNumber === other.confirmation_number)),
      hasAccommodation: !!(rooms && rooms.length)
    });
  } catch (err) {
    console.error('Tent lookup error:', err.message);
    return reply(500, { error: 'Server error' });
  }
});
