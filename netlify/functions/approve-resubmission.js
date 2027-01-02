const { REAL_NUMBERS_BELOW, testTag } = require('./test-mode');
const { guardedReads, noLogin } = require('./admin-auth-helper');
const { inBatches } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');
const SibApiV3Sdk = require('sib-api-v3-sdk');
const { sendApprovalReceiptEmail } = require('./email-helper');

// ============================================================================
// PYC NUMBER ALLOCATION — cap-proof + collision-safe
//
// The OLD approach was:
//   select('confirmation_number').not('confirmation_number','is',null)
//   then loop in JS to find the max.
// This is broken for two reasons:
//   1. PostgREST caps results at 1000 rows by default. Once 1000+ numbers were
//      assigned, the query never saw the true maximum, so it kept computing the
//      same "next" number (e.g. always 1183) — the stuck-number symptom.
//   2. Two simultaneous approvals would both read the same max and assign the
//      same number (or one would silently fail).
//
// The new approach asks Postgres directly for the single highest number
// (order desc, limit 1) which is NOT subject to the 1000-row cap, then does a
// small retry loop to absorb any race between concurrent approvals.
// ============================================================================
async function allocatePycNumber(supabase) {
  // Pull the highest existing confirmation_number directly from Postgres.
  // Ordering by the text column works because all numbers are zero-padded to 4
  // digits (PYC-0001 .. PYC-9999), so lexical order == numeric order.
  // We still parse + Math.max defensively in case of any malformed values.
  const { data: topRows, error } = await supabase
    .from('registrations')
    .select('confirmation_number')
    .not('confirmation_number', 'is', null)
    .lt('confirmation_number', REAL_NUMBERS_BELOW) // test sign-ups have their own numbers
    .order('confirmation_number', { ascending: false })
    .limit(5); // pull a few in case the very top has a malformed value

  if (error) {
    console.error('[allocatePycNumber] query error:', error.message);
    throw new Error('Failed to read existing PYC numbers: ' + error.message);
  }

  let maxNum = 0;
  (topRows || []).forEach(r => {
    const p = parseInt(String(r.confirmation_number || '').replace('PYC-', ''), 10);
    if (!isNaN(p) && p > maxNum) maxNum = p;
  });
  return maxNum + 1;
}

// Claims the next available PYC number for a registration row, retrying on
// collision. Returns the assigned string (e.g. 'PYC-1183'). Writes only if the
// row doesn't already have a number. Safe to call repeatedly.
async function assignPycToRegistration(supabase, registrationId) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidateNum = await allocatePycNumber(supabase);
    const candidate = 'PYC-' + String(candidateNum + attempt).padStart(4, '0');
    // Only set it if still empty (avoids clobbering a number assigned by a
    // concurrent request). If another request grabbed this exact number, the
    // unique index (if present) will reject and we retry the next integer.
    const { data: updated, error: updErr } = await supabase
      .from('registrations')
      .update({ confirmation_number: candidate })
      .eq('id', registrationId)
      .is('confirmation_number', null)
      .select('confirmation_number')
      .maybeSingle();

    if (updErr) {
      // Likely a unique-constraint collision — try the next number
      console.warn('[assignPycToRegistration] attempt', attempt, 'collision/err:', updErr.message);
      continue;
    }
    if (updated && updated.confirmation_number) {
      return updated.confirmation_number;
    }
    // updated is null → the row already had a number (set by us earlier or a
    // concurrent request). Re-read and return whatever is there.
    const { data: existing } = await supabase
      .from('registrations')
      .select('confirmation_number')
      .eq('id', registrationId)
      .single();
    if (existing && existing.confirmation_number) return existing.confirmation_number;
  }
  throw new Error('Could not allocate a PYC number after multiple attempts');
}

