const { isRateLimited } = require('./abuse-guard');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const REGISTRATION = require('../../public/registration-switch');
const { sendConfirmationEmail } = require('./email-helper');

// ============================================================================
// PYC 2027 register-v2 — merged single-commit backend.
//
// Replaces the two-step live flow (submit-registration.js creates a "Pending"
// row, upload-payment-proof.js later adds the image) with ONE request sent at
// proof-upload time:  { shared info, registrants[], payment, image }.
//
// Nothing exists in the DB before this call, so people who abandon the form
// never create dead/duplicate rows. Used ONLY by public/register-v2.html; the
// live functions stay untouched until v2 is proven.
//
// Order of work:
//   1. Validate everything (prices are recomputed here — client total is ignored)
//   2. Duplicate-submit check (same email + reference already saved -> return it)
//   3. Upload the (browser-compressed) image to the payment-proofs bucket
//   4. Insert ALL rows in a single multi-row insert (all-or-nothing)
//   5. Assign PYC numbers (cap-proof allocator, same as approve-payment.js)
//   6. Confirmation email + Telegram (non-fatal)
// ============================================================================

// Prices, dates and accounts live in registration-settings.js.
const { EARLY_BIRD_DEADLINE, PRICE_TIERS, REGISTRATION_CLOSE_AT, GCASH_ACCOUNTS: GCASH, BANK_ACCOUNTS: BANK } = require('./registration-settings');
const { TEST_MARK, FIRST_TEST_NUMBER, REAL_NUMBERS_BELOW, isTester } = require('./test-mode');
const { extractSessionToken } = require('./admin-auth-helper');
const { readImage } = require('./image-check');
// Someone who saw early-bird prices just before the deadline may submit proof a
// little after it; honour the early price for this long after the deadline.
const EARLY_BIRD_GRACE_MS = 24 * 60 * 60 * 1000;

const AGES = ['0-8', '9-13', '14-17', '18-25', '26-35', '36+'];
const MINOR_AGES = ['0-8', '9-13', '14-17'];
const GENDERS = ['Male', 'Female'];
const SHIRTS = ['xs', 's', 'm', 'l', 'xl', '2xl', '3xl', '4xl', '5xl'];
const MEALS = ['vegan', 'vegetarian', 'none'];
const PYC_COUNTS = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th+'];
const PH_REGIONS = ['Luzon', 'Visayas', 'Mindanao'];
const GCASH_ACCOUNTS = Object.keys(GCASH);
const BANK_ACCOUNTS = Object.keys(BANK);
const MAX_REGISTRANTS = 20;

const headers = {
  'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json'
};

function reply(statusCode, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

// < and > are dropped so nobody can plant code in a name that the admin pages and emails show.
function str(v, max) {
  return typeof v === 'string' ? v.replace(/[<>]/g, '').trim().slice(0, max || 200) : '';
}

// ---- PYC number allocation (copied from approve-payment.js: functions bundle
// independently, so no shared module). Reads the max directly from Postgres
// (not subject to the 1000-row cap) and retries on collision. assignPycToRegistration is
// only the fallback now: the numbers normally go in with the rows (see the insert).
async function allocateNextPycNumber(supabase, testing) {
  const query = supabase.from('registrations').select('confirmation_number').not('confirmation_number', 'is', null);
  const { data: topRows, error } = await (testing ? query.gte('confirmation_number', REAL_NUMBERS_BELOW) : query.lt('confirmation_number', REAL_NUMBERS_BELOW))
    .order('confirmation_number', { ascending: false })
    .limit(5);
  if (error) throw new Error('Failed to read existing PYC numbers: ' + error.message);
  let maxNum = testing ? FIRST_TEST_NUMBER - 1 : 0;
  (topRows || []).forEach(r => {
    const p = parseInt(String(r.confirmation_number || '').replace('PYC-', ''), 10);
    if (!isNaN(p) && p > maxNum) maxNum = p;
  });
  return maxNum + 1;
}

async function assignPycToRegistration(supabase, registrationId, testing) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const base = await allocateNextPycNumber(supabase, testing);
    const candidate = 'PYC-' + String(base + Math.floor(Math.random() * 10 * attempt)).padStart(4, '0');
    const { data: updated, error: updErr } = await supabase
      .from('registrations')
      .update({ confirmation_number: candidate })
      .eq('id', registrationId)
      .is('confirmation_number', null)
      .select('confirmation_number')
      .maybeSingle();
    if (updErr) continue; // likely a unique collision — try the next number
    if (updated && updated.confirmation_number) return updated.confirmation_number;
    const { data: existing } = await supabase
      .from('registrations')
      .select('confirmation_number')
      .eq('id', registrationId)
      .single();
    if (existing && existing.confirmation_number) return existing.confirmation_number;
  }
  throw new Error('Could not allocate a PYC number after multiple attempts');
}

