const { guardedReads, noLogin } = require('./admin-auth-helper');
const { TEST_MARK } = require('./test-mode');
const { createClient } = require('@supabase/supabase-js');
const SibApiV3Sdk = require('sib-api-v3-sdk');

// reminder_sent_at: empty = not mailed; STARTED = an email was begun and never confirmed; a real time = mailed.
// A batch is marked STARTED before any email goes out, so two people pressing the button, a stopped
// function or a lost answer can't mail anyone twice, and nobody counts as mailed without being mailed.
const STARTED = '2000-01-01T00:00:00+00:00';
const NOT_TEST = 'other_source.is.null,other_source.neq."' + TEST_MARK + '"'; // staff test sign-ups get no reminder

exports.handler = async (event, context) => {
  // Staff login required; the list says which logins may use this (admin only when there is no list).
  if (noLogin(event)) return noLogin(event); // the login itself is checked with the first reads, below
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
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );

    // How many to send per call. The frontend calls this repeatedly until done.
    // Kept small so each call finishes well within Netlify's function time limit.
    let batchSize = 25, skip = [];
    try {
      const body = event.body ? JSON.parse(event.body) : {};
      if (body && body.batchSize && Number.isFinite(body.batchSize)) {
        batchSize = Math.min(Math.max(parseInt(body.batchSize, 10), 1), 25);
      }
      // People whose address was refused earlier in this run: not tried again until the next press.
      if (body && Array.isArray(body.skip)) skip = body.skip.filter(id => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 200);
    } catch (e) { /* ignore bad body, use default */ }

    // Progress totals (for the dashboard readout). These are cheap COUNT queries.
    // Pull the NEXT batch of paid registrants who have NOT yet been emailed.
    // Because we stamp reminder_sent_at after each send, re-running this skips
    // anyone already done — so a restart never double-sends.
    // All three are asked for together.
    const paid = () => supabase.from('registrations').select('id', { count: 'exact', head: true }).eq('payment_status', 'Paid').or(NOT_TEST);
    const { denied, data: found } = await guardedReads(event, ['admin'], () => {
      let next = supabase
        .from('registrations')
        .select('id, first_name, last_name, email, confirmation_number, tshirt_size, meal_plan')
        .eq('payment_status', 'Paid')
        .or(NOT_TEST)
        .is('reminder_sent_at', null);
      if (skip.length) next = next.not('id', 'in', '(' + skip.join(',') + ')');
      return Promise.all([paid(), paid().gt('reminder_sent_at', STARTED), paid().eq('reminder_sent_at', STARTED),
        next.order('created_at', { ascending: true }).order('id').limit(batchSize)]);
    });
    if (denied) return denied;
    const [{ count: totalPaid }, { count: alreadySent }, { count: unsureBefore }, { data: registrations, error: fetchError }] = found;

    if (fetchError) {
      console.error('Fetch error:', fetchError && fetchError.message);
      throw new Error('Failed to fetch registrations: ' + fetchError.message);
    }

    // Nothing left to send — we're done.
    if (!registrations || registrations.length === 0) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          done: true,
          message: 'All reminder emails have been sent.',
          sent: 0,
          failed: 0,
          remaining: 0,
          unsure: unsureBefore || 0,
          totalPaid: totalPaid || 0,
          totalSent: alreadySent || 0
        })
      };
    }

    // Configure Brevo
    const defaultClient = SibApiV3Sdk.ApiClient.instance;
    defaultClient.timeout = 8000; // the default is 60 s: a slow mail service must not hold up the answer
    const apiKey = defaultClient.authentications['api-key'];
    apiKey.apiKey = process.env.BREVO_API_KEY;
    const apiInstance = new SibApiV3Sdk.TransactionalEmailsApi();

    // Claim the batch: only people nobody else has started on in the meantime.
    const { data: claimed, error: claimError } = await supabase
      .from('registrations')
      .update({ reminder_sent_at: STARTED })
      .in('id', registrations.map(r => r.id))
      .is('reminder_sent_at', null)
      .select('id');
    if (claimError) throw new Error('Nothing was sent: ' + claimError.message);
    const mine = new Set(claimed.map(r => r.id));

    // All at once: one round of emails stays inside Netlify's time limit even when the mail service is slow.
    const sentIds = [], refused = [];
    let unsure = 0;
    await Promise.all(registrations.filter(r => mine.has(r.id)).map(async registration => {
      try {
        await sendReminderEmail(apiInstance, registration);
        sentIds.push(registration.id);
      } catch (e) {
        console.error(`Reminder failed for ${registration.id}:`, e && e.message);
        // A clear "no" from the mail service: free them for a later try. No answer: it may have gone out, so leave it.
        if (e && e.status >= 400 && e.status < 500) refused.push(registration); else unsure++;
      }
    }));
    const mark = async (ids, value) => {
      for (let attempt = 0; ids.length && attempt < 2; attempt++) {
        const { error } = await supabase.from('registrations').update({ reminder_sent_at: value }).in('id', ids);
        if (!error) return true;
        console.error('Reminder marks not saved:', error.message);
      }
      return !ids.length;
    };
    const [saved] = await Promise.all([mark(sentIds, new Date().toISOString()), mark(refused.map(r => r.id), null)]);
    if (!saved) throw new Error(sentIds.length + ' emails went out but could not be marked. They will not be mailed again. Please try again in a few minutes.');

    const sent = sentIds.length, failed = refused.length, failedEmails = refused.map(r => r.email);
    // Counted from the numbers above instead of asking again; the next batch counts afresh anyway.
    const remaining = Math.max(0, (totalPaid || 0) - (alreadySent || 0) - (unsureBefore || 0) - mine.size - skip.length);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        done: remaining === 0,
        message: 'Batch processed.',
        sent: sent,
        failed: failed,
        failedEmails: failedEmails,
        failedIds: refused.map(r => r.id),
        unsure: (unsureBefore || 0) + unsure,
        busy: mine.size < registrations.length, // someone else is sending too
        remaining: remaining,
        totalPaid: totalPaid || 0,
        totalSent: (alreadySent || 0) + sent
      })
    };

  } catch (error) {
    console.error('Send reminder error:', error && error.message);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Failed to send reminder emails',
        message: error.message
      })
    };
  }
};

