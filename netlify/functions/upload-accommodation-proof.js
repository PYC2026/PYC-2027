const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { lookupConfirmationNumber, sendPendingEmail, sendPendingEmailBatch } = require('./accommodation-email-helper');

const { isRateLimited } = require('./abuse-guard');
const { withLodgingOpen, findOwn, fullName } = require('./lodging-guard');
const { readImage } = require('./image-check');

const ACCOUNTS = ['A', 'B', 'bank_bpi', 'bank_gotyme'];
// Same closing date as submit-tent.js. Set the 2027 date before opening lodging.
const ACCOMMODATION_CLOSE_AT = Date.UTC(2026, 4, 22, 15, 59, 59);

const HOLDS_A_SPOT = ['Pending', 'Pending Review', 'Resubmitted', 'Paid'];
const FULLY_BOOKED = "We're sorry, that lodging became fully booked while you were completing payment. Please contact us through our social media (Facebook: @Philippine Youth for Christ) to arrange a refund.";

/** A new booking. Nothing is saved until the screenshot is stored, and then everything in one insert. */
async function saveCart(supabase, { registrantEmail, ownPyc, cartItems, paymentMethod, paymentAccount, transactionReference, img, headers }) {
  const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
  // 1. Who is asking (email + PYC number must match), and what is free
  const [me, { data: types, error: e0 }] = await Promise.all([
    findOwn(supabase, registrantEmail, ownPyc),
    supabase.from('accommodation_availability').select('id, spots_remaining, total_spots, price_per_spot')
  ]);
  if (!me) return reply(403, { error: 'Email and PYC number do not match.' });
  if (e0) throw new Error(e0.message);
  if (me.payment_status !== 'Paid' && me.payment_status !== 'Pending Review') return reply(403, { error: 'Please complete your conference registration payment first.' });
  const items = cartItems.slice(0, 10).map(i => ({ type: String((i && i.accommodationType) || ''), spots: parseInt(i && i.spots, 10) }));
  if (items.some(i => !i.type || !(i.spots >= 1 && i.spots <= 30))) return reply(400, { error: 'Please choose your lodging again.' });
  const typeOf = id => types.find(t => t.id === id);
  for (const item of items) {
    if (!typeOf(item.type)) return reply(400, { error: 'That lodging was not found. Please choose again.' });
    if (typeOf(item.type).spots_remaining < item.spots) return reply(409, { error: FULLY_BOOKED, fullyBooked: true });
  }

  // 2. One person, one spot; the screenshot goes up at the same time
  const bucket = supabase.storage.from('payment-proofs');
  // Named after email + reference, as the sign-up does: two copies of one booking arriving together can't both store it.
  const key = crypto.createHash('sha256').update(me.email + '|' + transactionReference.substring(0, 100)).digest('hex').slice(0, 40);
  let path = `accommodation-proofs/v2-${key}`;
  let [{ data: people, error: e1 }, { data: held, error: e2 }, { error: uploadError }] = await Promise.all([
    supabase.from('registrations').select('id').eq('email', me.email),
    supabase.from('accommodation_reservations').select('accommodation_type, spots_requested, transaction_reference')
      .eq('registrant_email', me.email).in('payment_status', ['Pending Review', 'Resubmitted', 'Paid']),
    bucket.upload(path, img.buffer, { contentType: img.mime, upsert: false })
  ]);
  if (uploadError && /exist|duplicate/i.test(uploadError.message || '')) {
    // The other copy is being saved right now (wait for it), or an earlier try stored only the picture (use a new name).
    for (let i = 0; i < 6 && !e2 && !held.some(r => r.transaction_reference === transactionReference.substring(0, 100)); i++) {
      await new Promise(r => setTimeout(r, 500));
      ({ data: held, error: e2 } = await supabase.from('accommodation_reservations').select('accommodation_type, spots_requested, transaction_reference')
        .eq('registrant_email', me.email).in('payment_status', ['Pending Review', 'Resubmitted', 'Paid']));
    }
    if (!e2 && !held.some(r => r.transaction_reference === transactionReference.substring(0, 100))) {
      path = `accommodation-proofs/v2-${crypto.randomUUID()}.${img.ext}`;
      ({ error: uploadError } = await bucket.upload(path, img.buffer, { contentType: img.mime, upsert: false }));
    }
  }
  const dropPicture = () => (uploadError ? null : bucket.remove([path]).catch(() => {}));
  if (e1 || e2) { await dropPicture(); throw new Error((e1 || e2).message); }
  const reference = transactionReference.substring(0, 100);
  // The same booking sent again (the first answer got lost): say yes, save nothing twice
  const before = held.filter(r => r.transaction_reference === reference);
  const sig = list => list.map(x => x.join(':')).sort().join();
  if (before.length && sig(before.map(r => [r.accommodation_type, r.spots_requested])) === sig(items.map(i => [i.type, i.spots]))) {
    await dropPicture();
    return reply(200, { success: true, duplicate: true, isResubmission: false, message: 'Payment proof uploaded!' });
  }
  const memberCount = people.length || 1, existingSpots = held.reduce((n, r) => n + (parseInt(r.spots_requested, 10) || 0), 0), newSpots = items.reduce((n, i) => n + i.spots, 0);
  if (existingSpots + newSpots > memberCount) {
    await dropPicture();
    return reply(409, { error: 'You have ' + memberCount + ' registered person(s) under this email and ' + existingSpots + ' spot(s) already reserved, so ' + newSpots + ' more is too many. Please reduce your cart.' });
  }
  if (uploadError) { console.error('Upload error:', uploadError.message); return reply(500, { error: 'Failed to upload image' }); }

  // 3. All rows with their screenshot, in one statement
  const at = new Date().toISOString();
  const { data: saved, error: e3 } = await supabase.from('accommodation_reservations').insert(items.map(item => ({
    registration_id: me.id, registrant_name: fullName(me), registrant_email: me.email,
    accommodation_type: item.type, spots_requested: item.spots,
    price_per_spot: typeOf(item.type).price_per_spot, total_amount: item.spots * typeOf(item.type).price_per_spot,
    payment_status: 'Pending Review',
    payment_account: ACCOUNTS.includes(paymentAccount) ? paymentAccount : 'A',
    payment_method: paymentMethod === 'Bank Transfer' ? 'Bank Transfer' : 'GCash',
    payment_proof_url: bucket.getPublicUrl(path).data.publicUrl, payment_proof_uploaded_at: at,
    transaction_reference: reference, updated_at: at
  }))).select('*');
  if (e3) { await dropPicture(); throw new Error(e3.message); }

  // 4. Nearly full: others may have booked in the same moment. First come, first kept.
  const tight = [...new Set(items.map(i => i.type))].filter(id => typeOf(id).spots_remaining - newSpots < 40);
  if (tight.length) {
    const { data: queue, error: e4 } = await supabase.from('accommodation_reservations').select('id, accommodation_type, spots_requested')
      .in('accommodation_type', tight).in('payment_status', HOLDS_A_SPOT).order('created_at').order('id');
    const mine = new Set(saved.map(r => r.id)), sum = {};
    const over = !e4 && queue.some(r => { sum[r.accommodation_type] = (sum[r.accommodation_type] || 0) + r.spots_requested; return mine.has(r.id) && sum[r.accommodation_type] > (typeOf(r.accommodation_type).total_spots ?? Infinity); });
    if (over) {
      await Promise.all([supabase.from('accommodation_reservations').delete().in('id', [...mine]), dropPicture()]);
      return reply(409, { error: FULLY_BOOKED, fullyBooked: true });
    }
  }
  try { await sendPendingEmailBatch(saved, me.confirmation_number); } catch (emailErr) { console.error('Email send error (non-fatal):', emailErr.message); }
  return reply(200, { success: true, isResubmission: false, message: 'Payment proof uploaded!' });
}

