/**
 * Takes one person out of their room and roommate groups (cancel-reservation, mark-volunteer).
 * `rooms` and `requests` were read at the start; every change is made only if that row still holds
 * what was read (someone may have moved a person meanwhile), otherwise that row is read again.
 */
const up = v => String(v || '').toUpperCase();
const without = (list, pyc) => (list || []).filter(m => up(m.pycNumber) !== pyc);
const has = (list, pyc) => (list || []).some(m => up(m.pycNumber) === pyc);

const readRooms = supabase => supabase.from('room_assignments').select('id, members');
const readRequests = supabase => supabase.from('roommate_requests').select('id, requester_name, requester_pyc, requester_email, requester_gender, requested_members').eq('status', 'Active');

async function guarded(supabase, table, row, column, change) {
  for (let i = 0; i < 4 && row; i++) {
    const next = change(row);
    if (!next) return false; // already gone
    const q = next === 'delete' ? supabase.from(table).delete() : supabase.from(table).update(next);
    const { data, error } = await q.eq('id', row.id).eq(column, JSON.stringify(row[column])).select('id');
    if (error) { console.error('Cleanup error:', error.message); return false; }
    if (data && data.length) return true;
    ({ data: row } = await supabase.from(table).select('*').eq('id', row.id).maybeSingle());
  }
  return false;
}

async function removePerson(supabase, pyc, rooms, requests) {
  const roomJobs = (rooms || []).filter(r => has(r.members, pyc)).map(r => guarded(supabase, 'room_assignments', r, 'members', row => {
    if (!has(row.members, pyc)) return null;
    const left = without(row.members, pyc);
    return left.length ? { members: left } : 'delete';
  }));
  const requestJobs = (requests || []).filter(r => up(r.requester_pyc) === pyc || has(r.requested_members, pyc)).map(async r => {
    if (up(r.requester_pyc) !== pyc) return guarded(supabase, 'roommate_requests', r, 'requested_members', row => has(row.requested_members, pyc) ? { requested_members: without(row.requested_members, pyc) } : null);
    // They asked for the group: the first roommate with a PYC number takes it over
    const heir = (r.requested_members || []).find(m => m && m.pycNumber);
    const { data: reg } = heir ? await supabase.from('registrations').select('id, email, gender').eq('confirmation_number', heir.pycNumber).maybeSingle() : {};
    return guarded(supabase, 'roommate_requests', r, 'requested_members', row => {
      if (up(row.requester_pyc) !== pyc) return null; // someone else already took the group over
      const next = (row.requested_members || []).find(m => m && m.pycNumber);
      if (!next) return { status: 'Cancelled' };
      return { ...(reg ? { requester_registration_id: reg.id } : {}), requester_name: next.name || '', requester_pyc: next.pycNumber, requester_email: (reg && reg.email) || row.requester_email, requester_gender: (reg && reg.gender) || row.requester_gender, requested_members: row.requested_members.filter(m => m !== next) };
    });
  });
  const [a, b] = await Promise.all([Promise.all(roomJobs), Promise.all(requestJobs)]);
  return { roomsModified: a.filter(Boolean).length, roommateRequestsModified: b.filter(Boolean).length };
}

module.exports = { readRooms, readRequests, removePerson };

// Netlify gives every file here an address. This one only helps the others, so it answers "not found".
module.exports.handler = async () => ({ statusCode: 404, body: 'Not found' });
