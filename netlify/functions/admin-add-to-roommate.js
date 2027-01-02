const { guardedReads, noLogin } = require('./admin-auth-helper');
const { readAll } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

// Admin tool: manually add a registered delegate to an existing roommate request.
// Used when someone should be grouped together but wasn't included in the original request.
//
// Input (POST JSON):
//   { requestId: UUID, pycNumber: string, searchName?: string }
//
// Validation performed:
//   1. requestId exists and is Active
//   2. PYC exists and the name matches (fuzzy)
//   3. Person has uploaded payment proof for accommodation (Pending Review / Resubmitted / Paid)
//   4. Person is not already in this or any other active roommate request
//   5. Group doesn't exceed max 4 members (1 requester + 3 requested = 4)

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

    const requestId = (parsed.requestId || '').trim();
    const pycNumber = (parsed.pycNumber || '').trim().toUpperCase();
    const searchName = (parsed.searchName || '').trim().toLowerCase();
    const forceOverride = parsed.forceOverride === true;

    if (!requestId) return { statusCode: 400, headers, body: JSON.stringify({ error: 'requestId required' }) };
    if (!pycNumber) return { statusCode: 400, headers, body: JSON.stringify({ error: 'PYC number required' }) };

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // 1. The login, every active group, the person and the reservations with a screenshot, together
    const { denied, data } = await guardedReads(event, ['admin', 'accommodation'], () => Promise.all([
      supabase.from('roommate_requests').select('id, requester_name, requester_pyc, requester_gender, requester_registration_id, requested_members').eq('status', 'Active'),
      supabase.from('registrations').select('id, first_name, last_name, email, gender, confirmation_number').eq('confirmation_number', pycNumber),
      readAll(() => supabase.from('accommodation_reservations').select('registration_id, registrant_email', { count: 'exact' }).in('payment_status', ['Pending Review', 'Resubmitted', 'Paid']).order('id')).then(rows => ({ data: rows }))
    ]));
    if (denied) return denied;
    const [{ data: allReqs, error: reqErr }, { data: matches, error: e2 }, { data: validReservations, error: e3 }] = data;
    if (e2 || e3) throw new Error((e2 || e3).message);
    const targetReq = (allReqs || []).find(r => r.id === requestId);

    if (reqErr || !targetReq) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'Roommate request not found or not active' }) };
    }

    const currentMembers = Array.isArray(targetReq.requested_members) ? targetReq.requested_members : [];
    // Max 4 total (1 requester + 3 requested)
    if (currentMembers.length >= 3) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'This roommate group already has the maximum 4 members. Cannot add more.' }) };
    }

    // 2. Look up the person by PYC
    if (!matches || matches.length === 0) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'No registrant found with PYC ' + pycNumber }) };
    }

    let person = matches[0];

    // Optional name check (fuzzy) when multiple match or for confirmation
    if (searchName && matches.length > 1) {
      const named = matches.find(function(m) {
        var full = (m.first_name + ' ' + m.last_name).toLowerCase();
        return full.includes(searchName) || searchName.includes((m.first_name || '').toLowerCase());
      });
      if (named) person = named;
    }

    // 3. Check that person has a reservation with proof uploaded
    // (by their own registration, or by email when the family's booking is under someone else's)
    const sameEmail = e => person.email && String(e || '').toLowerCase() === person.email.toLowerCase();
    if (!(validReservations || []).some(r => r.registration_id === person.id || sameEmail(r.registrant_email))) {
      return { statusCode: 400, headers, body: JSON.stringify({
        error: person.first_name + ' ' + person.last_name + ' does not have an active accommodation reservation. They must reserve first.'
      }) };
    }

    // 4. Check person isn't already in any roommate group (including this one)
    // Preflight: gather valid reservation owners (so stale rejected requests don't block)
    const validRegIds = new Set((validReservations || []).map(function(r) { return r.registration_id; }).filter(Boolean));

    // Check if they made their own request
    const ownReqs = (allReqs || []).filter(r => r.requester_pyc === pycNumber);
    const blockingOwn = (ownReqs || []).filter(function(r) { return validRegIds.has(r.requester_registration_id); });
    if (blockingOwn.length > 0) {
      return { statusCode: 400, headers, body: JSON.stringify({
        error: person.first_name + ' ' + person.last_name + ' already has their own roommate request. Cancel theirs first.'
      }) };
    }

    // Check if they're in someone else's request
    for (const req of (allReqs || [])) {
      if (!validRegIds.has(req.requester_registration_id)) continue; // stale, ignore
      const mbrs = Array.isArray(req.requested_members) ? req.requested_members : [];
      for (const m of mbrs) {
        if (m.pycNumber && m.pycNumber.toUpperCase() === pycNumber) {
          if (req.id === requestId) {
            return { statusCode: 400, headers, body: JSON.stringify({ error: person.first_name + ' is already in this group.' }) };
          }
          return { statusCode: 400, headers, body: JSON.stringify({
            error: person.first_name + ' ' + person.last_name + ' is already in ' + req.requester_name + '\'s roommate group.'
          }) };
        }
      }
    }

    // 5. Gender check — warn (not block) if genders don't match.
    // Dorms are gender-restricted, so mismatched groups will fail auto-assign.
    // Admin can override by re-submitting with forceOverride=true.
    const personGender = person.gender || null;
    const requestGender = targetReq.requester_gender || null;
    if (!forceOverride && personGender && requestGender && personGender !== requestGender) {
      return {
        statusCode: 409,
        headers,
        body: JSON.stringify({
          genderMismatch: true,
          personName: person.first_name + ' ' + person.last_name,
          personGender: personGender,
          requestGender: requestGender,
          requesterName: targetReq.requester_name,
          message: person.first_name + ' is ' + personGender + ' but this group is ' + requestGender + '. Dorms are gender-separated, so this may cause auto-assign to fail.'
        })
      };
    }

    // 6. All checks passed — append to the request
    const newMember = {
      name: person.first_name + ' ' + person.last_name,
      pycNumber: person.confirmation_number,
      registrationId: person.id,
      gender: person.gender || null
    };
    const updatedMembers = currentMembers.concat([newMember]);

    // Only if the group is still what was read, so two people added at once can't erase each other
    const { data: changed, error: updateErr } = await supabase
      .from('roommate_requests')
      .update({ requested_members: updatedMembers })
      .eq('id', requestId).eq('requested_members', JSON.stringify(currentMembers)).select('id');
    if (!updateErr && (!changed || !changed.length)) return { statusCode: 409, headers, body: JSON.stringify({ error: 'Someone else just changed this group. Please refresh and try again.' }) };

    if (updateErr) {
      console.error('Update error:', updateErr.message);
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Failed to update roommate request' }) };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message: newMember.name + ' added to ' + targetReq.requester_name + '\'s roommate group',
        addedMember: newMember
      })
    };
  } catch (err) {
    console.error('admin-add-to-roommate error:', err && err.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error' }) };
  }
};

// Turn payment-screenshot addresses into short-lived signed links (private bucket).
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