exports.handler = withLodgingOpen(async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };

  try {
    // Rate limit
    if (isRateLimited(event, 'lodging-proof', 5, 10 * 60 * 1000)) {
      return { statusCode: 429, headers, body: JSON.stringify({ error: 'Too many uploads. Please wait.' }) };
    }

    let parsed;
    try { parsed = JSON.parse(event.body); } catch (e) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid request' }) };
    }

    let { reservationId, imageBase64, paymentMethod, paymentAccount, transactionReference, cartItems, registrantEmail, ownPyc } = parsed;

    // Checked first, so nothing is saved without a real screenshot and a reference number.
    const img = readImage(imageBase64);
    if (img.error) return { statusCode: img.status, headers, body: JSON.stringify({ error: img.error }) };
    const refTrimmed = String(transactionReference || '').replace(/[<>]/g, '').trim();
    if (!refTrimmed) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Transaction reference number is required.' }) };
    }
    // Re-pack the cleaned reference so the rest of the handler uses it
    transactionReference = refTrimmed;

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // Cart-based submission: create reservations from cart items
    if (cartItems && Array.isArray(cartItems) && cartItems.length > 0 && !reservationId) {
      if (Date.now() >= ACCOMMODATION_CLOSE_AT) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'Lodging reservations are closed. Please contact the PYC team if you need help.', accommodationClosed: true }) };
      }
      return await saveCart(supabase, { registrantEmail, ownPyc, cartItems, paymentMethod, paymentAccount, transactionReference, img, headers });
    }

    if (!reservationId) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Reservation ID required' }) };
    }

    // Validate reservation ID format (UUID)
    if (typeof reservationId !== 'string' || reservationId.length > 50) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid reservation ID' }) };
    }

    // Verify reservation exists
    const { data: record, error: fetchError } = await supabase
      .from('accommodation_reservations')
      .select('*')
      .eq('id', reservationId)
      .single();

    if (fetchError || !record) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Reservation not found' }) };
    }
    // A new screenshot for an earlier reservation: only its owner, and only while it is still open.
    const same = v => String(v || '').trim().toLowerCase();
    if (!same(registrantEmail) || same(registrantEmail) !== same(record.registrant_email)) {
      return { statusCode: 403, headers, body: JSON.stringify({ error: 'Email does not match the reservation.' }) };
    }
    if (!['Pending', 'Rejected', 'Resubmitted'].includes(record.payment_status)) {
      return { statusCode: 409, headers, body: JSON.stringify({ error: 'This reservation already has a payment screenshot. Please contact the PYC team if you need to change it.' }) };
    }

    const timestamp = Date.now();
    const storagePath = `accommodation-proofs/${reservationId}_${timestamp}.${img.ext}`;

    // Upload to Supabase Storage
    const [{ error: uploadError }, knownNumber] = await Promise.all([
      supabase.storage.from('payment-proofs').upload(storagePath, img.buffer, { contentType: img.mime, upsert: false }),
      lookupConfirmationNumber(record)
    ]);

    if (uploadError) {
      console.error('Upload error:', uploadError.message);
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Failed to upload image' }) };
    }

    const { data: urlData } = supabase.storage
      .from('payment-proofs')
      .getPublicUrl(storagePath);

    // Determine if this is a resubmission
    const isResubmission = record.payment_status === 'Rejected' || record.payment_status === 'Resubmitted';

    // Decrement spots only on first payment upload (not resubmissions - spot already claimed)
    if (!isResubmission) {
      const { data: avail, error: availErr } = await supabase
        .from('accommodation_availability')
        .select('spots_remaining')
        .eq('id', record.accommodation_type)
        .single();

      if (availErr || !avail) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Accommodation type not found' }) };
      }

      if (avail.spots_remaining < record.spots_requested) {
        return { statusCode: 409, headers, body: JSON.stringify({ 
          error: 'We\'re sorry — this accommodation became fully booked while you were completing payment. Please contact us through our social media (Facebook: @Philippine Youth for Christ) to arrange a refund.',
          fullyBooked: true
        }) };
      }

    }

    // Sanitize payment method
    const validMethods = ['GCash', 'Bank Transfer'];
    const cleanMethod = validMethods.includes(paymentMethod) ? paymentMethod : 'GCash';
    const validAccounts = ACCOUNTS;
    const cleanAccount = validAccounts.includes(paymentAccount) ? paymentAccount : record.payment_account;

    // Update reservation(s) with proof
    const updatePayload = {
        payment_proof_url: urlData.publicUrl,
        payment_proof_uploaded_at: new Date().toISOString(),
        payment_status: isResubmission ? 'Resubmitted' : 'Pending Review',
        payment_method: cleanMethod,
        transaction_reference: (transactionReference || '').substring(0, 100) || null,
        payment_account: cleanAccount,
        updated_at: new Date().toISOString()
    };

    // A booking with two kinds of lodging is two rows with one screenshot: the new one counts for both.
    const update = supabase.from('accommodation_reservations').update(updatePayload);
    const { data: changed, error: updateError } = await (isResubmission && record.payment_proof_url
      ? update.eq('payment_proof_url', record.payment_proof_url).eq('registrant_email', record.registrant_email)
      : update.eq('id', reservationId)).in('payment_status', ['Pending', 'Rejected', 'Resubmitted']).select('*');
    if (updateError) throw new Error(updateError.message);
    if (!changed || !changed.length) return { statusCode: 409, headers, body: JSON.stringify({ error: 'This reservation was just changed by the PYC team. Please check your email.' }) };

    try { await (changed.length > 1 ? sendPendingEmailBatch(changed, knownNumber) : sendPendingEmail({ ...record, ...updatePayload }, knownNumber)); } catch (emailErr) { console.error('Email send error (non-fatal):', emailErr.message); }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ success: true, isResubmission, message: isResubmission ? 'Payment proof resubmitted!' : 'Payment proof uploaded!' })
    };
  } catch (error) {
    console.error('Upload accommodation proof error:', error.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error' }) };
  }
});
