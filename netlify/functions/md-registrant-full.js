const { readsOnly } = require('./admin-auth-helper');
const { createClient } = require('@supabase/supabase-js');

// Unified registrant lookup for the master dashboard.
// Given a name / email / PYC, returns a list of matching people with their
// complete picture: registration + conference group + dorm reservations +
// tent reservations + roommate requests.
//
// Two modes:
//   POST { query: "john" }  → returns array of matches (slim summary)
//   POST { registrationId: "uuid" } → returns full details for one person

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };

  try {
    let parsed;
    try { parsed = JSON.parse(event.body); } catch (e) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid request' }) };
    }

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    const registrationId = (parsed.registrationId || '').trim();
    const query = String(parsed.query || '').replace(/[,()"\\]/g, ' ').trim().slice(0, 200); // these have a meaning in the filters below

    // Mode 1: Full details for one registrant
    if (registrationId) {
      return await getFullDetails(supabase, headers, registrationId);
    }

    // Mode 2: Search by name/email/PYC — returns match list
    if (!query || query.length < 2) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Search query required (min 2 characters)' }) };
    }

    return await searchRegistrants(supabase, headers, query);
  } catch (err) {
    console.error('md-registrant-full error:', err && err.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error' }) };
  }
};

async function searchRegistrants(supabase, headers, query) {
  const q = query.replace(/[,()"\\]/g, ' ').trim(); // these have a meaning in the filters below
  const isEmail = q.includes('@');
  const isPyc = /^pyc/i.test(q);
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q);

  let results = [];

  if (isUuid) {
    const { data } = await supabase
      .from('registrations')
      .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
      .eq('id', q)
      .limit(10);
    results = data || [];
  } else if (isPyc) {
    const { data } = await supabase
      .from('registrations')
      .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
      .ilike('confirmation_number', '%' + q + '%')
      .order('created_at', { ascending: false })
      .limit(30);
    results = data || [];
  } else if (isEmail) {
    const { data } = await supabase
      .from('registrations')
      .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
      .ilike('email', '%' + q + '%')
      .order('created_at', { ascending: false })
      .limit(30);
    results = data || [];
  } else {
    // Name search — try both first and last name
    const parts = q.split(/\s+/).filter(function(p) { return p.length > 0; });
    if (parts.length >= 2) {
      const first = parts[0];
      const last = parts.slice(1).join(' ');
      const { data } = await supabase
        .from('registrations')
        .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
        .or('and(first_name.ilike.%' + first + '%,last_name.ilike.%' + last + '%),and(first_name.ilike.%' + last + '%,last_name.ilike.%' + first + '%)')
        .order('created_at', { ascending: false })
        .limit(30);
      results = data || [];
      if (results.length === 0) {
        // Try broader OR match
        const { data: d2 } = await supabase
          .from('registrations')
          .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
          .or('first_name.ilike.%' + first + '%,last_name.ilike.%' + last + '%,first_name.ilike.%' + last + '%,last_name.ilike.%' + first + '%')
          .order('created_at', { ascending: false })
          .limit(30);
        results = d2 || [];
      }
    } else {
      const { data } = await supabase
        .from('registrations')
        .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, group_id, is_primary, registration_type, checked_in, region, location_type')
        .or('first_name.ilike.%' + q + '%,last_name.ilike.%' + q + '%')
        .order('created_at', { ascending: false })
        .limit(30);
      results = data || [];
    }
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ success: true, count: results.length, matches: results })
  };
}

async function getFullDetails(supabase, headers, registrationId) {
  // Asked for in two rounds instead of one after another: first what only needs the id, then what
  // needs the person's email or group. A part that fails is logged and left empty; the rest still shows.
  const table = name => supabase.from(name).select('*');
  const load = async (what, query) => {
    if (!query) return [];
    try {
      const { data, error } = await query;
      if (error) console.error(what + ' error:', error.message);
      return data || [];
    } catch (e) { console.error(what + ' error:', e.message); return []; }
  };
  const [{ data: reg, error: regErr }, dormById, tentsById, activeTents, allReqs] = await Promise.all([
    table('registrations').eq('id', registrationId).single(),
    load('Dorm res', table('accommodation_reservations').eq('registration_id', registrationId)),
    load('Tent res', table('tent_reservations').eq('registration_id', registrationId)),
    load('Tent res', table('tent_reservations').eq('status', 'Active')),
    load('Roommate', table('roommate_requests').eq('status', 'Active'))
  ]);
  if (regErr || !reg) {
    return { statusCode: 404, headers, body: JSON.stringify({ error: 'Registrant not found' }) };
  }

  const email = (reg.email || '').toLowerCase();
  const byEmail = email.replace(/[\\%_]/g, '\\$&'); // "_" in an address is a letter here, not "any letter"
  const [group, dormByEmail, tentsByEmail] = await Promise.all([
    load('Group', reg.group_id && supabase
      .from('registrations')
      .select('id, first_name, last_name, email, gender, age, confirmation_number, payment_status, is_primary, checked_in, tshirt_size, meal_plan')
      .eq('group_id', reg.group_id)
      .order('is_primary', { ascending: false })),
    load('Dorm res', email && table('accommodation_reservations').ilike('registrant_email', byEmail)),
    load('Tent res', email && table('tent_reservations').ilike('registrant_email', byEmail))
  ]);

  const registrationGroup = group.length > 0 ? group : null;
  const addNew = function(list, more) {
    const have = new Set(list.map(function(r) { return r.id; }));
    return list.concat(more.filter(function(r) { return !have.has(r.id); }));
  };
  const hasPyc = function(members) {
    const pyc = (reg.confirmation_number || '').toUpperCase();
    return !!pyc && Array.isArray(members) && members.some(function(m) { return m.pycNumber && m.pycNumber.toUpperCase() === pyc; });
  };

  // Dorm: by registration or by email. Tents: the same, and tents where this person is a member.
  const dormReservations = addNew(dormById, dormByEmail);
  const tentReservations = addNew(addNew(tentsById, tentsByEmail), activeTents.filter(function(t) { return hasPyc(t.members); }));

  // Roommate requests — as requester or member
  let roommateAsRequester = null;
  let roommateAsMember = null;
  allReqs.forEach(function(rr) {
    if (rr.requester_registration_id === registrationId ||
        (reg.confirmation_number && rr.requester_pyc && rr.requester_pyc.toUpperCase() === reg.confirmation_number.toUpperCase())) {
      roommateAsRequester = rr;
    } else if (hasPyc(rr.requested_members)) {
      roommateAsMember = rr;
    }
  });

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      success: true,
      registrant: reg,
      registrationGroup: registrationGroup,
      dormReservations: dormReservations,
      tentReservations: tentReservations,
      roommateAsRequester: roommateAsRequester,
      roommateAsMember: roommateAsMember
    })
  };
}

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin'], exports.handler);

// Turn payment-screenshot addresses into short-lived signed links (private bucket), only once the login has passed.
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
