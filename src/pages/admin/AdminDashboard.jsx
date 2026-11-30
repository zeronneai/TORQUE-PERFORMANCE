import React, { useMemo, useState, useEffect } from 'react'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, PieChart, Pie, Cell } from 'recharts'
import { StatCard, Card, Badge, Avatar, PageHeader, ProgressBar } from '../../components/UI'
import { useAdminData, normDate, PACK_INFO, PKG_VIBRANT, VIBRANT, TYPE_COLORS, parentName, daysUntil, expiryColor, expiryLabel } from '../../hooks/useAdminData'
import { supabase } from '../../supabaseClient'
import { Check } from 'lucide-react'
import { useSession } from '@clerk/clerk-react'
import { API_BASE } from '../../lib/apiBase'

const CT = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null
  return (
    <div style={{ background:'var(--navy3)', border:'1px solid var(--border)', borderRadius:8, padding:'8px 14px', fontSize:12 }}>
      <div style={{ color:'var(--text2)', marginBottom:4 }}>{label}</div>
      {payload.map((p,i) => <div key={i} style={{ color:p.color, fontWeight:600 }}>{p.name}: {p.value}</div>)}
    </div>
  )
}

export default function AdminDashboard() {
  const { players, memberships, bookings, profiles, loading } = useAdminData()
  const { session } = useSession()

  // Real numbers from Stripe: who actually paid in the last 31 days (or has a paid-up subscription).
  const [paying, setPaying] = useState(null)
  useEffect(() => {
    if (!session) return
    let alive = true
    ;(async () => {
      try {
        const token = await session.getToken()
        const r = await fetch(`${API_BASE}/api/admin`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: 'paying_now' }) })
        const d = await r.json()
        if (alive && r.ok) setPaying(d)
      } catch { /* the rest of the dashboard still works */ }
    })()
    return () => { alive = false }
  }, [session])
  const today = new Date().toISOString().split('T')[0]

  const [todayCheckins, setTodayCheckins] = useState([])
  const [weeklyCheckins, setWeeklyCheckins] = useState([])
  const [toast, setToast] = useState(null)

  // Weekly Check-ins chart — real data: count of checkins per day, last 7 days.
  useEffect(() => {
    const since = new Date(Date.now() - 6 * 86400000)
    since.setHours(0, 0, 0, 0)
    supabase
      .from('checkins')
      .select('checked_in_at')
      .gte('checked_in_at', since.toISOString())
      .then(({ data }) => {
        const days = []
        for (let i = 6; i >= 0; i--) {
          const d = new Date(Date.now() - i * 86400000)
          days.push({
            key: d.toISOString().split('T')[0],
            day: d.toLocaleDateString('en-US', { weekday: 'short' }),
            checkins: 0,
          })
        }
        const byKey = Object.fromEntries(days.map(d => [d.key, d]))
        ;(data || []).forEach(c => {
          const k = new Date(c.checked_in_at).toISOString().split('T')[0]
          if (byKey[k]) byKey[k].checkins++
        })
        setWeeklyCheckins(days)
      })
  }, [])
  const [manualCheckinLoading, setManualCheckinLoading] = useState({})
  const [renewalModal, setRenewalModal] = useState(null) // { player, membership }
  const [renewalLoading, setRenewalLoading] = useState(false)

  useEffect(() => {
    const todayStart = today + 'T00:00:00.000Z'
    const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0] + 'T00:00:00.000Z'

    supabase
      .from('checkins')
      .select('*')
      .gte('checked_in_at', todayStart)
      .lt('checked_in_at', tomorrow)
      .order('checked_in_at', { ascending: false })
      .then(({ data }) => setTodayCheckins(data || []))

    const channel = supabase.channel('admin-checkins')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'checkins' }, (payload) => {
        console.log('[Realtime] checkins INSERT received:', payload)
        const c = payload.new
        const cDate = new Date(c.checked_in_at).toISOString().split('T')[0]
        if (cDate === today) {
          setTodayCheckins(prev => [c, ...prev])
          setToast({ kidName: c.kid_name, remaining: c.sessions_remaining_after })
          setTimeout(() => setToast(null), 4000)
        } else {
          console.log('[Realtime] checkin received but date mismatch — cDate:', cDate, 'today:', today)
        }
      })
      .subscribe((status, err) => {
        console.log('[Realtime] admin-checkins subscription status:', status, err || '')
      })

    return () => { supabase.removeChannel(channel) }
  }, [today])

  async function handleManualCheckin(player) {
    const pid = player.parent_id
    const kidName = player.kid_name
    setManualCheckinLoading(p => ({ ...p, [player.id]: true }))
    try {
      const { data: mems } = await supabase
        .from('player_memberships').select('*')
        .eq('parent_id', pid).eq('kid_name', kidName).eq('status', 'active')
        .order('purchased_at', { ascending: false }).limit(1)

      const membership = mems?.[0]
      if (!membership) {
        setToast({ error: `${kidName}: no active membership` })
        setTimeout(() => setToast(null), 3500)
        return
      }
      const remaining = (membership.sessions_total || 0) - (membership.sessions_used || 0)
      if (remaining <= 0) {
        setToast({ error: `${kidName}: no sessions remaining` })
        setTimeout(() => setToast(null), 3500)
        return
      }

      const todayStart = today + 'T00:00:00.000Z'
      const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0] + 'T00:00:00.000Z'
      const { data: existing } = await supabase
        .from('checkins').select('id')
        .eq('parent_id', pid).eq('kid_name', kidName)
        .gte('checked_in_at', todayStart).lt('checked_in_at', tomorrow)
        .maybeSingle()

      if (existing) {
        setToast({ error: `${kidName}: already checked in today` })
        setTimeout(() => setToast(null), 3500)
        return
      }

      const remainingAfter = remaining - 1
      const now = new Date().toISOString()
      const { data: inserted, error: insertErr } = await supabase
        .from('checkins')
        .insert({ parent_id: pid, kid_name: kidName, membership_id: membership.id, sessions_remaining_after: remainingAfter })
        .select()
        .single()
      if (insertErr) throw insertErr

      await supabase.from('player_memberships').update({ sessions_used: membership.sessions_used + 1 }).eq('id', membership.id)

      // Add to list directly — Realtime may also fire, deduplicate by id
      const newRow = inserted || { id: crypto.randomUUID(), parent_id: pid, kid_name: kidName, membership_id: membership.id, sessions_remaining_after: remainingAfter, checked_in_at: now }
      setTodayCheckins(prev => prev.some(r => r.id === newRow.id) ? prev : [newRow, ...prev])
      setToast({ kidName, remaining: remainingAfter })
      setTimeout(() => setToast(null), 4000)
    } catch (err) {
      console.error('Manual checkin error:', err)
    } finally {
      setManualCheckinLoading(p => ({ ...p, [player.id]: false }))
    }
  }

  const SESSIONS_BY_PACKAGE = {
    'A': 4, 'Package A': 4, 'AA': 8, 'Package AA': 8,
    'AAA': 12, 'Package AAA': 12, 'MLB': 20, 'Package MLB': 20, 'Winter Special': 31,
  }

  async function handleManualRenewal(isAnnual) {
    if (!renewalModal) return
    const { player, membership } = renewalModal
    setRenewalLoading(true)
    try {
      const sessions = SESSIONS_BY_PACKAGE[membership.package_name] || membership.sessions_total
      const expiresAt = new Date()
      expiresAt.setMonth(expiresAt.getMonth() + (isAnnual ? 12 : 1))

      const { error } = await supabase
        .from('player_memberships')
        .update({
          sessions_total: sessions,
          sessions_used:  0,
          expires_at:     expiresAt.toISOString(),
          purchased_at:   new Date().toISOString(),
          status:         'active',
        })
        .eq('id', membership.id)

      if (error) throw error
      setToast({ kidName: player.kid_name, remaining: sessions })
      setTimeout(() => setToast(null), 4000)
      setRenewalModal(null)
    } catch (err) {
      console.error('Renewal error:', err)
      setToast({ error: `Renewal error: ${err.message}` })
      setTimeout(() => setToast(null), 4000)
    } finally {
      setRenewalLoading(false)
    }
  }

  const todayBookings = useMemo(() =>
    bookings.filter(b => normDate(b.session_date) === today)
  , [bookings, today])

  const monthlyRevenue = useMemo(() =>
    memberships.reduce((sum, m) => sum + (PACK_INFO[m.package_name]?.price || 0), 0)
  , [memberships])

  const expiringSoon = useMemo(() =>
    memberships.filter(m => ((m.sessions_total || 0) - (m.sessions_used || 0)) <= 2).length
  , [memberships])

  // Active members = distinct PLAYERS with an active membership — same definition as the
  // Families "Active" tab (which counts players, not membership rows), so the two agree.
  const activeMembers = useMemo(() =>
    players.filter(p => memberships.some(m =>
      m.parent_id === p.parent_id &&
      (m.kid_name || '').toLowerCase().trim() === (p.kid_name || '').toLowerCase().trim()
    )).length
  , [players, memberships])

  // Active memberships whose expires_at falls within the next 30 days (soonest first).
  // Different metric from expiringSoon above, which counts sessions remaining.
  const expiringByDate = useMemo(() =>
    memberships
      .map(m => ({ ...m, _days: daysUntil(m.expires_at) }))
      .filter(m => m._days != null && m._days >= 0 && m._days <= 30)
      .sort((a, b) => a._days - b._days)
  , [memberships])

  const sessionsByDay = useMemo(() => {
    const counts = { 1:0, 3:0, 5:0, 6:0 }
    bookings.forEach(b => {
      const d = normDate(b.session_date)
      if (!d) return
      const day = new Date(d + 'T12:00:00').getDay()
      if (day in counts) counts[day]++
    })
    return [
      { day: 'Mon', sessions: counts[1] },
      { day: 'Wed', sessions: counts[3] },
      { day: 'Fri', sessions: counts[5] },
      { day: 'Sat', sessions: counts[6] },
    ]
  }, [bookings])

  const pkgDist = useMemo(() =>
    Object.entries(PACK_INFO).map(([name, info]) => ({
      name,
      count: memberships.filter(m => m.package_name === name).length,
      color: info.color,
    }))
  , [memberships])

  const playersWithMembership = useMemo(() =>
    players.map(player => {
      const m = memberships.find(
        mem => mem.parent_id === player.parent_id &&
          mem.kid_name?.toLowerCase().trim() === player.kid_name?.toLowerCase().trim()
      )
      return { ...player, membership: m || null }
    }).filter(p => p.membership)
  , [players, memberships])

  if (loading) return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'center', minHeight:300 }}>
      <div style={{ fontFamily:'var(--font-display)', fontStyle:'italic', fontSize:18, color:'var(--muted)' }}>Loading...</div>
    </div>
  )

  return (
    <div className="fade-in">
      <PageHeader eyebrow="Torque Performance" title="Command Center" subtitle="Academy operations overview" />

      {/* ── Check-ins de Hoy ── */}
      <Card style={{ marginBottom:24 }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:16, flexWrap:'wrap', gap:8 }}>
          <div>
            <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:16 }}>Today's Check-ins</div>
            <div style={{ fontSize:12, color:'var(--text3)', marginTop:2 }}>
              {new Date().toLocaleDateString('en-US', { weekday:'long', day:'numeric', month:'long' })}
            </div>
          </div>
          <Badge color={todayCheckins.length > 0 ? 'green' : 'default'}>{todayCheckins.length} check-ins</Badge>
        </div>

        {todayCheckins.length === 0 ? (
          <div style={{ textAlign:'center', padding:'24px 0', color:'var(--muted)', fontSize:13 }}>
            No check-ins recorded today
          </div>
        ) : (
          <div style={{ overflowX:'auto' }}>
            <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
              <thead>
                <tr style={{ borderBottom:'1px solid var(--border)' }}>
                  {['Player','Parent','Time','Sessions left','Package'].map(h => (
                    <th key={h} style={{ textAlign:'left', padding:'6px 10px', fontSize:11, fontFamily:'var(--font-display)', fontWeight:700, letterSpacing:'0.08em', textTransform:'uppercase', color:'var(--text3)', whiteSpace:'nowrap' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {todayCheckins.map((c, i) => {
                  const profile = profiles.find(pr => pr.id === c.parent_id)
                  const pName = parentName(profile) || '—'
                  const membership = memberships.find(m =>
                    m.parent_id === c.parent_id &&
                    m.kid_name?.toLowerCase().trim() === c.kid_name?.toLowerCase().trim()
                  )
                  const time = new Date(c.checked_in_at).toLocaleTimeString('en-US', { hour:'2-digit', minute:'2-digit', hour12:true })
                  const remaining = c.sessions_remaining_after
                  return (
                    <tr key={c.id || i} style={{ borderBottom:'1px solid var(--border)', background: i % 2 === 0 ? 'transparent' : 'rgba(13,27,42,0.015)' }}>
                      <td style={{ padding:'10px 10px', fontWeight:600, whiteSpace:'nowrap' }}>
                        <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                          <div style={{ width:28, height:28, borderRadius:'50%', background:'var(--navy4)', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'var(--font-display)', fontWeight:700, fontSize:12, color:'var(--text)', flexShrink:0 }}>
                            {(c.kid_name||'?')[0].toUpperCase()}
                          </div>
                          {c.kid_name}
                        </div>
                      </td>
                      <td style={{ padding:'10px 10px', color:'var(--text2)', whiteSpace:'nowrap' }}>{pName}</td>
                      <td style={{ padding:'10px 10px', fontFamily:'var(--font-mono)', fontSize:12, color:'var(--text2)', whiteSpace:'nowrap' }}>{time}</td>
                      <td style={{ padding:'10px 10px', whiteSpace:'nowrap' }}>
                        <span style={{ fontFamily:'var(--font-display)', fontWeight:700, fontSize:15, color: remaining <= 0 ? '#ff4466' : remaining <= 2 ? 'var(--amber)' : 'var(--green2)' }}>
                          {remaining}
                        </span>
                      </td>
                      <td style={{ padding:'10px 10px', whiteSpace:'nowrap' }}>
                        {membership ? (
                          <span style={{ fontSize:11, color: PACK_INFO[membership.package_name]?.color || 'var(--text3)', fontFamily:'var(--font-display)', fontWeight:700 }}>
                            {membership.package_name}
                          </span>
                        ) : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* KPIs — vibrant color blocks */}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(150px, 1fr))', gap:'var(--space-4)', marginBottom:'var(--space-8)' }}>
        <StatCard label="Paying Families"   value={paying ? paying.payingFamilies : '…'} sub={paying ? `${paying.payingPlayers} players paid last 31 days` : 'checking Stripe'} icon="✅" block={VIBRANT.green} />
        <StatCard label="Paid Last 31 Days" value={paying ? `$${paying.membershipRevenue31d.toLocaleString()}` : '…'} sub="memberships, from Stripe" icon="💵" block={VIBRANT.purple} />
        <StatCard label="New Families"      value={paying ? (paying.newFamilies30d ?? '–') : '…'} sub="first package, last 30 days" icon="🆕" block={VIBRANT.blue} />
        <StatCard label="Canceled"          value={paying ? (paying.canceledFamilies30d ?? '–') : '…'} sub="families who left, last 30 days" icon="👋" block={{ bg: "#334155", fg: "#FFFFFF" }} />
        <StatCard label="Active Players"    value={activeMembers}                   sub="active in the app"  icon="⚾" block={VIBRANT.teal || VIBRANT.green} />
        <StatCard label="Today's Check-ins" value={todayCheckins.length}            sub="so far today"        icon="✅" block={VIBRANT.blue} />
        <StatCard label="Est. Monthly"      value={`$${monthlyRevenue.toLocaleString()}`} sub="list price of active" icon="💰" block={VIBRANT.red} />
        <StatCard label="Low Sessions"      value={expiringSoon}                    sub="≤ 2 sessions left"   icon="⚠️" block={VIBRANT.amber} />
        <StatCard label="Expiring ≤30 Days" value={expiringByDate.length}           sub="by expiry date"      icon="⏳" block={VIBRANT.orange} />
      </div>

      {/* Expiring Soon (by date) — renewals at risk in the next 30 days */}
      {expiringByDate.length > 0 && (
        <Card style={{ marginBottom:24 }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:14, flexWrap:'wrap', gap:8 }}>
            <div>
              <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:16 }}>Expiring Soon (by date)</div>
              <div style={{ fontSize:12, color:'var(--text3)', marginTop:2 }}>
                Memberships whose expiry date is within 30 days — soonest first
              </div>
            </div>
            <Badge color="amber">{expiringByDate.length} at risk</Badge>
          </div>
          <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
            {expiringByDate.map(m => {
              const profile = profiles.find(pr => pr.id === m.parent_id)
              const pName = parentName(profile)
              const color = expiryColor(m._days)
              const expDate = new Date(normDate(m.expires_at) + 'T00:00:00')
                .toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' })
              return (
                <div key={m.id} style={{ display:'flex', alignItems:'center', gap:12, padding:'10px 14px', background:'rgba(13,27,42,0.03)', border:`1px solid ${color}33`, borderRadius:8, flexWrap:'wrap' }}>
                  <div style={{ width:8, height:8, borderRadius:'50%', background:color, flexShrink:0 }} />
                  <span style={{ fontSize:13, fontWeight:600 }}>{m.kid_name}</span>
                  {pName && <span style={{ fontSize:12, color:'var(--muted)' }}>· {pName}</span>}
                  <span style={{ fontSize:11, color: PACK_INFO[m.package_name]?.color || 'var(--text3)', fontFamily:'var(--font-display)', fontWeight:700 }}>
                    {m.package_name}
                  </span>
                  <span style={{ marginLeft:'auto', fontSize:12, color:'var(--muted)' }}>{expDate}</span>
                  <span style={{ fontSize:12, fontWeight:700, color, minWidth:110, textAlign:'right' }}>
                    {expiryLabel(m._days)}
                  </span>
                </div>
              )
            })}
          </div>
        </Card>
      )}

      {/* Charts — real Supabase data */}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(300px, 1fr))', gap:'var(--space-4)', marginBottom:'var(--space-8)' }}>
        {/* Weekly Check-ins — real: count from checkins table, last 7 days */}
        <Card>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'var(--space-5)' }}>
            <div>
              <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:16 }}>Weekly Check-ins</div>
              <div style={{ fontSize:12, color:'var(--text3)' }}>Check-ins per day · last 7 days</div>
            </div>
            <Badge color="blue">{weeklyCheckins.reduce((s,d)=>s+d.checkins,0)} total</Badge>
          </div>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={weeklyCheckins} margin={{ top:4, right:4, left:-14, bottom:0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(13,27,42,0.07)" vertical={false} />
              <XAxis dataKey="day" tick={{ fill:'#5A6B84', fontSize:11 }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fill:'#97A3B4', fontSize:10 }} axisLine={false} tickLine={false} allowDecimals={false} />
              <Tooltip content={<CT />} cursor={{ fill:'rgba(13,27,42,0.04)' }} />
              <Bar dataKey="checkins" fill={VIBRANT.blue.bg} radius={[6,6,0,0]} name="check-ins" />
            </BarChart>
          </ResponsiveContainer>
        </Card>

        {/* Members by Package — real: memberships grouped by package */}
        <Card>
          <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:16, marginBottom:2 }}>Members by Package</div>
          <div style={{ fontSize:12, color:'var(--text3)', marginBottom:'var(--space-4)' }}>Active memberships distribution</div>
          {memberships.length === 0 ? (
            <div style={{ textAlign:'center', padding:'40px 0', color:'var(--muted)', fontSize:13 }}>No active memberships yet</div>
          ) : (
            <div style={{ display:'flex', alignItems:'center', gap:'var(--space-4)', flexWrap:'wrap' }}>
              <ResponsiveContainer width={180} height={180}>
                <PieChart>
                  <Pie data={pkgDist.filter(p=>p.count>0)} dataKey="count" nameKey="name" cx="50%" cy="50%"
                       innerRadius={52} outerRadius={82} paddingAngle={2} stroke="none">
                    {pkgDist.filter(p=>p.count>0).map(p => <Cell key={p.name} fill={PKG_VIBRANT[p.name] || p.color} />)}
                  </Pie>
                  <Tooltip content={<CT />} />
                </PieChart>
              </ResponsiveContainer>
              <div style={{ display:'flex', flexDirection:'column', gap:'var(--space-2)', flex:1, minWidth:120 }}>
                {pkgDist.map(pkg => (
                  <div key={pkg.name} style={{ display:'flex', alignItems:'center', gap:8, fontSize:13 }}>
                    <div style={{ width:10, height:10, borderRadius:3, background:PKG_VIBRANT[pkg.name] || pkg.color, flexShrink:0 }} />
                    <span style={{ color:'var(--text2)' }}>{pkg.name}</span>
                    <span style={{ marginLeft:'auto', fontFamily:'var(--font-mono)', fontWeight:600, color:'var(--text)' }}>{pkg.count}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>

      {/* Today's Bookings */}
      {todayBookings.length > 0 && (
        <Card style={{ marginBottom:14 }}>
          <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:15, marginBottom:16 }}>
            Today's Sessions — {new Date().toLocaleDateString('en-US',{weekday:'long',day:'numeric',month:'long'})}
          </div>
          <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
            {todayBookings
              .sort((a,b) => (a.session_time||'').localeCompare(b.session_time||''))
              .map(b => {
                const profile = profiles.find(pr => pr.id === b.parent_id)
                const pName = parentName(profile)
                const typeColor = TYPE_COLORS[b.session_type] || 'var(--green2)'
                return (
                  <div key={b.id} style={{ display:'flex', alignItems:'center', gap:12, padding:'10px 14px', background:'rgba(13,27,42,0.03)', border:'1px solid var(--border)', borderRadius:8 }}>
                    <div style={{ width:8, height:8, borderRadius:'50%', background:typeColor, flexShrink:0 }} />
                    <span style={{ fontFamily:'var(--font-mono)', fontSize:13, fontWeight:600, color:'var(--text)', minWidth:70 }}>{b.session_time}</span>
                    <span style={{ fontSize:13, fontWeight:500 }}>{b.kid_name}</span>
                    {pName && <span style={{ fontSize:12, color:'var(--muted)' }}>· {pName}</span>}
                    <span style={{ marginLeft:'auto', fontSize:11, color:typeColor, fontFamily:'var(--font-display)', fontStyle:'italic' }}>{b.session_type}</span>
                  </div>
                )
              })}
          </div>
        </Card>
      )}

      {/* Players — Sessions Remaining */}
      <Card>
        <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:15, marginBottom:16 }}>Players — Sessions Remaining</div>
        {playersWithMembership.length === 0 ? (
          <div style={{ textAlign:'center', padding:24, color:'var(--muted)', fontSize:13 }}>No players with active membership</div>
        ) : (
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(260px, 1fr))', gap:'8px 16px' }}>
            {playersWithMembership.map(player => {
              const m = player.membership
              const remaining = (m.sessions_total || 0) - (m.sessions_used || 0)
              const initials = (player.kid_name || '?').split(' ').map(n=>n[0]).join('').toUpperCase().slice(0,2)
              const color = remaining <= 0 ? 'var(--text3)' : remaining <= 2 ? 'var(--amber)' : 'var(--navy4)'
              const isLoading = manualCheckinLoading[player.id]
              return (
                <div key={player.id} style={{ display:'flex', alignItems:'center', gap:12, padding:'10px 0', borderBottom:'1px solid var(--border)' }}>
                  <Avatar initials={initials} size={32} color={color} />
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ fontSize:13, fontWeight:500, display:'flex', justifyContent:'space-between' }}>
                      <span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{player.kid_name}</span>
                      <span style={{ fontSize:12, flexShrink:0, marginLeft:8,
                        color: remaining <= 0 ? '#ff4466' : remaining <= 2 ? 'var(--amber)' : 'var(--green2)' }}>
                        {remaining} left
                      </span>
                    </div>
                    <div style={{ fontSize:10, color:'var(--muted)', marginBottom:4 }}>{m.package_name}</div>
                    <ProgressBar value={m.sessions_used||0} max={m.sessions_total||1}
                      color={remaining<=0?'var(--red)':remaining<=2?'var(--amber)':'var(--green)'} />
                  </div>
                  <div style={{ display:'flex', gap:4, flexShrink:0 }}>
                    <button
                      onClick={() => handleManualCheckin(player)}
                      disabled={isLoading || remaining <= 0}
                      title="Manual check-in"
                      style={{
                        padding:'5px 10px',
                        background: remaining <= 0 ? 'rgba(13,27,42,0.03)' : 'rgba(79,168,255,0.1)',
                        border: `1px solid ${remaining <= 0 ? 'var(--border)' : 'rgba(79,168,255,0.25)'}`,
                        borderRadius:6, color: remaining <= 0 ? 'var(--text3)' : '#4fa8ff',
                        fontSize:10, fontFamily:'var(--font-display)', fontWeight:700,
                        cursor: (isLoading || remaining <= 0) ? 'not-allowed' : 'pointer',
                        letterSpacing:'0.06em', textTransform:'uppercase',
                        opacity: isLoading ? 0.5 : 1,
                      }}
                    >
                      {isLoading ? '…' : <><Check size={10} style={{ display:'inline', marginRight:3 }} />In</>}
                    </button>
                    <button
                      onClick={() => setRenewalModal({ player, membership: m })}
                      title="Renew manually"
                      style={{
                        padding:'5px 10px',
                        background:'rgba(243,156,18,0.1)',
                        border:'1px solid rgba(243,156,18,0.3)',
                        borderRadius:6, color:'#f39c12',
                        fontSize:10, fontFamily:'var(--font-display)', fontWeight:700,
                        cursor:'pointer', letterSpacing:'0.06em', textTransform:'uppercase',
                      }}
                    >
                      ↺
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {/* Renewal modal */}
      {renewalModal && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.7)', zIndex:500, display:'flex', alignItems:'center', justifyContent:'center', padding:20 }}>
          <div style={{ background:'var(--navy3)', border:'1px solid var(--border)', borderRadius:16, padding:28, width:'100%', maxWidth:380 }}>
            <div style={{ fontFamily:'var(--font-display)', fontWeight:800, fontSize:17, marginBottom:4 }}>
              Renew manually
            </div>
            <div style={{ fontSize:13, color:'var(--text2)', marginBottom:4 }}>
              <strong>{renewalModal.player.kid_name}</strong> · {renewalModal.membership.package_name}
            </div>
            <div style={{ fontSize:12, color:'var(--muted)', marginBottom:20 }}>
              Sessions: {SESSIONS_BY_PACKAGE[renewalModal.membership.package_name] || renewalModal.membership.sessions_total} · sessions_used resets to 0
            </div>
            <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
              <button
                onClick={() => handleManualRenewal(false)}
                disabled={renewalLoading}
                style={{ padding:'12px 0', background:'rgba(34,197,110,0.1)', border:'1px solid rgba(34,197,110,0.3)', borderRadius:8, color:'var(--green2)', fontFamily:'var(--font-display)', fontWeight:700, fontSize:13, cursor:'pointer', letterSpacing:'0.05em', textTransform:'uppercase' }}
              >
                {renewalLoading ? 'Renewing…' : '↺ Renew 1 month (+30 days)'}
              </button>
              <button
                onClick={() => handleManualRenewal(true)}
                disabled={renewalLoading}
                style={{ padding:'12px 0', background:'rgba(243,156,18,0.08)', border:'1px solid rgba(243,156,18,0.3)', borderRadius:8, color:'#f39c12', fontFamily:'var(--font-display)', fontWeight:700, fontSize:13, cursor:'pointer', letterSpacing:'0.05em', textTransform:'uppercase' }}
              >
                {renewalLoading ? 'Renewing…' : '↺ Renew annual (+12 months)'}
              </button>
              <button
                onClick={() => setRenewalModal(null)}
                disabled={renewalLoading}
                style={{ padding:'10px 0', background:'transparent', border:'1px solid var(--border)', borderRadius:8, color:'var(--text3)', fontFamily:'var(--font-display)', fontWeight:600, fontSize:12, cursor:'pointer' }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast notification */}
      {toast && (
        <div className="fade-in" style={{
          position:'fixed', bottom:24, right:24, zIndex:999,
          background: toast.error ? 'var(--navy3)' : '#22C56E',
          border: toast.error ? '1px solid rgba(255,68,102,0.4)' : 'none',
          color:'#fff', borderRadius:10, padding:'12px 20px',
          fontFamily:'var(--font-display)', fontWeight:700, fontSize:14,
          display:'flex', alignItems:'center', gap:10,
          boxShadow:'0 8px 32px rgba(0,0,0,0.4)', maxWidth:340,
        }}>
          {toast.error ? (
            <span style={{ color:'#ff6b6b' }}>⚠ {toast.error}</span>
          ) : (
            <><Check size={16} /> {toast.kidName} checked in — {toast.remaining} sessions remaining</>
          )}
        </div>
      )}
    </div>
  )
}
