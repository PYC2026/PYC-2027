const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { clientIp } = require('./abuse-guard');

/**
 * Staff logins and what each one may open.
 *
 * Roles: admin          (ADMIN_USERNAME)   everything
 *        checkin        (CHECKIN_USERNAME) check-in desk and meals
 *        accommodation  (ACCOMM_USERNAME)  lodging pages
 *        tester         (admin login on the staff test page) the sign-up form only
 *
 * The browser gets a random token. The database keeps "<role>.<hash of the token>" in
 * admin_sessions.session_token, so the role can't be changed from the browser and a
 * copy of the table can't be used to log in. No extra column is needed.
 */
const ROLES = ['admin', 'checkin', 'accommodation', 'tester'];
const DEFAULT_HEADERS = {
  'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Cache-Control': 'no-store'
};

const db = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

/** Seals a token with the site's own settings: a made-up one is refused without asking the database, and
 *  changing a password ends the logins made with it. */
const E = process.env;
const seal = (role, random) => crypto.createHmac('sha256', [E.SUPABASE_SERVICE_KEY, role === 'checkin' ? E.CHECKIN_PASSWORD : E.ADMIN_PASSWORD, role === 'accommodation' ? E.ACCOMM_PASSWORD : ''].join('\n'))
  .update(role + '.' + random).digest('hex');

/** "admin.4f3c..." -> { role, key } where key is what the database holds; null when malformed. */
function readToken(token) {
  const m = /^([a-z]+)\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(typeof token === 'string' ? token : '');
  if (!m || !ROLES.includes(m[1])) return null;
  if (!crypto.timingSafeEqual(Buffer.from(m[3], 'hex'), Buffer.from(seal(m[1], m[2]), 'hex'))) return null;
  return { role: m[1], key: m[1] + '.' + crypto.createHash('sha256').update(token).digest('hex') };
}

/** Saves a new session and returns { sessionToken, expiresAt }. Throws when it can't be saved. */
async function createSession(event, { username, role, hours }) {
  if (!ROLES.includes(role)) throw new Error('Unknown role');
  const random = crypto.randomBytes(32).toString('hex');
  const sessionToken = role + '.' + random + '.' + seal(role, random);
  const expiresAt = Date.now() + (hours || 24) * 60 * 60 * 1000;
  const supabase = db();
  const [{ error }] = await Promise.all([
    supabase.from('admin_sessions').insert({
      session_token: readToken(sessionToken).key,
      username,
      ip_address: clientIp(event),
      expires_at: new Date(expiresAt).toISOString(),
      created_at: new Date().toISOString()
    }),
    supabase.from('admin_sessions').delete().lt('expires_at', new Date().toISOString()) // tidy old ones
  ]);
  if (error) throw new Error('Session could not be saved: ' + error.message);
  return { sessionToken, expiresAt };
}

// A login that just passed is remembered for a minute in this copy of the server, so a desk that checks in one
// person after another doesn't wait for the same login check each time. Log out clears it here at once;
// another copy of the server can take up to that minute.
const KEEP_MS = 60 * 1000;
const passed = new Map(); // key -> { until, session }

/** Returns { valid: true, role, username, expiresAt } or { valid: false }; retry: true when the database didn't answer. */
async function validateAdminSession(sessionToken) {
  const t = readToken(sessionToken);
  if (!t) return { valid: false };
  const known = passed.get(t.key);
  if (known && known.until > Date.now()) return known.session;
  try {
    const supabase = db();
    const { data: session, error } = await supabase
      .from('admin_sessions').select('username, expires_at').eq('session_token', t.key).maybeSingle();
    if (error) { console.error('Session check failed:', error.message); return { valid: false, retry: true }; }
    if (!session) return { valid: false };
    if (!(new Date(session.expires_at) > new Date())) {
      await supabase.from('admin_sessions').delete().eq('session_token', t.key);
      return { valid: false };
    }
    const ok = { valid: true, role: t.role, username: session.username, expiresAt: session.expires_at };
    if (passed.size > 500) passed.clear();
    passed.set(t.key, { until: Math.min(Date.now() + KEEP_MS, new Date(session.expires_at).getTime()), session: ok });
    return ok;
  } catch (err) {
    console.error('Session check failed:', err.message);
    return { valid: false, retry: true };
  }
}

async function endSession(sessionToken) {
  const t = readToken(sessionToken);
  if (t) passed.delete(t.key);
  if (t) await db().from('admin_sessions').delete().eq('session_token', t.key);
}

