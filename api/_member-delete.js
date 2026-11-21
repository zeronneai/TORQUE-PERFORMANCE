// Admin > Families > Delete member (NOT an endpoint: `_` prefix). Called from api/admin.js,
// which already checked the caller is an admin.
//
// Completely removes a family so the parent can sign up again from scratch:
//   1. cancels every live Stripe subscription (packages + Torque Team), found both in our
//      tables and on any Stripe customer with the parent's emails
//   2. deletes their rows (players, memberships, bookings, check-ins, cards, waivers, RSVPs, notes, profile)
//   3. deletes their Clerk login
// Kept on purpose (money / reports, no login attached): shop orders, camp registrations,
// cancellation feedback. Stripe payment history stays in Stripe.
//
// Call with { parentId, preview: true } first to see what will go; then { parentId, confirmName }.

const LIVE = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'];
// Order matters a little: children before parents.
const TABLES = ['bookings', 'checkins', 'card_scans', 'player_cards', 'event_registrations', 'waivers',
  'member_notes', 'team_memberships', 'player_memberships', 'players'];

async function gather({ supabase, stripe, clerk, parentId }) {
  let clerkUser = null
  try { clerkUser = await clerk.users.getUser(parentId) } catch { /* already gone from Clerk */ }
  const { data: profile } = await supabase.from('profiles').select('id, full_name, email, phone').eq('id', parentId).maybeSingle()
  const emails = [...new Set([...(clerkUser?.emailAddresses || []).map(e => e.emailAddress), profile?.email]
    .filter(Boolean).map(e => e.toLowerCase()))]

  const [mem, team, kids] = await Promise.all([
    supabase.from('player_memberships').select('kid_name, package_name, status, stripe_payment_id').eq('parent_id', parentId),
    supabase.from('team_memberships').select('kid_name, status, stripe_subscription_id').eq('parent_id', parentId),
    supabase.from('players').select('kid_name').eq('parent_id', parentId),
  ])

  // Live Stripe subscriptions: ids we stored + anything on their Stripe customers.
  const subIds = new Set([
    ...(mem.data || []).map(m => m.stripe_payment_id).filter(x => /^sub_/.test(x || '')),
    ...(team.data || []).map(t => t.stripe_subscription_id).filter(x => /^sub_/.test(x || '')),
  ])
  for (const email of emails) {
    const cs = await stripe.customers.list({ email, limit: 10 })
    for (const c of cs.data) {
      const subs = await stripe.subscriptions.list({ customer: c.id, status: 'all', limit: 50 })
      subs.data.forEach(s => subIds.add(s.id))
    }
  }
  const subs = []
  for (const id of subIds) {
    try {
      const s = await stripe.subscriptions.retrieve(id)
      if (LIVE.includes(s.status)) {
        const amt = s.items?.data?.reduce((a, i) => a + (i.price?.unit_amount || 0) * (i.quantity || 1), 0) || 0
        subs.push({ id: s.id, status: s.status, amount: amt, interval: s.items?.data?.[0]?.price?.recurring?.interval || '' })
      }
    } catch { /* deleted or not ours */ }
  }

  return {
    clerkUser, profile, emails, subs,
    name: profile?.full_name || [clerkUser?.firstName, clerkUser?.lastName].filter(Boolean).join(' ') || '',
    kids: [...new Set([...(kids.data || []).map(k => k.kid_name), ...(mem.data || []).map(m => m.kid_name)])],
    memberships: (mem.data || []).map(m => ({ kid: m.kid_name, package: m.package_name, status: m.status })),
    teams: (team.data || []).map(t => ({ kid: t.kid_name, status: t.status })),
  }
}

export async function memberDelete(b, userId, res, { supabase, stripe, clerk }) {
  const parentId = String(b.parentId || '').trim()
  if (!/^user_[A-Za-z0-9]+$/.test(parentId)) return res.status(400).json({ error: 'Missing or invalid parentId.' })
  if (parentId === userId) return res.status(400).json({ error: 'You cannot delete your own account.' })

  let g
  try { g = await gather({ supabase, stripe, clerk, parentId }) }
  catch (e) { console.error('[member_delete] gather:', e.message); return res.status(500).json({ error: 'Could not read this member. Try again.' }) }

  if (g.clerkUser?.publicMetadata?.role === 'admin') return res.status(403).json({ error: 'This account is an admin. Remove the admin role in Clerk first.' })

  const summary = { name: g.name, emails: g.emails, kids: g.kids, memberships: g.memberships, teams: g.teams, subscriptions: g.subs, hasLogin: !!g.clerkUser }
  if (b.preview) return res.status(200).json({ preview: summary })

  // Must type the parent name (or the email when there is no name) to confirm.
  const expected = (g.name || g.emails[0] || '').trim().toLowerCase()
  if (!expected || String(b.confirmName || '').trim().toLowerCase() !== expected)
    return res.status(400).json({ error: 'The name you typed does not match.' })

  // 1. Stripe first: if a cancel fails we stop, so nobody keeps getting charged without an account.
  const canceled = []
  for (const s of g.subs) {
    try { await stripe.subscriptions.cancel(s.id, { prorate: false }); canceled.push(s.id) }
    catch (e) {
      console.error('[member_delete] stripe cancel failed', s.id, e.message)
      return res.status(502).json({ error: `Could not cancel Stripe subscription ${s.id}. Nothing was deleted. Cancel it in Stripe and try again.`, canceled })
    }
  }

  // 2. Data.
  const deleted = {}
  for (const t of TABLES) {
    const { data, error } = await supabase.from(t).delete().eq('parent_id', parentId).select('parent_id')
    if (error) {
      if (['42P01', '42703', 'PGRST204', 'PGRST205'].includes(error.code)) continue   // table/column not in this database
      console.error('[member_delete]', t, error.message)
      return res.status(500).json({ error: `Stopped while deleting ${t}. Stripe subscriptions were canceled. Try again to finish.`, canceled, deleted })
    }
    if (data?.length) deleted[t] = data.length
  }
  const { error: pErr } = await supabase.from('profiles').delete().eq('id', parentId)
  if (pErr) { console.error('[member_delete] profile', pErr.message); return res.status(500).json({ error: 'Stopped while deleting the profile. Try again to finish.', canceled, deleted }) }

  // 3. Login.
  let loginDeleted = false
  if (g.clerkUser) {
    try { await clerk.users.deleteUser(parentId); loginDeleted = true }
    catch (e) {
      console.error('[member_delete] clerk', e.message)
      return res.status(500).json({ error: 'Data deleted, but the login could not be removed. Try again to finish.', canceled, deleted })
    }
  }

  console.log(`[member_delete] ${userId} deleted ${parentId} (${g.name} ${g.emails.join(',')}) subs=${canceled.join(',') || '-'} rows=${JSON.stringify(deleted)}`)
  return res.status(200).json({ ok: true, canceled, deleted, loginDeleted })
}
