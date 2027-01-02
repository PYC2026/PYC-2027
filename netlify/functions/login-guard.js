const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { clientIp } = require('./abuse-guard');
const { createSession } = require('./admin-auth-helper');

/**
 * Shared by every staff login page: checks the name and password against the site's
 * settings, limits wrong tries, and starts the session.
 *
 * Wrong tries are counted per address and login name: 15, then a 15 minute wait. When the table from
 * sql/04-login-attempts.sql exists the count is kept there, so it holds across every copy
 * of the server. Without that table it falls back to memory, which resets when the
 * server restarts and isn't shared between copies.
 */
const MAX_TRIES = 15;
const WAIT_MS = 15 * 60 * 1000;
const memory = new Map();
// One home line has a huge number of IPv6 addresses, so those count as one.
const line = ip => (ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip);

const sameText = (a, b) => {
  const h = v => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const matches = (user, pass, userName, passName) => {
  const u = process.env[userName], p = process.env[passName];
  if (!u || !p) return false; // a login that isn't set up never matches
  const okUser = sameText(user, u), okPass = sameText(pass, p);
  return okUser && okPass;
};
const LOGINS = {
  admin: ['ADMIN_USERNAME', 'ADMIN_PASSWORD'],
  checkin: ['CHECKIN_USERNAME', 'CHECKIN_PASSWORD'],
  accommodation: ['ACCOMM_USERNAME', 'ACCOMM_PASSWORD']
};

let noTableUntil = 0; // without that table, don't ask for it at every login; look again after 10 minutes
const hasTable = () => Date.now() > noTableUntil;
const table = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY).from('login_attempts');

async function triesSoFar(ip) {
  const since = Date.now() - WAIT_MS;
  const recent = (memory.get(ip) || []).filter(t => t > since);
  memory.set(ip, recent);
  let saved = 0;
  if (hasTable()) try {
    const { data, error } = await table().select('id').eq('ip_address', ip).gte('created_at', new Date(since).toISOString()).limit(MAX_TRIES + 1);
    if (!error && data) saved = data.length;
    else if (error && ['42P01', 'PGRST205'].includes(error.code)) noTableUntil = Date.now() + 10 * 60 * 1000;
  } catch (e) { /* no table yet: memory only */ }
  return Math.max(recent.length, saved);
}
async function noteWrongTry(ip) {
  memory.set(ip, (memory.get(ip) || []).concat(Date.now())); // before anything is awaited, so a burst can't all slip in
  if (memory.size > 5000) memory.clear();
  if (hasTable()) try { await table().insert({ ip_address: ip }); } catch (e) { /* no table yet */ }
}
async function clearTries(ip) {
  memory.delete(ip);
  if (hasTable()) try { await table().delete().eq('ip_address', ip); } catch (e) { /* no table yet */ }
}

/**
 * allowed: { admin: 'admin', checkin: 'checkin' } = which login names work here and the role each one gets.
 * Returns { status, body } ready to send.
 */
async function login(event, allowed, hours) {
  let b;
  try { b = JSON.parse(event.body || '{}') || {}; } catch (e) { return { status: 400, body: { error: 'Invalid request' } }; }
  const { username, password } = b;
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || username.length > 200 || password.length > 200) {
    return { status: 400, body: { error: 'Username and password required' } };
  }
  // Counted per address AND name, so one guest on the venue wifi can't shut out the staff.
  const ip = line(clientIp(event)) + '|' + crypto.createHash('sha256').update(username.trim().toLowerCase()).digest('hex').slice(0, 16);
  await noteWrongTry(ip); // counted first and cleared on success, so tries sent at the same moment all count
  if (await triesSoFar(ip) > MAX_TRIES) {
    return { status: 429, body: { success: false, error: 'Too many login attempts', message: 'Too many tries. Please wait 15 minutes and try again.' } };
  }
  const which = Object.keys(allowed).find(k => matches(username, password, LOGINS[k][0], LOGINS[k][1]));
  if (!which) {
    // Right login, other page (ac.html asks here first, then admin-login): not a wrong try.
    if (Object.keys(LOGINS).some(k => matches(username, password, LOGINS[k][0], LOGINS[k][1]))) await clearTries(ip);
    return { status: 401, body: { success: false, message: 'Invalid username or password' } };
  }
  try {
    const role = allowed[which];
    const [s] = await Promise.all([createSession(event, { username, role, hours }), clearTries(ip)]);
    return { status: 200, body: { success: true, sessionToken: s.sessionToken, expiresAt: s.expiresAt, username, role } };
  } catch (e) {
    console.error('Login could not be saved:', e.message);
    return { status: 500, body: { error: 'Login is not available right now. Please try again.' } };
  }
}

/** Builds a POST-only login function. */
function loginHandler(allowed, hours) {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store'
  };
  return async (event) => {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
    if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
    const r = await login(event, allowed, hours);
    return { statusCode: r.status, headers, body: JSON.stringify(r.body) };
  };
}

module.exports = { login, loginHandler };

// Netlify gives every file here an address. This one only helps the others, so it answers "not found".
module.exports.handler = async () => ({ statusCode: 404, body: 'Not found' });
