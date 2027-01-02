/**
 * Shared reads for the roommate functions. A request only blocks other people when its
 * requester has a lodging reservation with a payment screenshot; abandoned ones don't.
 */
const up = v => String(v || '').trim().toUpperCase();
const membersOf = r => (Array.isArray(r.requested_members) ? r.requested_members : []);

const { readAll } = require('./rows-helper');
/** Is this group's requester booked? Their own booking, or one under the same email (a family books once). */
const bookedTest = rows => { const ids = new Set(rows.map(r => r.registration_id).filter(Boolean)), mails = new Set(rows.map(r => String(r.registrant_email || '').toLowerCase()).filter(Boolean)); return q => ids.has(q.requester_registration_id) || mails.has(String(q.requester_email || '').toLowerCase()); };
const bookedRows = supabase => readAll(() => supabase.from('accommodation_reservations').select('registration_id, registrant_email', { count: 'exact' }).in('payment_status', ['Pending Review', 'Resubmitted', 'Paid']).order('id'));

async function activeRequests(supabase) {
  const [rows, { data: all, error: e2 }] = await Promise.all([
    bookedRows(supabase),
    supabase.from('roommate_requests').select('*').eq('status', 'Active')
  ]);
  if (e2) throw new Error(e2.message);
  return { all: all || [], blocking: (all || []).filter(bookedTest(rows)) };
}
const isIn = (request, pyc) => up(request.requester_pyc) === up(pyc) || membersOf(request).some(m => up(m.pycNumber) === up(pyc));

module.exports = { up, membersOf, activeRequests, isIn, bookedRows, bookedTest };

// Netlify gives every file here an address. This one only helps the others, so it answers "not found".
module.exports.handler = async () => ({ statusCode: 404, body: 'Not found' });