exports.handler = async (event, context) => {
  // Staff login required; the list says which logins may use this (admin only when there is no list).
  if (noLogin(event)) return noLogin(event); // the login itself is checked with the first read, below
  // Add CORS headers
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  try {
    let parsed;
    try { parsed = JSON.parse(event.body) || {}; } catch (e) { parsed = {}; }
    const { registrationId, approve } = parsed;

    if (!registrationId || approve === undefined) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Missing required fields' })
      };
    }

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );

    // Get registration details
    const { denied, data: found } = await guardedReads(event, ['admin'], () => supabase
      .from('registrations')
      .select('*')
      .eq('id', registrationId)
      .single());
    if (denied) return denied;
    const { data: registration, error: fetchError } = found;

    if (fetchError || !registration) {
      console.error('Fetch error:', fetchError && fetchError.message);
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: 'Registration not found' })
      };
    }

    const handled = status => ({ statusCode: 409, headers, body: JSON.stringify({ error: 'Already handled: this payment is now "' + status + '". Nothing was changed. Refresh the list.' }) });
    // Someone else already decided (or a second card of the same family was tapped): change and mail nothing.
    if (registration.payment_status !== 'Resubmitted') {
      return handled(registration.payment_status);
    }

    // Ensure confirmation_number exists before emailing
    if (!registration.confirmation_number) {
      try {
        registration.confirmation_number = await assignPycToRegistration(supabase, registration.id);
      } catch (e) { console.error('Conf num gen error:', e.message); }
    }

    if (approve) {
      // APPROVE RESUBMISSION
      if (registration.group_id) {
        const { data: changed, error: updateError } = await supabase
          .from('registrations')
          .update({ payment_status: 'Paid' })
          .eq('group_id', registration.group_id).not('payment_status', 'in', '("Cancelled","Volunteer")')
          .neq('payment_status', 'Paid').select('id');
        if (updateError) { console.error('Update error:', updateError && updateError.message); throw new Error('Failed to approve: ' + updateError.message); }
        if (!changed.length) return handled('Paid');
      } else {
        const { data: changed, error: updateError } = await supabase
          .from('registrations')
          .update({ payment_status: 'Paid' })
          .eq('id', registrationId)
          .neq('payment_status', 'Paid').select('id');
        if (updateError) { console.error('Update error:', updateError && updateError.message); throw new Error('Failed to approve: ' + updateError.message); }
        if (!changed.length) return handled('Paid');
      }

      // Send the same approval email as a first approval: receipt, check-in QR code,
      // and the waiver note when anyone in the registration is under 18.
      try {
        let people = [registration];
        if (registration.group_id) {
          const { data: groupMembers } = await supabase
            .from('registrations')
            .select('*')
            .eq('group_id', registration.group_id)
            .neq('id', registrationId);
          people = people.concat(groupMembers || []);
        }
        const minorAges = ['0-8', '9-13', '13-17', '14-17'];
        const hasMinor = people.some(p => minorAges.includes(p.age));
        for (const person of people) {
          if (person.confirmation_number) continue;
          // One after another: each call re-reads the true max from Postgres.
          try { person.confirmation_number = await assignPycToRegistration(supabase, person.id); }
          catch (e) { console.error('Conf num gen error:', person.id, e.message); person.skipEmail = true; }
        }
        await inBatches(people.filter(p => !p.skipEmail), 15, async person => {
          try { await sendApprovalReceiptEmail(person, hasMinor); }
          catch (e) { console.error('Resubmission approval email error:', person.id, e.message); }
        });
      } catch (emailError) {
        console.error('Email error:', emailError && emailError.message);
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: 'Resubmission approved! Confirmation email sent.'
        })
      };

    } else {
      // REJECT RESUBMISSION
      if (registration.group_id) {
        const { data: changed, error: updateError } = await supabase
          .from('registrations')
          .update({ payment_status: 'Rejected', payment_proof_url: null })
          .eq('group_id', registration.group_id).not('payment_status', 'in', '("Cancelled","Volunteer")')
          .neq('payment_status', 'Rejected').select('id');
        if (updateError) { console.error('Update error:', updateError && updateError.message); throw new Error('Failed to reject: ' + updateError.message); }
        if (!changed.length) return handled('Rejected');
      } else {
        const { data: changed, error: updateError } = await supabase
          .from('registrations')
          .update({ payment_status: 'Rejected', payment_proof_url: null })
          .eq('id', registrationId)
          .neq('payment_status', 'Rejected').select('id');
        if (updateError) { console.error('Update error:', updateError && updateError.message); throw new Error('Failed to reject: ' + updateError.message); }
        if (!changed.length) return handled('Rejected');
      }

      // Send rejection email
      try {
        await sendRejectionEmail(registration);
      } catch (emailError) {
        console.error('Email error:', emailError && emailError.message);
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: 'Resubmission rejected. Notification email sent.'
        })
      };
    }

  } catch (error) {
    console.error('Process resubmission error:', error && error.message);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Failed to process resubmission',
        message: error.message
      })
    };
  }
};

