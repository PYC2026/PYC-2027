const { createClient } = require('@supabase/supabase-js');
const { countOf } = require('./rows-helper');
const { REAL_NUMBERS_BELOW } = require('./test-mode');
const { validateAdminSession, extractSessionToken, unauthorizedResponse, tokenRole } = require('./admin-auth-helper');

/**
 * Meal QR check (meal.html).
 *
 * GET  ?slots=1                → the list of meal slots
 * GET  ?mealSlot=D1-LUNCH      → how many plates were served for that slot, by plan
 * POST { code, mealSlot }      → check one person and record the meal
 *
 * A person gets a plate when: the PYC number exists, they are checked in,
 * their payment isn't rejected or cancelled, their meal plan includes meals,
 * and they haven't had this meal yet. Needs table meal_redemptions
 * (sql/03-meal-redemptions.sql).
 */

// Meal slots for PYC 2027, June 2–6. PLACEHOLDER until the PYC team confirms
// which meals are served; edit this list and redeploy.
const MEAL_SLOTS = [
  { id: 'D1-DINNER',    label: 'Wed Jun 2 · Dinner' },
  { id: 'D2-BREAKFAST', label: 'Thu Jun 3 · Breakfast' },
  { id: 'D2-LUNCH',     label: 'Thu Jun 3 · Lunch' },
  { id: 'D2-DINNER',    label: 'Thu Jun 3 · Dinner' },
  { id: 'D3-BREAKFAST', label: 'Fri Jun 4 · Breakfast' },
  { id: 'D3-LUNCH',     label: 'Fri Jun 4 · Lunch' },
  { id: 'D3-DINNER',    label: 'Fri Jun 4 · Dinner' },
  { id: 'D4-BREAKFAST', label: 'Sat Jun 5 · Breakfast' },
  { id: 'D4-LUNCH',     label: 'Sat Jun 5 · Lunch' },
  { id: 'D4-DINNER',    label: 'Sat Jun 5 · Dinner' },
  { id: 'D5-BREAKFAST', label: 'Sun Jun 6 · Breakfast' }
];
const MEAL_PLANS_WITH_FOOD = ['vegan', 'vegetarian', 'full', 'half'];
const BLOCKED_STATUSES = ['rejected', 'cancelled'];

const headers = {
  'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};
const reply = (statusCode, obj) => ({ statusCode, headers, body: JSON.stringify(obj) });

function normalizeCode(raw) {
  const m = /(\d{1,5})/.exec(String(raw || ''));
  return m ? 'PYC-' + String(parseInt(m[1], 10)).padStart(4, '0') : null;
}

/** Who has this PYC number, and whether they already had this meal: in one trip, next to the login check. */
const findPerson = (supabase, code, mealSlot) => Promise.all([
  supabase.from('registrations')
    .select('id, first_name, last_name, nickname, confirmation_number, meal_plan, payment_status, checked_in')
    .eq('confirmation_number', code).limit(1),
  supabase.from('meal_redemptions')
    .select('registration_id, redeemed_at').eq('confirmation_number', code).eq('meal_slot', mealSlot).limit(1)
]);
/** Plates served for one meal. Counted by the database, so they don't have to be sent here one by one. */
const countServed = (supabase, mealSlot) => {
  const served = plan => {
    const query = supabase.from('meal_redemptions').select('id', { count: 'exact', head: true })
      .eq('meal_slot', mealSlot)
      .lt('confirmation_number', REAL_NUMBERS_BELOW); // test sign-ups don't count
    return countOf(plan ? query.eq('meal_plan', plan) : query);
  };
  return Promise.all([served(), served('vegan'), served('vegetarian')]);
};
/** Starts those reads before the login check is back. Reads only; what they bring is not used unless the login passes. */
function startReads(event, supabase) {
  if (!['admin', 'checkin'].includes(tokenRole(event))) return null;
  let b;
  try { b = JSON.parse(event.body || '{}') || {}; } catch (e) { return null; }
  const id = event.httpMethod === 'GET' ? (event.queryStringParameters || {}).mealSlot : b.mealSlot;
  if (!MEAL_SLOTS.some(s => s.id === id)) return null;
  const code = normalizeCode(b.code);
  const reads = event.httpMethod === 'GET' ? countServed(supabase, id) : (code ? findPerson(supabase, code, id) : null);
  if (reads) reads.catch(() => {}); // a failed read is reported after the login check
  return reads;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const reads = startReads(event, supabase);
  const session = await validateAdminSession(extractSessionToken(event));
  if (session.retry) return reply(503, { error: 'Could not check your login just now. Please try again.' });
  if (!session.valid) return unauthorizedResponse(headers);
  if (!['admin', 'checkin'].includes(session.role)) return reply(403, { error: 'This login can\'t open the meal check.' });

  const q = event.queryStringParameters || {};

  try {
    if (event.httpMethod === 'GET') {
      if (q.slots) return reply(200, { success: true, slots: MEAL_SLOTS });
      const slot = MEAL_SLOTS.find(s => s.id === q.mealSlot);
      if (!slot) return reply(400, { error: 'Unknown meal.' });
      const [total, vegan, vegetarian] = await reads;
      const counts = { vegan, vegetarian, other: total - vegan - vegetarian, total };
      return reply(200, { success: true, mealSlot: slot.id, counts });
    }

    if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });

    let body;
    try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Invalid request.' }); }
    const slot = MEAL_SLOTS.find(s => s.id === body.mealSlot);
    if (!slot) return reply(400, { error: 'Pick the meal first.' });
    const code = normalizeCode(body.code);
    if (!code) return reply(400, { error: 'That is not a PYC number.' });

    const [{ data: rows, error: findErr }, { data: had }] = await reads;
    if (findErr) throw findErr;
    const r = rows && rows[0];
    const deny = (reason, extra) => reply(200, Object.assign({ success: true, allowed: false, code, reason }, extra || {}));

    if (!r) return deny('No registrant has ' + code + '.');
    const person = {
      name: [r.first_name, r.last_name].filter(Boolean).join(' '),
      nickname: r.nickname || '',
      mealPlan: r.meal_plan || ''
    };
    if (BLOCKED_STATUSES.includes(String(r.payment_status || '').toLowerCase())) {
      return deny('Registration is ' + r.payment_status + '.', { person });
    }
    if (!r.checked_in) return deny('Not checked in yet. Send them to the check-in desk.', { person });
    if (!MEAL_PLANS_WITH_FOOD.includes(String(r.meal_plan || '').toLowerCase())) {
      return deny('No meal plan on this registration.', { person });
    }

    const before = had && had[0];
    if (before && before.registration_id === r.id) return deny('Already had this meal.', { person, redeemedAt: before.redeemed_at, secondsAgo: (Date.now() - new Date(before.redeemed_at)) / 1000 });

    const { error: insErr } = await supabase.from('meal_redemptions').insert({
      registration_id: r.id,
      confirmation_number: code,
      meal_slot: slot.id,
      meal_plan: r.meal_plan,
      redeemed_by: session.username || null
    });
    if (insErr) {
      if (insErr.code === '23505') {
        const { data: prev } = await supabase.from('meal_redemptions')
          .select('redeemed_at').eq('registration_id', r.id).eq('meal_slot', slot.id).limit(1);
        return deny('Already had this meal.', { person, redeemedAt: prev && prev[0] ? prev[0].redeemed_at : null });
      }
      throw insErr;
    }
    return reply(200, { success: true, allowed: true, code, person, mealSlot: slot.id });
  } catch (err) {
    console.error('meal-redeem error:', err && err.message);
    return reply(500, { error: 'Something went wrong. Try again.' });
  }
};
