const { readsOnly } = require('./admin-auth-helper');
const { countOf } = require('./rows-helper');
const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  if (event.httpMethod !== 'GET') {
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

    // The database counts, all at once. Reading every visit to count it here stopped at the
    // 1000-row limit, so the page never showed more than 1000 visitors.
    const visits = () => supabase.from('visitor_analytics').select('id', { count: 'exact', head: true });
    const PH = ['Philippines', 'PH'];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [totalVisitors, philippinesVisitors, unknownLocationVisitors, todayVisitors, weekVisitors, recent] = await Promise.all([
      countOf(visits()),
      countOf(visits().in('country', PH)),
      countOf(visits().is('country', null)),
      countOf(visits().gte('visited_at', today.toISOString())),
      countOf(visits().gte('visited_at', weekAgo.toISOString())),
      supabase.from('visitor_analytics').select('ip_address, country, city, visited_at').order('visited_at', { ascending: false }).limit(50)
    ]);
    if (recent.error) throw new Error(recent.error.message);

    const result = {
      totalVisitors,
      philippinesVisitors,
      internationalVisitors: totalVisitors - philippinesVisitors - unknownLocationVisitors,
      unknownLocationVisitors,
      todayVisitors,
      weekVisitors,
      recentVisitors: recent.data || []
    };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(result)
    };

  } catch (error) {
    console.error('Visitor stats error:', error.message);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ 
        error: 'Internal server error'
      })
    };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin'], exports.handler);