async function sendRejectionEmail(registration) {
  const defaultClient = SibApiV3Sdk.ApiClient.instance;
  defaultClient.timeout = 8000; // the default is 60 s: a slow mail service must not hold up the answer
  const apiKey = defaultClient.authentications['api-key'];
  apiKey.apiKey = process.env.BREVO_API_KEY;
  
  const apiInstance = new SibApiV3Sdk.TransactionalEmailsApi();

  const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <style>
    body {
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      background-color: #f5f5f5;
      margin: 0;
      padding: 0;
    }
    .container {
      max-width: 600px;
      margin: 40px auto;
      background: white;
      border-radius: 10px;
      overflow: hidden;
      box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
    }
    .banner-image {
      width: 100%;
      display: block;
    }
    .header {
      background: #4c4555;
      color: #f3a830;
      padding: 20px;
      text-align: center;
    }
    .header p {
      margin: 10px 0 0;
      color: #f5f5f5 !important;
      font-size: 16px;
    }
    .content {
      padding: 40px 30px;
    }
    .warning-badge {
      background: #f39c12;
      color: white;
      padding: 10px 20px;
      border-radius: 20px;
      display: inline-block;
      margin: 20px 0;
      font-weight: 600;
    }
    .info-box {
      background: #fff3cd;
      border-left: 4px solid #f39c12;
      padding: 20px;
      margin: 20px 0;
      border-radius: 4px;
    }
    .action-button {
      display: inline-block;
      background: #f3a830;
      color: #2b2532;
      padding: 15px 30px;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
      margin: 20px 0;
    }
    .footer {
      background: #f8f9fa;
      padding: 20px;
      text-align: center;
      color: #666;
      font-size: 14px;
    }
    .social-links {
      margin: 15px 0;
    }
    .social-links a {
      color: #4c4555;
      text-decoration: underline;
      margin: 0 10px;
    }
  </style>
</head>
<body>
  <div class="container">
    <img src="${process.env.URL || 'https://pyc2027.netlify.app'}/img/theme/banner-email.jpg" alt="PYC 2027: Abide. John 15:4. June 2-6, 2027, Davao, Mindanao" class="banner-image" style="width:100%;display:block;background:#4c4555;color:#f2f0f3;font-size:18px;line-height:1.5;text-align:center;">
    <div class="header">
      <p style="color: #f5f5f5 !important;">June 2-6 • Davao, Mindanao • Venue to be announced</p>
    </div>
    
    <div class="content">
      <h2>⚠️ Payment Proof Not Accepted</h2>
      
      <div class="warning-badge">Action Required</div>
      
      <p>Dear ${registration.first_name} ${registration.last_name},</p>
      
      <p>Unfortunately, we were unable to verify your resubmitted payment proof. This could be due to:</p>
      
      <div class="info-box">
        <ul style="margin: 10px 0; padding-left: 20px;">
          <li>The payment screenshot was unclear or incomplete</li>
          <li>The payment amount did not match the registration fee</li>
          <li>The payment details could not be verified</li>
        </ul>
      </div>

      <p><strong>What you need to do:</strong></p>
      <p>Please submit a new, clear screenshot of your GCash payment showing the complete transaction details.</p>

      <center>
        <a href="${process.env.URL || 'https://philippineyouthforchrist.org'}/resubmit-payment.html" class="action-button">Resubmit Payment Proof</a>
      </center>

      <p style="margin-top: 30px;"><strong>Your confirmation number:</strong> ${registration.confirmation_number || registration.id}</p>
    </div>

    <div class="footer">
      <img src="${process.env.URL || 'https://pyc2027.netlify.app'}/img/theme/logo-plum.png" alt="PYC" width="110" height="60" style="display:inline-block;width:110px;height:60px;border-radius:8px;background:#4c4555;color:#f2f0f3;">
      <p><strong>Philippine Youth for Christ</strong></p>
      <p style="color: #999 !important;">June 2-6 | Davao, Mindanao | Venue to be announced</p>
      <div class="social-links">
        <a href="https://www.facebook.com/share/1D9PJw6wkq/?mibextid=wwXIfr">Facebook</a> |
        <a href="https://www.instagram.com/philippineyouthforchrist?igsh=c2Q0MjAwbWh1cXZ2">Instagram</a>
      </div>
      <p style="font-size: 12px; color: #999 !important; margin-top: 20px;">
        For questions or concerns, contact us through social media
      </p>
    </div>
  </div>
</body>
</html>
  `;

  const sendSmtpEmail = new SibApiV3Sdk.SendSmtpEmail();
  
  sendSmtpEmail.sender = {
    name: 'Philippine Youth for Christ',
    email: process.env.BREVO_FROM_EMAIL || 'noreply@philippineyouthforchrist.org'
  };
  
  sendSmtpEmail.to = [{
    email: registration.email,
    name: `${registration.first_name} ${registration.last_name}`
  }];
  
  sendSmtpEmail.subject = `${testTag(registration)}Payment Resubmission Required - PYC 2027 (${registration.confirmation_number || registration.id})`;
  sendSmtpEmail.htmlContent = emailHtml;

  await apiInstance.sendTransacEmail(sendSmtpEmail);
}
