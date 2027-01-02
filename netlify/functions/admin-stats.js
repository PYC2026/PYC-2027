const { isTest } = require('./test-mode');
const { readsOnly } = require('./admin-auth-helper');
const { readAll } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event, context) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );

    // Every registration, but only the columns counted below. readAll pages past the
    // 1000-row limit, so nobody is missing from the meal and t-shirt numbers.
    let registrations = await readAll(later => supabase
      .from('registrations')
      .select('other_source, payment_status, checked_in, location_type, region, gender, pyc_count, age, meal_plan, tshirt_size', later ? {} : { count: 'exact' })
      .order('id'), 4);

    registrations = registrations.filter(r => !isTest(r)); // staff test sign-ups don't count

    // Calculate statistics
    // "total" = people who have SUBMITTED payment proof (Paid + Pending Review).
    // All sub-stats (gender, location, age, meal, shirt) also count only this group —
    // unpaid/rejected/cancelled people are excluded from every breakdown.
    const paidCount = registrations.filter(r => r.payment_status === 'Paid').length;
    const pendingReviewCount = registrations.filter(r => r.payment_status === 'Pending Review').length;

    // This is the filtered set used for EVERY sub-stat below.
    const paid = registrations.filter(r =>
      r.payment_status === 'Paid' || r.payment_status === 'Pending Review'
    );

    const stats = {
      total: paidCount + pendingReviewCount,
      paid: paidCount,
      pendingReview: pendingReviewCount,
      checkedIn: paid.filter(r => r.checked_in === true).length,
      locations: {
        luzon: paid.filter(r => r.location_type === 'philippines' && r.region === 'Luzon').length,
        visayas: paid.filter(r => r.location_type === 'philippines' && r.region === 'Visayas').length,
        mindanao: paid.filter(r => r.location_type === 'philippines' && r.region === 'Mindanao').length,
        international: paid.filter(r => r.location_type === 'international').length
      },
      genders: {
        male: paid.filter(r => r.gender === 'Male').length,
        female: paid.filter(r => r.gender === 'Female').length
      },
      pycAttendance: {
        '1st': paid.filter(r => r.pyc_count === '1st').length,
        '2nd': paid.filter(r => r.pyc_count === '2nd').length,
        '3rd': paid.filter(r => r.pyc_count === '3rd').length,
        '4th': paid.filter(r => r.pyc_count === '4th').length,
        '5th': paid.filter(r => r.pyc_count === '5th').length,
        '6th': paid.filter(r => r.pyc_count === '6th').length,
        '7th+': paid.filter(r => r.pyc_count === '7th+').length
      },
      // Age keys match the values stored in the DB (from the sign-up form's options).
      ageGroups: {
        '0-8':   paid.filter(r => r.age === '0-8').length,
        '9-13':  paid.filter(r => r.age === '9-13').length,
        '14-17': paid.filter(r => r.age === '14-17').length,
        '18-25': paid.filter(r => r.age === '18-25').length,
        '26-35': paid.filter(r => r.age === '26-35').length,
        '36+':   paid.filter(r => r.age === '36+').length
      },
      mealPlans: {
        // 2027 meal plans
        vegan: paid.filter(r => r.meal_plan === 'vegan').length,
        vegetarian: paid.filter(r => r.meal_plan === 'vegetarian').length,
        none: paid.filter(r => r.meal_plan === 'none').length,
        // 2026 meal plans (kept so older rows still count)
        full: paid.filter(r => r.meal_plan === 'full').length,
        half: paid.filter(r => r.meal_plan === 'half').length
      },
      tshirtSizes: {
        xs:   paid.filter(r => r.tshirt_size === 'xs').length,
        s:    paid.filter(r => r.tshirt_size === 's').length,
        m:    paid.filter(r => r.tshirt_size === 'm').length,
        l:    paid.filter(r => r.tshirt_size === 'l').length,
        xl:   paid.filter(r => r.tshirt_size === 'xl').length,
        '2xl': paid.filter(r => r.tshirt_size === '2xl').length,
        '3xl': paid.filter(r => r.tshirt_size === '3xl').length,
        '4xl': paid.filter(r => r.tshirt_size === '4xl').length,
        '5xl': paid.filter(r => r.tshirt_size === '5xl').length
      },
      volunteers: registrations.filter(r => r.payment_status === 'Volunteer').length
    };

    return {
      statusCode: 200,
      body: JSON.stringify(stats)
    };

  } catch (error) {
    console.error('Admin stats error:', error && error.message);
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Failed to fetch statistics',
        message: error.message
      })
    };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin'], exports.handler);