async function sendReminderEmail(apiInstance, registration) {
  const mealPlanNames = { 'vegan': 'Full Meal — Vegan', 'vegetarian': 'Full Meal — Vegetarian', 'none': 'No Meal Plan', 'full': 'Full Meal Plan', 'half': 'Half Meal Plan' };
  const mealPlanName = mealPlanNames[registration.meal_plan] || registration.meal_plan || 'N/A';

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
      border-radius: 10px 10px 0 0;
    }
    .header {
      background: #4c4555;
      color: #f3a830;
      padding: 20px;
      text-align: center;
    }
    .header h1 {
      margin: 0;
      font-size: 28px;
      letter-spacing: 2px;
    }
    .header p {
      margin: 10px 0 0;
      color: #f5f5f5;
      font-size: 16px;
    }
    .content {
      padding: 40px 30px;
    }
    .content h2 {
      color: #4c4555;
      margin-bottom: 20px;
    }
    .countdown-box {
      background: #f3a830;
      color: #2b2532;
      padding: 30px;
      border-radius: 10px;
      text-align: center;
      margin: 20px 0;
    }
    .countdown-box .number {
      font-size: 48px;
      font-weight: bold;
      margin: 10px 0;
    }
    .countdown-box .label {
      font-size: 18px;
      text-transform: uppercase;
      letter-spacing: 2px;
    }
    .info-box {
      background: #f8f9fa;
      border-left: 4px solid #f3a830;
      padding: 20px;
      margin: 20px 0;
      border-radius: 4px;
    }
    .info-row {
      display: flex;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid #e0e0e0;
    }
    .info-row:last-child {
      border-bottom: none;
    }
    .info-label {
      font-weight: 600;
      color: #4c4555;
    }
    .info-value {
      color: #555;
    }
    .checklist {
      background: #fff3cd;
      border-left: 4px solid #f39c12;
      padding: 20px;
      margin: 20px 0;
      border-radius: 4px;
    }
    .checklist h3 {
      color: #4c4555;
      margin-top: 0;
      margin-bottom: 15px;
    }
    .checklist ul {
      margin: 10px 0;
      padding-left: 20px;
    }
    .checklist li {
      margin: 8px 0;
      color: #555;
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
      display: inline-block;
    }
  </style>