/** The token from the Authorization header, or from the JSON body. Never from the address. */
function extractSessionToken(event) {
  const h = event.headers || {};
  const auth = h['authorization'] || h['Authorization'] || '';
  if (auth.startsWith('Bearer ')) return auth.substring(7);
  try {
    const body = JSON.parse(event.body || '{}');
    if (body && typeof body.sessionToken === 'string') return body.sessionToken;
  } catch (e) { /* not JSON */ }
  return null;
}

function unauthorizedResponse(headers) {
  return { statusCode: 401, headers: headers || DEFAULT_HEADERS, body: JSON.stringify({ error: 'Unauthorized. Please log in again.' }) };
}

/**
 * One-line guard for staff functions. `roles` lists who may use the function; admin only when left out.
 *   const denied = await requireAdmin(event, ['admin', 'checkin']); if (denied) return denied;
 */
async function requireAdmin(event, roles) {
  const session = await validateAdminSession(extractSessionToken(event));
  // The database didn't answer: the login may be fine, so the pages must not sign anyone out (only a 401 does).
  if (session.retry) return { statusCode: 503, headers: DEFAULT_HEADERS, body: JSON.stringify({ error: 'Could not check your login just now. Please try again.' }) };
  if (!session.valid) return unauthorizedResponse();
  if (!(roles || ['admin']).includes(session.role)) {
    return { statusCode: 403, headers: DEFAULT_HEADERS, body: JSON.stringify({ error: 'This login can\'t open that. Please use an admin login.' }) };
  }
  event.staffRole = session.role;
  return null;
}

/** The role a token claims. Only a hint for starting reads early: it counts once the login check passes. */
const tokenRole = event => { const t = readToken(extractSessionToken(event)); return t ? t.role : null; };

/** No login at all: answer 401 before looking at anything else. */
const noLogin = event => (event.httpMethod !== 'OPTIONS' && !readToken(extractSessionToken(event)) ? unauthorizedResponse() : null);

/**
 * The login check and the first reads, side by side. Nothing that was read is handed over unless the
 * login passes. READS ONLY: never start a write here. A missing or malformed token starts nothing.
 *   const { denied, data } = await guardedReads(event, ['admin'], () => Promise.all([...])); if (denied) return denied;
 */
async function guardedReads(event, roles, start) {
  const t = readToken(extractSessionToken(event));
  if (!t) return { denied: unauthorizedResponse() };
  if (!roles.includes(t.role)) return { denied: await requireAdmin(event, roles) };
  event.staffRole = t.role; // the role is part of the token, so it only counts once the login passes
  const reads = Promise.resolve().then(start);
  reads.catch(() => {}); // a failed read is reported below, after the login check
  const denied = await requireAdmin(event, roles);
  return denied ? { denied } : { data: await reads };
}

/**
 * For a staff function that only READS: all of it runs next to the login check, and its answer is
 * withheld unless the login passes. That saves every page and search one trip to the database.
 *   exports.handler = readsOnly(['admin', 'checkin'], exports.handler);
 */
function readsOnly(roles, work) {
  return async (event, context) => {
    if (event.httpMethod === 'OPTIONS') return work(event, context);
    const { denied, data } = await guardedReads(event, roles, () => work(event, context));
    return denied || (data && { ...data, headers: { 'Cache-Control': 'no-store', ...data.headers } }); // a shared phone's browser keeps no copy
  };
}

// What the smaller logins see of a registration. Admin sees everything.
const FIELDS_FOR = {
  checkin: ['id', 'created_at', 'first_name', 'last_name', 'nickname', 'email', 'phone', 'age', 'gender', 'location_type', 'region', 'city', 'country',
    'tshirt_size', 'meal_plan', 'volunteer', 'pyc_count', 'total_amount', 'payment_status', 'payment_method', 'minor_waiver_accept', 'registration_type', 'group_id', 'is_primary', 'confirmation_number',
    'checked_in', 'checked_in_at'],
  accommodation: ['id', 'first_name', 'last_name', 'gender', 'payment_status', 'registration_type', 'group_id', 'is_primary', 'confirmation_number']
};
function forRole(event, rows) {
  const keep = FIELDS_FOR[event.staffRole];
  if (!keep) return rows;
  return (rows || []).map(r => { const o = {}; keep.forEach(k => { if (k in r) o[k] = r[k]; }); return o; });
}

module.exports = { createSession, validateAdminSession, endSession, extractSessionToken, unauthorizedResponse, requireAdmin, guardedReads, readsOnly, tokenRole, noLogin, forRole };

// Netlify gives every file here an address. This one only helps the others, so it answers "not found".
module.exports.handler = async () => ({ statusCode: 404, body: 'Not found' });
