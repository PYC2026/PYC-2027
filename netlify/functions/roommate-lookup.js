const { createClient } = require('@supabase/supabase-js');
const { isRateLimited } = require('./abuse-guard');
const { withLodgingOpen, byNumbers, ownFrom, companionFrom, fullName } = require('./lodging-guard');
const { activeRequests, isIn } = require('./roommate-requests');

// A registered person (own email + PYC number) looks up a roommate by full name + PYC number.
const headers = { 'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

exports.handler = withLodgingOpen(async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (isRateLimited(event, 'roommate-lookup', 15, 10 * 60 * 1000)) return reply(429, { error: 'Too many tries. Please wait a few minutes.' });
  try {
    const b = JSON.parse(event.body || '{}');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    const [found, { blocking }] = await Promise.all([byNumbers(supabase, [b.ownPyc, b.pycNumber]), activeRequests(supabase)]);
    const me = ownFrom(found, b.email, b.ownPyc);
    if (!me) return reply(403, { found: false, message: 'Please look up your own registration first.' });
    const other = companionFrom(found, b.companionName, b.pycNumber);
    if (!other) return reply(200, { found: false, message: 'No match found. Enter their full name as registered and their PYC number.' });
    if (me.gender && other.gender && me.gender !== other.gender) return reply(200, { found: false, message: 'Roommates must be the same gender.' });
    return reply(200, {
      found: true, name: fullName(other), pycNumber: other.confirmation_number,
      alreadyInGroup: blocking.some(r => isIn(r, other.confirmation_number))
    });
  } catch (err) {
    console.error('Roommate lookup error:', err.message);
    return reply(500, { error: 'Server error.' });
  }
});
