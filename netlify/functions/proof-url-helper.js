const { createClient } = require('@supabase/supabase-js');

/**
 * Payment screenshots live in the "payment-proofs" storage bucket. The database
 * keeps each screenshot's public-style address in payment_proof_url (other code
 * groups and checks by that value, so it stays as it is).
 *
 * Once the bucket is private those addresses stop opening. This wrapper rewrites
 * every such address in a function's JSON response into a signed link that works
 * for SIGNED_URL_SECONDS, so the admin pages keep showing the screenshots.
 *
 *   exports.handler = withSignedProofUrls(exports.handler);
 */
const BUCKET = 'payment-proofs';
const MARKER = '/storage/v1/object/public/' + BUCKET + '/';
const SIGNED_URL_SECONDS = 60 * 60; // 1 hour
// A signed link is handed out again for 20 minutes (so it still works for 40 or more): the lists
// open faster, and a browser that already has the picture doesn't download it again.
const REUSE_MS = 20 * 60 * 1000;
const made = new Map(); // path -> { url, until }

function pathFromUrl(url) {
  const i = url.indexOf(MARKER);
  if (i === -1) return null;
  let p = url.substring(i + MARKER.length).split('?')[0];
  try { p = decodeURIComponent(p); } catch (e) { /* keep as is */ }
  return p || null;
}

function collect(value, found) {
  if (typeof value === 'string') {
    const p = pathFromUrl(value);
    if (p) found.add(p);
  } else if (Array.isArray(value)) {
    value.forEach(v => collect(v, found));
  } else if (value && typeof value === 'object') {
    Object.keys(value).forEach(k => collect(value[k], found));
  }
}

function replace(value, map) {
  if (typeof value === 'string') {
    const p = pathFromUrl(value);
    return p && map[p] ? map[p] : value;
  }
  if (Array.isArray(value)) return value.map(v => replace(v, map));
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(k => { out[k] = replace(value[k], map); });
    return out;
  }
  return value;
}

async function signProofUrls(data) {
  const found = new Set();
  collect(data, found);
  if (!found.size) return data;

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const map = {};
  const paths = Array.from(found).filter(p => {
    const known = made.get(p);
    if (!known || known.until < Date.now()) return true;
    map[p] = known.url;
    return false;
  });
  if (made.size > 5000) made.clear();
  // createSignedUrls takes a list; keep batches modest.
  const batches = [];
  for (let i = 0; i < paths.length; i += 500) batches.push(paths.slice(i, i + 500));
  await Promise.all(batches.map(async batch => {
    const { data: signed, error } = await supabase.storage.from(BUCKET).createSignedUrls(batch, SIGNED_URL_SECONDS);
    if (error || !signed) {
      console.error('signProofUrls error:', error && error.message);
      return; // leave those addresses as they were
    }
    signed.forEach(s => { if (s && s.path && s.signedUrl) { map[s.path] = s.signedUrl; made.set(s.path, { url: s.signedUrl, until: Date.now() + REUSE_MS }); } });
  }));
  return replace(data, map);
}

function withSignedProofUrls(handler) {
  return async function (event, context) {
    const res = await handler(event, context);
    try {
      if (res && res.statusCode === 200 && typeof res.body === 'string' && res.body.indexOf(MARKER) !== -1) {
        const signed = await signProofUrls(JSON.parse(res.body));
        return Object.assign({}, res, { body: JSON.stringify(signed) });
      }
    } catch (e) {
      console.error('withSignedProofUrls error:', e && e.message);
    }
    return res;
  };
}

module.exports = { withSignedProofUrls, signProofUrls };
