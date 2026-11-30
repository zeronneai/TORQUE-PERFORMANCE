// Family-level counts (NOT an endpoint). A "family" is a parent account.
// New family  = a parent whose FIRST membership ever started in the window (renewals,
//               package changes and re-records of an existing family do not count).
// Canceled    = a parent who had a membership canceled in the window and has no active
//               membership now (switching packages or moving accounts does not count).
export const startOf = (m) => m.created_at || m.term_start || m.purchased_at;
export const cancelOf = (m) => m.cancel_requested_at || m.canceled_at;

export function familyCounts(memberships, from, to = new Date()) {
  const inRange = (v) => v && new Date(v) >= from && new Date(v) < to;
  const first = new Map(), firstRow = new Map(), active = new Set(), canceled = new Set();
  for (const m of memberships || []) {
    if (!m.parent_id) continue;
    const t = startOf(m);
    if (t && (!first.has(m.parent_id) || new Date(t) < new Date(first.get(m.parent_id)))) { first.set(m.parent_id, t); firstRow.set(m.parent_id, m) }
    if (m.status === 'active') active.add(m.parent_id);
  }
  for (const m of memberships || []) if (m.parent_id && inRange(cancelOf(m))) canceled.add(m.parent_id);
  const newIds = [...first].filter(([, t]) => inRange(t)).map(([pid]) => pid);
  const canceledIds = [...canceled].filter((pid) => !active.has(pid));
  return { newFamilies: newIds.length, newRows: newIds.map((pid) => firstRow.get(pid)), canceledFamilies: canceledIds.length, canceledIds };
}
