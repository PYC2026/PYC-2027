const { requireAdmin, forRole } = require('./admin-auth-helper');
const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event, context) => {
  // Staff login required; the list says which logins may use this (admin only when there is no list).
  if (event.httpMethod !== 'OPTIONS') {
    const denied = await requireAdmin(event, ['admin', 'checkin']);
    if (denied) return denied;
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  try {
    const body = JSON.parse(event.body);
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

    // Support both old and new field names
    const registrantId = body.registrantId || body.recordId || body.registrationId;
    const action = body.action || 'checkin';
    const isCheckin = action === 'checkin';

    // "Check in all" in a group: everyone in one go instead of one request per person.
    // Only paid people who aren't in yet, so nobody's first check-in time is overwritten.
    if (Array.isArray(body.registrantIds)) {
      const ids = body.registrantIds.filter(id => typeof id === 'string' && id).slice(0, 100);
      if (!ids.length || !isCheckin) return { statusCode: 400, body: JSON.stringify({ error: 'Missing registrant IDs' }) };
      const { data: done, error: groupError } = await supabase
        .from('registrations')
        .update({ checked_in: true, checked_in_at: new Date().toISOString() })
        .in('id', ids)
        .in('payment_status', ['Paid', 'Pending Review'])
        .not('checked_in', 'is', true)
        .select('id');
      if (groupError) throw new Error('Check-in failed: ' + groupError.message);
      return { statusCode: 200, body: JSON.stringify({ success: true, checkedIn: (done || []).map(r => r.id) }) };
    }

    if (!registrantId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing registrant ID' }) };
    }

    // Check in individual
    let change = supabase
      .from('registrations')
      .update({
        checked_in: isCheckin,
        checked_in_at: isCheckin ? new Date().toISOString() : null
      })
      .eq('id', registrantId);
    // Only someone who isn't in yet, so the first check-in time is kept when two desks press it.
    if (isCheckin) change = change.not('checked_in', 'is', true);
    const FIELDS = 'id, first_name, last_name, confirmation_number, payment_status, checked_in, checked_in_at, registration_type, group_id, tshirt_size, meal_plan, age';
    let { data: record, error: updateError } = await change.select(FIELDS).maybeSingle();
    let already = false;
    if (!updateError && !record) {
      ({ data: record, error: updateError } = await supabase.from('registrations').select(FIELDS).eq('id', registrantId).single());
      already = isCheckin;
    }

    if (updateError) {
      console.error('Check-in error:', updateError && updateError.message);
      throw new Error('Check-in failed: ' + updateError.message);
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        already,
        message: already ? 'Already checked in' : isCheckin ? 'Checked in successfully!' : 'Check-in undone',
        record: forRole(event, [record])[0]
      })
    };

  } catch (error) {
    console.error('Admin checkin error:', error && error.message);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'Check-in failed. Please try again.' })
    };
  }
};
