const { readsOnly, forRole } = require('./admin-auth-helper');
const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event, context) => {
  const headers = {
    'Access-Control-Allow-Origin': 'https://philippineyouthforchrist.org',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  try {
    const { query, searchType } = JSON.parse(event.body);

    if (!query || query.trim() === '') {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Search query required' }) };
    }

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
    // Commas, brackets and quotes have a meaning in the filters below, so they are dropped.
    const searchTerm = String(query).replace(/[,()"\\]/g, ' ').trim().slice(0, 200);
    let data, error;

    // === EMAIL SEARCH ===
    if (searchType === 'email' || searchTerm.includes('@')) {
      ({ data, error } = await supabase
        .from('registrations')
        .select('*')
        .ilike('email', `%${searchTerm}%`)
        .order('created_at', { ascending: false })
        .limit(50));

    // === CONFIRMATION / ID SEARCH ===
    } else if (searchType === 'confirmation' || /^PYC-?\d/i.test(searchTerm)) {
      // Try PYC-XXXX confirmation number first
      if (searchTerm.match(/^PYC-/i)) {
        ({ data, error } = await supabase
          .from('registrations')
          .select('*')
          .ilike('confirmation_number', `%${searchTerm}%`)
          .order('created_at', { ascending: false })
          .limit(50));
      }

      // Try UUID match
      if ((!data || data.length === 0) && searchTerm.match(/^[0-9a-f]{8}-/i)) {
        ({ data, error } = await supabase
          .from('registrations')
          .select('*')
          .eq('id', searchTerm)
          .limit(10));
      }

      // If no UUID match or no results, try transaction_reference
      if (!data || data.length === 0) {
        try {
          const result = await supabase
            .from('registrations')
            .select('*')
            .ilike('transaction_reference', `%${searchTerm}%`)
            .order('created_at', { ascending: false })
            .limit(50);
          if (result.error) throw new Error(result.error.message);
          if (result.data && result.data.length > 0) {
            data = result.data;
            error = null;
          }
        } catch (e) { error = e; }
      }

      // Still nothing? Try confirmation_number partial match (already tried above for "PYC-...")
      if ((!data || data.length === 0) && !/^PYC-/i.test(searchTerm)) {
        try {
          const result = await supabase
            .from('registrations')
            .select('*')
            .ilike('confirmation_number', `%${searchTerm}%`)
            .order('created_at', { ascending: false })
            .limit(50);
          if (!result.error && result.data && result.data.length > 0) {
            data = result.data;
            error = null;
          } else if (result.error) error = result.error;
        } catch (e) {}
      }

      // The id column holds ids, not text, so a partial match on it only ever gave an error.
      if (!data) { data = []; if (error && error.code === '22P02') error = null; } // 22P02: not a whole id. Any other error is shown, not "nobody found"

    // === UUID SEARCH ===
    } else if (searchTerm.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
      ({ data, error } = await supabase
        .from('registrations')
        .select('*')
        .eq('id', searchTerm)
        .limit(10));

    // === NAME SEARCH ===
    } else {
      const parts = searchTerm.split(/\s+/).filter(p => p.length > 0);

      if (parts.length >= 2) {
        // "John Smith" -> search first_name~John AND last_name~Smith, also reversed
        const firstName = parts[0];
        const lastName = parts.slice(1).join(' ');
        // "Kristine Joy Dela Cruz": nobody knows where the first name ends, so every split is tried.
        const splits = parts.slice(0, 6).slice(1).map((_, i) => [parts.slice(0, i + 1).join(' '), parts.slice(i + 1).join(' ')]);
        ({ data, error } = await supabase
          .from('registrations')
          .select('*')
          .or(splits.map(([a, b]) => `and(first_name.ilike.%${a}%,last_name.ilike.%${b}%),and(first_name.ilike.%${b}%,last_name.ilike.%${a}%)`).join(','))
          .order('created_at', { ascending: false })
          .limit(50));

        // If no results with AND, try broader OR
        if ((!data || data.length === 0) && !error) {
          ({ data, error } = await supabase
            .from('registrations')
            .select('*')
            .or(`first_name.ilike.%${firstName}%,last_name.ilike.%${lastName}%,first_name.ilike.%${lastName}%,last_name.ilike.%${firstName}%`)
            .order('created_at', { ascending: false })
            .limit(50));
        }
      } else {
        // Single word: search both first_name and last_name
        ({ data, error } = await supabase
          .from('registrations')
          .select('*')
          .or(`first_name.ilike.%${searchTerm}%,last_name.ilike.%${searchTerm}%`)
          .order('created_at', { ascending: false })
          .limit(50));
      }
    }

    if (error) {
      console.error('Search error:', error && error.message);
      throw new Error('Search failed: ' + error.message);
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ results: forRole(event, (data || []).map(({ payment_proof_url, ...r }) => r)), count: data ? data.length : 0 })
    };

  } catch (error) {
    console.error('Admin search error:', error && error.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Search failed', message: error.message }) };
  }
};

// Staff login required; the list says which logins may use this.
exports.handler = readsOnly(['admin', 'checkin'], exports.handler);
