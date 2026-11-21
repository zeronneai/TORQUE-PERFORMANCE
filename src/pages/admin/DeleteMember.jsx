import React, { useState, useEffect } from 'react'
import { useSession } from '@clerk/clerk-react'
import { AlertTriangle } from 'lucide-react'
import { Modal } from '../../components/UI'
import { API_BASE } from '../../lib/apiBase'

// Admin > Families > Delete member. Shows exactly what will be removed (preview from the
// server), then requires typing the parent's name. The server cancels live Stripe
// subscriptions, deletes the family's data and their login (api/_member-delete.js).
const money = (c) => `$${((c || 0) / 100).toFixed(2)}`

export default function DeleteMember({ parentId, onClose, onDeleted }) {
  const { session } = useSession()
  const [p, setP] = useState(null)
  const [err, setErr] = useState(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)

  async function call(body) {
    const token = await session?.getToken()
    const res = await fetch(`${API_BASE}/api/admin`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'member_delete', parentId, ...body }),
    })
    const d = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(d.error || 'Request failed')
    return d
  }
  useEffect(() => { if (session && parentId) call({ preview: true }).then(d => setP(d.preview)).catch(e => setErr(e.message)) }, [session, parentId])

  const confirmWord = p ? (p.name || p.emails[0] || '') : ''
  const ok = confirmWord && typed.trim().toLowerCase() === confirmWord.trim().toLowerCase()

  async function go() {
    setBusy(true); setErr(null)
    try { await call({ confirmName: typed }); onDeleted() }
    catch (e) { setErr(e.message); setBusy(false) }
  }

  const box = { background: 'var(--navy4)', borderRadius: 8, padding: '10px 12px', fontSize: 13, lineHeight: 1.6 }
  return (
    <Modal open onClose={() => !busy && onClose()} title="Delete member" width={460}>
      {!p && !err && <div style={{ color: 'var(--text2)', padding: '10px 0' }}>Checking this account and Stripe...</div>}
      {p && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', gap: 10, padding: 12, borderRadius: 8, background: 'var(--red-soft)', color: '#E63946', fontSize: 13, lineHeight: 1.5 }}>
            <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>This permanently deletes <b>{p.name || p.emails[0]}</b> and cannot be undone. They can sign up again from scratch with the same email.</span>
          </div>
          <div style={box}>
            <div><b>Email:</b> {p.emails.join(', ') || 'none'}</div>
            <div><b>Players:</b> {p.kids.join(', ') || 'none'}</div>
            {p.memberships.length > 0 && <div><b>Packages:</b> {p.memberships.map(m => `${m.kid} ${m.package} (${m.status})`).join(', ')}</div>}
            {p.teams.length > 0 && <div><b>Torque Team:</b> {p.teams.map(t => `${t.kid} (${t.status})`).join(', ')}</div>}
            <div><b>Login:</b> {p.hasLogin ? 'will be deleted' : 'already gone'}</div>
          </div>
          <div style={box}>
            <b>Stripe:</b>{' '}
            {p.subscriptions.length
              ? <>{p.subscriptions.length} live subscription{p.subscriptions.length > 1 ? 's' : ''} will be canceled now, no more charges ({p.subscriptions.map(s => `${money(s.amount)}/${s.interval || 'period'}`).join(', ')}). No refunds are made.</>
              : 'no live subscriptions, nothing to cancel.'}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text2)' }}>Kept for your records: shop orders, camp registrations and cancellation feedback. Payment history stays in Stripe.</div>
          <div>
            <label style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--text2)' }}>Type <span style={{ color: 'var(--text)' }}>{confirmWord}</span> to confirm</label>
            <input value={typed} onChange={e => setTyped(e.target.value)} style={{ width: '100%', margin: '6px 0 0' }} autoFocus />
          </div>
          {err && <div style={{ color: '#E63946', fontSize: 13 }}>{err}</div>}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button type="button" onClick={onClose} disabled={busy} style={{ padding: '10px 18px', background: 'transparent', border: '1px solid var(--border2)', borderRadius: 8, color: 'var(--text2)', cursor: 'pointer', fontSize: 13 }}>Cancel</button>
            <button onClick={go} disabled={!ok || busy} style={{ padding: '10px 18px', background: '#E63946', border: 'none', borderRadius: 8, color: '#fff', fontWeight: 700, fontSize: 13, cursor: ok && !busy ? 'pointer' : 'not-allowed', opacity: ok && !busy ? 1 : 0.5 }}>
              {busy ? 'Deleting...' : 'Delete permanently'}
            </button>
          </div>
        </div>
      )}
      {!p && err && <div style={{ color: '#E63946', fontSize: 13 }}>{err}</div>}
    </Modal>
  )
}
