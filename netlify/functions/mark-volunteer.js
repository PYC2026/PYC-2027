const { guardedReads, noLogin } = require('./admin-auth-helper');
const { readRooms, readRequests, removePerson } = require('./lodging-cleanup');
const { createClient } = require('@supabase/supabase-js');

// Admin tool: mark an accommodation (dorm) reservation as 'Volunteer'.
// Used when a person will stay in separate volunteer accommodation, freeing
// their dorm spot for others.
//
// What it does:
//   1. Sets the reservation's payment_status to 'Volunteer'
//   2. FREES the spot(s) back into accommodation_availability (capacity goes up)
//   3. Removes the person from any current room assignment
//   4. Removes them from any active roommate request (as member or requester)
//   5. They will be excluded from future auto-assign runs (Volunteer is not an
//      assignable status)
//
// Payment record is left intact (amount paid, proof, etc.) — only the status
// changes. No email is sent (admin handles volunteer communication separately).
//
// Input (POST JSON): { reservationId }
// Output: { success, message, freedSpots, cleanup: {...} }
//
// Re-runnable: if already 'Volunteer', it makes no further changes (won't double-free spots).

const FREED_FROM_STATUSES = ['Pending', 'Paid', 'Pending Review', 'Resubmitted'];

exports.handler = async (event) => {
  if (noLogin(event)) return noLogin(event); // the login itself is checked with the first reads, below
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };

  try {
    let parsed;
    try { parsed = JSON.parse(event.body) || {}; } catch (e) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid request' }) };
    }

    const reservationId = parsed.reservationId;
    if (!reservationId) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'reservationId required' }) };
    }

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // The login, the reservation, the rooms and the roommate groups, asked for together
    const { denied, data } = await guardedReads(event, ['admin', 'accommodation'], () => Promise.all([
      supabase.from('accommodation_reservations').select('*').eq('id', reservationId).single(), readRooms(supabase), readRequests(supabase)]));
    if (denied) return denied;
    const [{ data: res, error: resErr }, { data: rooms, error: roomErr }, { data: requests, error: reqErr }] = data;
    if (roomErr || reqErr) throw new Error((roomErr || reqErr).message); // nothing changed yet

    if (resErr || !res) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'Reservation not found' }) };
    }

    // Only dorm reservations are relevant here (tents are a different model)
    if (res.accommodation_type !== 'girls_dorm' && res.accommodation_type !== 'boys_dorm') {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'This is not a dorm reservation (' + (res.accommodation_type || 'unknown') + '). Only dorm reservations can be marked Volunteer here.' }) };
    }

    if (res.payment_status === 'Volunteer') {
      return { statusCode: 200, headers, body: JSON.stringify({
        success: true,
        message: 'This reservation is already marked Volunteer. No changes made.',
        alreadyVolunteer: true
      }) };
    }

    // Whether we should free the spots: only if the reservation currently holds a
    // live spot (i.e., it was in an active status that had decremented availability).
    const shouldFreeSpots = FREED_FROM_STATUSES.includes(res.payment_status);
    const spotsToFree = parseInt(res.spots_requested, 10) || 0;

    // Resolve the registrant's PYC for cleanup work
    const [{ data: reg }, { error: updErr }] = await Promise.all([
      res.registration_id ? supabase.from('registrations').select('confirmation_number').eq('id', res.registration_id).maybeSingle() : { data: null },
      supabase.from('accommodation_reservations').update({ payment_status: 'Volunteer' }).eq('id', reservationId)
    ]);
    if (updErr) return { statusCode: 500, headers, body: JSON.stringify({ error: 'Failed to update reservation: ' + updErr.message }) };
    // accommodation_availability is a view that counts reservations, so the new status frees the spot by itself.
    const freedSpots = shouldFreeSpots ? spotsToFree : 0;
    const pyc = ((reg && reg.confirmation_number) || '').toUpperCase();
    const { roomsModified, roommateRequestsModified } = pyc ? await removePerson(supabase, pyc, rooms, requests) : { roomsModified: 0, roommateRequestsModified: 0 };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message: (res.registrant_name || 'Reservation') + ' marked as Volunteer' +
          (freedSpots > 0 ? '. Freed ' + freedSpots + ' dorm spot' + (freedSpots === 1 ? '' : 's') : '') +
          (roomsModified > 0 ? '. Removed from ' + roomsModified + ' room' + (roomsModified === 1 ? '' : 's') : '') +
          (roommateRequestsModified > 0 ? '. Updated ' + roommateRequestsModified + ' roommate request' + (roommateRequestsModified === 1 ? '' : 's') : '') +
          '.',
        freedSpots: freedSpots,
        cleanup: { roomsModified: roomsModified, roommateRequestsModified: roommateRequestsModified }
      })
    };
  } catch (err) {
    console.error('mark-volunteer error:', err && err.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error: ' + err.message }) };
  }
};

// Turn payment-screenshot addresses into short-lived signed links (private bucket).
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