</head>
<body>
  <div class="container">
    <img src="${process.env.URL || 'https://pyc2027.netlify.app'}/img/theme/banner-email.jpg" alt="PYC 2027: Abide. John 15:4. June 2-6, 2027, Davao, Mindanao" class="banner-image" style="width:100%;display:block;background:#4c4555;color:#f2f0f3;font-size:18px;line-height:1.5;text-align:center;">
    <div class="header">
      <h1>PYC 2027 REMINDER</h1>
      <p>June 2-6 • Davao, Mindanao • Venue to be announced</p>
    </div>
    
    <div class="content">
      <h2>PYC 2027 is Almost Here</h2>
      
      <div class="countdown-box">
        <div class="label">PYC 2027 Begins June 2 — In</div>
        <div class="number">10</div>
        <div class="label">Days</div>
      </div>
      
      <p>Dear ${registration.first_name} ${registration.last_name},</p>
      <p>Philippine Youth for Christ 2027 begins on <strong>June 2</strong>, just <strong>10 days</strong> from now. We are looking forward to welcoming you for a meaningful time of worship, fellowship, and growth. To help you prepare, please review the details and checklist below.</p>
      
      <div class="info-box">
        <h3 style="margin-top: 0; color: #4c4555;">Your Registration Details</h3>
        <div class="info-row">
          <span class="info-label">Registration Number:</span>
          <span class="info-value">${registration.confirmation_number || registration.id}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Name:</span>
          <span class="info-value">${registration.first_name} ${registration.last_name}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Email:</span>
          <span class="info-value">${registration.email}</span>
        </div>
        <div class="info-row">
          <span class="info-label">T-Shirt Size:</span>
          <span class="info-value">${(registration.tshirt_size || 'N/A').toUpperCase()}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Meal Plan:</span>
          <span class="info-value">${mealPlanName}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Payment Status:</span>
          <span class="info-value" style="color: #27ae60; font-weight: 600;">PAID</span>
        </div>
      </div>

      <div class="checklist">
        <h3>What to Bring</h3>
        <ul>
          <li>Valid ID for check-in</li>
          <li>Bible</li>
          <li>Tumbler or reusable water bottle</li>
          <li>Your own utensils</li>
          <li>Clothes that follow the dress code</li>
          <li>Worship attire</li>
          <li>Umbrella</li>
          <li>Toiletries and personal hygiene items</li>
          <li>Pocket money</li>
        </ul>
        <p style="margin: 15px 0 0; color: #555;"><strong>Note:</strong> Those with a meal plan will be provided a plate.</p>
      </div>

      <div style="background: #fdecea; border-left: 4px solid #e74c3c; padding: 20px; margin: 20px 0; border-radius: 4px;">
        <h3 style="color: #4c4555; margin-top: 0;">Dress Code</h3>
        <p style="margin: 5px 0; color: #555;">To keep with the spirit of the conference, please <strong>avoid wearing</strong> the following:</p>
        <ul style="margin: 10px 0; padding-left: 20px; color: #555;">
          <li>Shorts</li>
          <li>Sleeveless tops</li>
          <li>Revealing clothing</li>
        </ul>
      </div>

      <div style="background: #e8f5e9; border-left: 4px solid #27ae60; padding: 20px; margin: 20px 0; border-radius: 4px;">
        <h3 style="color: #4c4555; margin-top: 0;">Event Details</h3>
        <p style="margin: 5px 0;"><strong>When:</strong> June 2-6, 2027</p>
        <p style="margin: 5px 0;"><strong>Where:</strong> Davao, Mindanao (exact venue to be announced)</p>
        <p style="margin: 5px 0;"><strong>Theme:</strong> Abide (John 15:4)</p>
      </div>

      <p style="margin-top: 30px; font-size: 16px; color: #4c4555;">
        <strong>We look forward to seeing you there and worshipping together.</strong>
      </p>
      
      <p style="margin-top: 20px; color: #666; font-size: 14px;">
        Please keep this email for your records. Your registration number is: <strong>${registration.confirmation_number || registration.id}</strong>
      </p>
    </div>

    <div class="footer">
      <img src="${process.env.URL || 'https://pyc2027.netlify.app'}/img/theme/logo-plum.png" alt="PYC" width="110" height="60" style="display:inline-block;width:110px;height:60px;border-radius:8px;background:#4c4555;color:#f2f0f3;">
      <p><strong>Philippine Youth for Christ</strong></p>
      <p>June 2-6, 2027 | Davao, Mindanao | Venue to be announced</p>
      <p style="font-size: 14px; margin: 15px 0;">If you have any questions, please reach out to us through our social media accounts:</p>
      <div class="social-links">
        <a href="https://www.facebook.com/share/1D9PJw6wkq/?mibextid=wwXIfr" style="display: inline-block; margin: 5px 10px;">
          <img src="https://cdn-icons-png.flaticon.com/512/124/124010.png" alt="Facebook" style="width: 24px; height: 24px; vertical-align: middle;"> Facebook
        </a>
        <a href="https://www.instagram.com/philippineyouthforchrist?igsh=c2Q0MjAwbWh1cXZ2" style="display: inline-block; margin: 5px 10px;">
          <img src="https://cdn-icons-png.flaticon.com/512/2111/2111463.png" alt="Instagram" style="width: 24px; height: 24px; vertical-align: middle;"> Instagram
        </a>
      </div>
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
  
  sendSmtpEmail.subject = `PYC 2027 Begins in 10 Days - Registration ${registration.confirmation_number || registration.id}`;
  sendSmtpEmail.htmlContent = emailHtml;

  await apiInstance.sendTransacEmail(sendSmtpEmail);
}

// Turn payment-screenshot addresses into short-lived signed links (private bucket).
exports.handler = require('./proof-url-helper').withSignedProofUrls(exports.handler);
