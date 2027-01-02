const { guardedReads, noLogin } = require('./admin-auth-helper');
const { readRooms, readRequests, removePerson } = require('./lodging-cleanup');
const { createClient } = require('@supabase/supabase-js');

// Admin tool: cancel an accommodation reservation with full cleanup.
// What it does:
//   1. Marks the reservation as 'Cancelled'
//   2. Removes the person from any room assignment (cleanup)
//   3. Removes them from any active roommate request they're in or own
//   4. Returns a summary of what was changed
//
// Note: This does NOT email the registrant — admin handles communication
// outside the system. (If you want optional email later, add a sendEmail flag
// and wire it to accommodation-email-helper.js's sendRejectedEmail.)
//
// Input (POST JSON): { reservationId, reason?: string } (the reason is not kept: reservations have no place for it)
// Output: { success, message, cleanup: { roomsModified, roommateRequestsModified } }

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

    if (res.payment_status === 'Cancelled') {
      return { statusCode: 200, headers, body: JSON.stringify({
        success: true,
        message: 'Reservation was already cancelled. No changes made.',
        alreadyCancelled: true
      }) };
    }

    // Resolve the registrant's PYC for cleanup work. The reservation has
    // registrant_email and registration_id; the PYC lives on the linked
    // registration.
    const [{ data: reg }, { error: cancelErr }] = await Promise.all([
      res.registration_id ? supabase.from('registrations').select('confirmation_number').eq('id', res.registration_id).maybeSingle() : { data: null },
      supabase.from('accommodation_reservations').update({ payment_status: 'Cancelled' }).eq('id', reservationId)
    ]);
    if (cancelErr) return { statusCode: 500, headers, body: JSON.stringify({ error: 'Failed to cancel reservation: ' + cancelErr.message }) };
    const pyc = ((reg && reg.confirmation_number) || '').toUpperCase();
    const { roomsModified, roommateRequestsModified } = pyc ? await removePerson(supabase, pyc, rooms, requests) : { roomsModified: 0, roommateRequestsModified: 0 };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message: 'Reservation cancelled for ' + (res.registrant_name || '?') +
          (roomsModified > 0 ? '. Removed from ' + roomsModified + ' room assignment' + (roomsModified === 1 ? '' : 's') : '') +
          (roommateRequestsModified > 0 ? '. Updated ' + roommateRequestsModified + ' roommate request' + (roommateRequestsModified === 1 ? '' : 's') : '') +
          '.',
        cleanup: {
          roomsModified: roomsModified,
          roommateRequestsModified: roommateRequestsModified
        }
      })
    };
  } catch (err) {
    console.error('cancel-reservation error:', err && err.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error: ' + err.message }) };
  }
};

// Turn payment-screenshot addresses into short-lived signed links (private bucket).
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