// ---- Validation. Returns { errors: [...], clean: {...} }.
function validate(body) {
  const errors = [];
  const shared = body.shared || {};
  const payment = body.payment || {};
  const list = Array.isArray(body.registrants) ? body.registrants : [];

  const s = {
    email: str(shared.email, 254).toLowerCase(),
    phone: str(shared.phone, 40),
    locationType: str(shared.locationType, 20),
    phRegion: str(shared.phRegion, 20),
    phCity: str(shared.phCity, 100),
    intCountry: str(shared.intCountry, 100),
    intCity: str(shared.intCity, 100),
    referralSource: str(shared.referralSource, 50),
    volunteer: shared.volunteer === 'yes' ? 'Yes' : 'No',
    acceptTerms: shared.acceptTerms === true,
    minorWaiverAccept: shared.minorWaiverAccept === 'Yes' ? 'Yes' : null
  };

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) errors.push('A valid email is required.');
  if (!s.phone) errors.push('Phone number is required.');
  if (s.locationType === 'philippines') {
    if (!PH_REGIONS.includes(s.phRegion)) errors.push('Region is required.');
    if (!s.phCity) errors.push('City is required.');
  } else if (s.locationType === 'international') {
    if (!s.intCountry) errors.push('Country is required.');
    if (!s.intCity) errors.push('City is required.');
  } else {
    errors.push('Location is required.');
  }
  if (!s.referralSource) errors.push('Please tell us how you heard about PYC.');
  if (!s.acceptTerms) errors.push('The terms must be accepted.');

  if (list.length < 1) errors.push('At least one registrant is required.');
  if (list.length > MAX_REGISTRANTS) errors.push('A group can have at most ' + MAX_REGISTRANTS + ' registrants.');

  const people = list.slice(0, MAX_REGISTRANTS).map((r, i) => {
    r = r || {};
    const p = {
      firstName: str(r.firstName, 100),
      lastName: str(r.lastName, 100),
      age: str(r.age, 10),
      gender: str(r.gender, 10),
      shirtSize: str(r.shirtSize, 10).toLowerCase(),
      mealPlan: str(r.mealPlan, 20),
      pycCount: str(r.pycCount, 10)
    };
    const who = i === 0 ? 'Registrant 1' : 'Registrant ' + (i + 1);
    if (!p.firstName || !p.lastName) errors.push(who + ': name is required.');
    if (!AGES.includes(p.age)) errors.push(who + ': age is required.');
    if (!GENDERS.includes(p.gender)) errors.push(who + ': gender is required.');
    if (!SHIRTS.includes(p.shirtSize)) errors.push(who + ': t-shirt size is required.');
    if (!MEALS.includes(p.mealPlan)) errors.push(who + ': meal plan is required.');
    if (!PYC_COUNTS.includes(p.pycCount)) errors.push(who + ': PYC count is required.');
    return p;
  });

  if (people.some(p => MINOR_AGES.includes(p.age)) && s.minorWaiverAccept !== 'Yes') {
    errors.push('Parental consent is required for registrants under 18.');
  }

  const pay = {
    method: payment.method === 'Bank Transfer' ? 'Bank Transfer' : (payment.method === 'GCash' ? 'GCash' : ''),
    account: str(payment.account, 20),
    reference: str(payment.reference, 100),
    pricingType: payment.pricingType === 'early_bird' ? 'early_bird' : 'regular'
  };
  if (!pay.method) errors.push('Payment method is required.');
  if (pay.method === 'GCash' && !GCASH_ACCOUNTS.includes(pay.account)) errors.push('Invalid GCash account.');
  if (pay.method === 'Bank Transfer' && !BANK_ACCOUNTS.includes(pay.account)) errors.push('Invalid bank account.');
  if (!pay.reference) errors.push('Payment reference number is required.');

  return { errors, shared: s, people, pay };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });

  // Slow down bursts from one address (a real person or church coordinator
  // submits a handful at most; retries after a timeout are covered too).
  if (isRateLimited(event, 'submit-reg', 8, 10 * 60 * 1000)) {
    return reply(429, { error: 'Too many submissions from this connection. Please wait a few minutes and try again.' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { return reply(400, { error: 'Invalid request.' }); }

  // Spam trap: real people never see or fill the "website" field.
  if (typeof body.website === 'string' && body.website.trim()) return reply(200, { success: true, registrants: [] });

  // A staff tester (staff-test page, admin login) may use the form while it is held.
  // Every row they save is marked as a test. Nothing else opens the hold.
  const testing = await isTester(event);
  // A tester whose login ran out must not save a test as a real sign-up.
  if (!testing && extractSessionToken(event)) return reply(403, { error: 'Your sign-in ran out. Please sign in again.' });
  if (!REGISTRATION.open && !testing) {
    return reply(403, { error: 'Registration opens soon. Prices are still to be announced.', registrationNotOpen: true });
  }

  const now = Date.now();
  if (REGISTRATION_CLOSE_AT && now >= REGISTRATION_CLOSE_AT && !testing) {
    return reply(403, { error: 'Registration is closed. Please contact the PYC team.', registrationClosed: true });
  }

  const { errors, shared, people, pay } = validate(body);
  if (errors.length) return reply(400, { error: errors[0], errors });

  // ---- Image
  const img = readImage(body.imageBase64);
  if (img.error) return reply(img.status, { error: img.error });

  // ---- Pricing (server is authoritative)
  const early = now <= EARLY_BIRD_DEADLINE ||
    (pay.pricingType === 'early_bird' && now <= EARLY_BIRD_DEADLINE + EARLY_BIRD_GRACE_MS);
  const pricingType = early ? 'early_bird' : 'regular';
  const prices = PRICE_TIERS[pricingType];

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // ---- Duplicate submit (double tap, or a retry after a timeout that actually saved)
    const nameOf = (a, b) => (a + ' ' + b).toLowerCase();
    const names = people.map(p => nameOf(p.firstName, p.lastName)).sort();
    const findSaved = async () => {
      const { data, error } = await supabase
        .from('registrations')
        .select('id, first_name, last_name, confirmation_number, is_primary, payment_status, other_source')
        .eq('email', shared.email)
        .eq('transaction_reference', pay.reference)
        .order('is_primary', { ascending: false });
      if (error) throw new Error(error.message);
      // Only rows of the people being sent: another family may share the email and type the same reference.
      const same = (data || []).filter(r => names.includes(nameOf(r.first_name, r.last_name)) && (r.other_source === TEST_MARK) === testing);
      return same.length ? same : null;
    };
    const duplicateReply = rows => {
      if (rows.some(r => /^(rejected|cancelled)$/i.test(r.payment_status || ''))) {
        return reply(409, { error: 'We already have this payment, and it could not be verified. Please use the link in the email we sent you to send a new screenshot, or message the PYC team.' });
      }
      const saved = rows.map(r => nameOf(r.first_name, r.last_name));
      const missing = people.filter(p => !saved.includes(nameOf(p.firstName, p.lastName)));
      if (missing.length) {
        return reply(409, { error: 'This reference number was already used with this email, and ' + missing.map(p => p.firstName + ' ' + p.lastName).join(', ') + ' is not on that registration. Please check the reference number, or message the PYC team.' });
      }
      return savedReply(rows);
    };
    const savedReply = rows => reply(200, {
      success: true,
      duplicate: true,
      registrants: rows.map(r => ({ name: r.first_name + ' ' + r.last_name, confirmationNumber: r.confirmation_number || '' }))
    });

    // The next free PYC number, looked up while the picture uploads. Only a starting point:
    // the insert below is what claims the numbers, and it looks again when someone was faster.
    const nextNumber = () => allocateNextPycNumber(supabase, testing).catch(e => { console.error('PYC number read error:', e.message); return null; });
    const firstGuess = nextNumber();

    // ---- Upload image
    // The file name comes from email + reference + names, so two copies of the same submission
    // arriving together can't both create it: the second waits for the first to save.
    const upload = path => supabase.storage
      .from('payment-proofs')
      .upload(path, img.buffer, { contentType: img.mime, upsert: false });
    const key = crypto.createHash('sha256').update(shared.email + '|' + pay.reference + '|' + names.join('|')).digest('hex').slice(0, 40);
    let storagePath = `payment-proofs/${testing ? 'test' : 'v2'}-${key}`;
    // Looked up while the picture uploads: was this same submission already saved?
    const [existing, uploaded] = await Promise.all([findSaved(), upload(storagePath)]);
    if (existing) {
      const answer = duplicateReply(existing);
      if (answer.statusCode === 409 && !uploaded.error) await supabase.storage.from('payment-proofs').remove([storagePath]).catch(() => {}); // nothing was saved with it
      return answer;
    }
    let uploadError = uploaded.error;
    if (uploadError && /exist|duplicate/i.test(uploadError.message || '')) {
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, 500));
        const saved = await findSaved();
        if (saved && saved.every(r => r.confirmation_number)) return duplicateReply(saved);
      }
      const saved = await findSaved();
      if (saved) return duplicateReply(saved);
      // An earlier try stored the picture but never saved the registration: carry on.
      storagePath = `payment-proofs/${testing ? 'test' : 'v2'}-${crypto.randomUUID()}.${img.ext}`;
      ({ error: uploadError } = await upload(storagePath));
    }
    if (uploadError) throw new Error('Failed to upload the screenshot: ' + uploadError.message);
    const { data: urlData } = supabase.storage.from('payment-proofs').getPublicUrl(storagePath);

    // ---- Build all rows, insert in ONE statement (all-or-nothing)
    const isGroup = people.length > 1;
    const groupId = isGroup ? crypto.randomUUID() : null;
    const uploadedAt = new Date(now).toISOString();
    const location = shared.locationType === 'philippines'
      ? { region: shared.phRegion, city: shared.phCity, country: null }
      : { region: null, city: shared.intCity, country: shared.intCountry };

    const rows = people.map((p, i) => ({
      first_name: p.firstName,
      last_name: p.lastName,
      email: shared.email,
      phone: shared.phone,
      gender: p.gender,
      age: p.age,
      pyc_count: p.pycCount,
      location_type: shared.locationType,
      region: location.region,
      city: location.city,
      country: location.country,
      tshirt_size: p.shirtSize,
      meal_plan: p.mealPlan,
      volunteer: i === 0 ? shared.volunteer : 'No',
      volunteer_role: null,
      referral_source: shared.referralSource,
      other_source: testing ? TEST_MARK : null,
      minor_waiver_accept: shared.minorWaiverAccept,
      registration_fee: 0,
      meal_fee: 0,
      total_amount: prices[p.mealPlan],
      pricing_type: pricingType,
      payment_status: 'Pending Review',
      payment_proof_url: urlData.publicUrl,
      payment_proof_uploaded_at: uploadedAt,
      payment_method: pay.method,
      payment_account: pay.account,
      transaction_reference: pay.reference,
      registration_type: isGroup ? 'group' : 'individual',
      group_id: groupId,
      is_primary: i === 0
    }));

    // The PYC numbers go in with the rows, primary first, so a family gets them in a row and in
    // one trip instead of two per person. The database refuses a number that is already taken
    // (unique index idx_confirmation_number); then the whole insert is tried again with fresh
    // numbers. When many people sign up in the same second, the later tries start a little further
    // on, so they don't all ask for the same number again: a rush can leave a few numbers unused,
    // but everyone gets one quickly. After a few tries the rows are saved without numbers, and the one-by-one way
    // below fills them in: a numbering problem never loses a sign-up.
    const save = list => supabase.from('registrations').insert(list).select();
    let inserted = null, insertError = null;
    for (let attempt = 0; attempt < 8 && !inserted; attempt++) {
      let from = attempt === 0 ? await firstGuess : await nextNumber();
      if (from && attempt > 1) from += Math.floor(Math.random() * Math.min(60, 3 * 2 ** attempt));
      const numbered = from && attempt < 7;
      ({ data: inserted, error: insertError } = await save(numbered
        ? rows.map((row, i) => ({ ...row, confirmation_number: 'PYC-' + String(from + i).padStart(4, '0') }))
        : rows));
      if (!insertError) break;
      inserted = null;
      if (!numbered || insertError.code !== '23505') break;
      await new Promise(ok => setTimeout(ok, Math.random() * 60));
    }
    // No answer from the database (not a refusal): the rows may be in. Look before giving up.
    if (insertError && !insertError.code) {
      const { data } = await supabase.from('registrations').select('*').eq('email', shared.email).eq('payment_proof_url', urlData.publicUrl);
      if (data && data.length === rows.length) { inserted = data; insertError = null; }
    }
    if (insertError || !inserted) throw new Error('Failed to save registration: ' + (insertError ? insertError.message : 'nothing saved'));

    // Primary first, others in entered order (stable sort), for numbering and the response.
    const ordered = inserted.slice().sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0));

    // ---- PYC numbers for anyone saved without one (each person gets their own, primary first)
    for (const rec of ordered) {
      if (rec.confirmation_number) continue;
      try {
        rec.confirmation_number = await assignPycToRegistration(supabase, rec.id, testing);
      } catch (e) {
        console.error('PYC assign error for row', rec.id, ':', e.message);
      }
    }

    const primary = ordered[0];
    const groupTotal = ordered.reduce((sum, r) => sum + (r.total_amount || 0), 0);

    // ---- Confirmation email and Telegram, together (both non-fatal)
    const sendEmail = async () => { try {
      if (isGroup) {
        primary._groupMembers = ordered;
        primary._groupTotal = groupTotal;
      }
      await sendConfirmationEmail(primary, pay.method);
    } catch (e) {
      console.error('Email error (non-fatal):', e.message);
    } };

    const sendTelegram = async () => { try {
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const chatId = process.env.TELEGRAM_CHAT_ID;
      if (botToken && chatId) {
        const nums = ordered.map(r => r.confirmation_number).filter(Boolean);
        const name = primary.first_name + ' ' + primary.last_name;
        const msg = isGroup
          ? `💳 ${nums[0] || '?'}–${nums[nums.length - 1] || '?'} Group ${name} (${ordered.length} members) submitted ${pay.method} payment proof [v2]`
          : `💳 ${nums[0] || '?'} ${name} submitted ${pay.method} payment proof [v2]`;
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000), // a Telegram hiccup must not hold up the sign-up
          body: JSON.stringify({ chat_id: chatId, text: (testing ? 'TEST SIGN-UP, please ignore. ' : '') + msg })
        });
      }
    } catch (e) {
      console.error('Telegram error (non-fatal):', e.message);
    } };
    await Promise.all([sendEmail(), sendTelegram()]);

    return reply(200, {
      success: true,
      testing,
      pricingType,
      totalAmount: groupTotal,
      registrants: ordered.map(r => ({ name: r.first_name + ' ' + r.last_name, confirmationNumber: r.confirmation_number || '' }))
    });
  } catch (error) {
    console.error('submit-registration-with-payment error:', error.message);
    return reply(500, { error: 'Something went wrong saving your registration. Please try again in a moment.' });
  }
};
