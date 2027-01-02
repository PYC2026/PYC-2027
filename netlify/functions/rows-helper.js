/**
 * Reading many rows quickly.
 *
 * Supabase returns at most 1000 rows per request, so long lists are read in pages. The
 * first page also brings the total, and the remaining pages are then asked for together
 * instead of one after another (each trip to the database takes a noticeable moment).
 *
 *   const rows = await readAll(() => supabase.from('registrations').select('id, email', { count: 'exact' })
 *     .order('created_at', { ascending: false }).order('id'));
 *
 * The query must ask for { count: 'exact' } (only needed on the first page: makeQuery gets true for
 * the later ones, where a page past the end must not ask for it or the database calls it an error) and must have a fixed order ending in a unique
 * column, or people could be skipped or repeated where two pages meet.
 *
 * `pages`: how many pages there usually are. They are then asked for at once, without waiting
 * for the total; a page that turns out empty costs next to nothing.
 */
const PAGE = 1000;

async function readAll(makeQuery, pages = 1) {
  const page = n => makeQuery(n > 0).range(n * PAGE, (n + 1) * PAGE - 1);
  const [first, ...early] = await Promise.all(Array.from({ length: pages }, (_, n) => page(n)));
  if (first.error) throw new Error(first.error.message);
  let rows = first.data || [];
  if (rows.length < PAGE) return rows;
  const more = [];
  for (let n = pages; n * PAGE < Math.min(first.count || 0, 100000); n++) more.push(page(n));
  for (const r of early.concat(await Promise.all(more))) {
    if (r.error && r.error.code === 'PGRST103') continue; // a page past the end
    if (r.error) throw new Error(r.error.message);
    rows = rows.concat(r.data || []);
  }
  return rows;
}

/** Runs `work` on every item, at most `limit` at a time. `work` handles its own errors. */
async function inBatches(items, limit, work) {
  const queue = items.slice();
  const runner = async () => { while (queue.length) await work(queue.shift()); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
}

/** A number of rows, without reading them. `query` is built with { count: 'exact', head: true }. */
async function countOf(query) {
  const { count, error } = await query;
  if (error) throw new Error(error.message);
  return count || 0;
}

/** Splits a long list of ids, so an address with .in(...) never gets too long. */
function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

module.exports = { readAll, inBatches, countOf, chunks };

// Netlify gives every file here an address. This one only helps the others, so it answers "not found".
module.exports.handler = async () => ({ statusCode: 404, body: 'Not found' });
