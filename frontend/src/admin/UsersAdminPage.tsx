import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { ROLE_PRIORITY } from '../auth/roles'

// Grantable roles = the canonical priority list (housekeeping stays grantable as before).
const ROLES = ROLE_PRIORITY as readonly string[]
// WS-6 21a/21b: packer specializations (mirrors services/skills.ts SKILLS). sealing/cartoning gate.
const SKILLS = ['batch_coding','stickering','manual_fill','machine_fill'] as const
type U = { id: string; email: string; notifyEmail: string; displayName: string; roles: string[]; skills: string[]; isActive: boolean; joinedOn: string | null; leftOn: string | null; loginCode: string | null; hasPin: boolean }
type Msg = { ok: boolean; text: string }

export default function UsersAdminPage() {
  const { user } = useAuth()
  const [users, setUsers] = useState<U[]>([])
  const [msg, setMsg] = useState<Msg | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<string[]>([])
  const [editingSkills, setEditingSkills] = useState<string | null>(null)
  const [skillDraft, setSkillDraft] = useState<string[]>([])
  const [pwFor, setPwFor] = useState<string | null>(null)
  const [pwDraft, setPwDraft] = useState('')
  const [codeFor, setCodeFor] = useState<string | null>(null)
  const [codeDraft, setCodeDraft] = useState('')
  const [pinFor, setPinFor] = useState<string | null>(null)
  const [pinDraft, setPinDraft] = useState('')
  const [emailFor, setEmailFor] = useState<string | null>(null)
  const [emailDraft, setEmailDraft] = useState('')
  const [form, setForm] = useState({ email: '', displayName: '', password: '', roles: [] as string[], joinedOn: '' })
  const [empFor, setEmpFor] = useState<string | null>(null)
  const [empDraft, setEmpDraft] = useState({ joinedOn: '', leftOn: '' })

  const load = async () => {
    try { setUsers(await apiGet<U[]>('/users')) }
    catch { setMsg({ ok: false, text: 'Could not load users — is the backend running on the latest code?' }) }
  }
  useEffect(() => { load() }, [])

  const toggle = (list: string[], r: string) => list.includes(r) ? list.filter(x => x !== r) : [...list, r]

  // Run a mutation with unified feedback: in-flight lock, success/error banner, list refresh.
  const run = async (fn: () => Promise<unknown>, okText: string, errText: string) => {
    setBusy(true); setMsg(null)
    try { await fn(); setMsg({ ok: true, text: okText }); await load(); return true }
    catch { setMsg({ ok: false, text: errText }); return false }
    finally { setBusy(false) }
  }

  const create = async () => {
    if (form.password.length < 6) return setMsg({ ok: false, text: 'Password must be ≥6 characters' })
    if (!form.roles.length) return setMsg({ ok: false, text: 'Pick at least one role' })
    const ok = await run(() => apiPost('/users', form), `Created ${form.email}`,
      'Create failed — email may be taken, or Firebase Auth is unavailable (works in production).')
    if (ok) setForm({ email: '', displayName: '', password: '', roles: [], joinedOn: '' })
  }

  const saveEmployment = async (u: U) => {
    const ok = await run(() => apiPatch(`/users/${u.id}/employment`, {
      joinedOn: empDraft.joinedOn || null,
      leftOn: empDraft.leftOn || null,
    }), `Employment dates updated for ${u.displayName}`, 'Employment update failed')
    if (ok) setEmpFor(null)
  }

  const saveRoles = async (u: U) => {
    const ok = await run(() => apiPatch(`/users/${u.id}/roles`, { roles: draft }),
      `Roles updated for ${u.displayName}`,
      'Roles update failed — can’t remove your own Plant Manager role, or Firebase Auth is unavailable (works in production).')
    if (ok) setEditing(null)
  }

  const saveSkills = async (u: U) => {
    const ok = await run(() => apiPatch(`/users/${u.id}/skills`, { skills: skillDraft }),
      `Skills updated for ${u.displayName}`, 'Skills update failed — is the backend on the latest code?')
    if (ok) setEditingSkills(null)
  }

  const toggleActive = (u: U) => run(() => apiPatch(`/users/${u.id}/active`, { isActive: !u.isActive }),
    `${u.displayName} ${u.isActive ? 'deactivated' : 'activated'}`,
    'Status change failed — can’t deactivate yourself, or Firebase Auth is unavailable (works in production).')

  const saveNotifyEmail = async (u: U) => {
    const ok = await run(() => apiPatch(`/users/${u.id}/notify-email`, { notifyEmail: emailDraft.trim() }),
      `Notification email updated for ${u.displayName}`,
      'Update failed — check the address is a valid email.')
    if (ok) { setEmailFor(null); setEmailDraft('') }
  }

  const resetPw = async (u: U) => {
    if (pwDraft.length < 6) return setMsg({ ok: false, text: 'Password must be ≥6 characters' })
    const ok = await run(() => apiPatch(`/users/${u.id}/password`, { password: pwDraft }),
      `Password reset for ${u.displayName}`,
      'Password reset failed — Firebase Auth is unavailable (works in production).')
    if (ok) { setPwFor(null); setPwDraft('') }
  }

  // Login code: blank draft → backend auto-assigns a free code; a typed 4-digit code sets that exact one.
  const saveCode = async (u: U) => {
    if (codeDraft && !/^\d{4}$/.test(codeDraft)) return setMsg({ ok: false, text: 'Login code must be exactly 4 digits' })
    const ok = await run(() => apiPatch(`/users/${u.id}/login-code`, codeDraft ? { loginCode: codeDraft } : {}),
      `Login code updated for ${u.displayName}`,
      'Could not set the login code — that code may already be in use.')
    if (ok) { setCodeFor(null); setCodeDraft('') }
  }

  const savePin = async (u: U) => {
    if (!/^\d{4,8}$/.test(pinDraft)) return setMsg({ ok: false, text: 'PIN must be 4–8 digits' })
    const ok = await run(() => apiPatch(`/users/${u.id}/pin`, { pin: pinDraft }),
      `PIN set for ${u.displayName}`, 'Could not set the PIN — please try again.')
    if (ok) { setPinFor(null); setPinDraft('') }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Users &amp; Roles</h1>
      <a href="/admin" className="text-sm text-blue-600">← Admin</a>

      {msg && (
        <div className={`sticky top-2 z-10 rounded-lg p-2 text-sm shadow ${msg.ok ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
          {msg.text}
        </div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Create account</p>
        <input className="w-full border rounded p-2 text-sm" placeholder="email"
          value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" placeholder="name"
          value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" type="text" placeholder="initial password (≥6)"
          value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
        {/* Payroll prorates a partial month against this date, and falls back to the account's
            creation date when it's blank. A worker who has been on the floor for months but whose
            login is made today would then read as a mid-month joiner and be underpaid, with no
            error anywhere. Set it to when they actually started. */}
        <label className="block text-xs text-gray-500">
          Joining date — when they actually started, not today
          <input className="mt-1 w-full border rounded p-2 text-sm" type="date"
            value={form.joinedOn} onChange={e => setForm({ ...form, joinedOn: e.target.value })} />
        </label>
        <div className="flex flex-wrap gap-1">
          {ROLES.map(r => (
            <button key={r} type="button" onClick={() => setForm({ ...form, roles: toggle(form.roles, r) })}
              className={`text-xs rounded-full px-2 py-1 border ${form.roles.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
          ))}
        </div>
        <button onClick={create} disabled={busy}
          className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">{busy ? 'Working…' : 'Create'}</button>
      </div>

      <div className="space-y-2">
        {users.map(u => {
          const isSelf = u.email === user?.email
          return (
            <div key={u.id} className={`bg-white rounded-lg p-3 shadow-sm ${u.isActive ? '' : 'opacity-60'}`}>
              <div className="flex justify-between items-start gap-2">
                <div><p className="font-medium text-sm">{u.displayName}{isSelf && <span className="text-xs text-gray-400"> (you)</span>}</p><p className="text-xs text-gray-500">{u.email}</p></div>
                <div className="flex gap-1 shrink-0">
                  <button onClick={() => { setPwFor(pwFor === u.id ? null : u.id); setPwDraft(''); setMsg(null) }}
                    className="text-xs rounded px-2 py-1 border text-gray-600">reset pw</button>
                  <button onClick={() => toggleActive(u)} disabled={isSelf || busy}
                    className={`text-xs rounded px-2 py-1 border ${isSelf ? 'opacity-40' : ''}`}
                    title={isSelf ? 'You can’t deactivate yourself' : ''}>{u.isActive ? 'Deactivate' : 'Activate'}</button>
                </div>
              </div>

              {pwFor === u.id && (
                <div className="mt-2 flex gap-2">
                  <input className="flex-1 border rounded p-1.5 text-sm" type="text" placeholder="new password (≥6)"
                    value={pwDraft} onChange={e => setPwDraft(e.target.value)} />
                  <button onClick={() => resetPw(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1 disabled:opacity-40">Set</button>
                  <button onClick={() => { setPwFor(null); setPwDraft('') }} className="text-xs border rounded px-3 py-1">Cancel</button>
                </div>
              )}

              {/* Floor sign-in: 4-digit login code + PIN (the easy path alongside email+password).
                  The code path only works for a user once BOTH a code and a PIN are set. */}
              <div className="mt-2 border-t pt-2 space-y-2">
                <div className="flex items-center gap-2 flex-wrap text-xs">
                  <span className="text-gray-400">login code:</span>
                  <span className="font-mono font-semibold text-gray-800 tracking-widest">{u.loginCode || '—'}</span>
                  <button onClick={() => { setCodeFor(codeFor === u.id ? null : u.id); setCodeDraft(''); setPinFor(null); setMsg(null) }}
                    className="text-blue-600">{u.loginCode ? 'change' : 'assign'}</button>
                  <span className={`ml-2 rounded-full px-2 py-0.5 ${u.hasPin ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700'}`}>{u.hasPin ? 'PIN set' : 'no PIN'}</span>
                  <button onClick={() => { setPinFor(pinFor === u.id ? null : u.id); setPinDraft(''); setCodeFor(null); setMsg(null) }}
                    className="text-blue-600">{u.hasPin ? 'reset PIN' : 'set PIN'}</button>
                </div>
                {codeFor === u.id && (
                  <div className="flex gap-2 items-center">
                    <input className="w-28 border rounded p-1.5 text-sm tracking-widest text-center" inputMode="numeric" maxLength={4}
                      placeholder="auto" value={codeDraft} onChange={e => setCodeDraft(e.target.value.replace(/\D/g, '').slice(0, 4))} />
                    <button onClick={() => saveCode(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1 disabled:opacity-40">{codeDraft ? 'Set' : 'Random'}</button>
                    <button onClick={() => { setCodeFor(null); setCodeDraft('') }} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                )}
                {pinFor === u.id && (
                  <div className="flex gap-2 items-center">
                    <input className="w-32 border rounded p-1.5 text-sm tracking-widest text-center" type="text" inputMode="numeric" maxLength={8}
                      placeholder="4–8 digits" value={pinDraft} onChange={e => setPinDraft(e.target.value.replace(/\D/g, '').slice(0, 8))} />
                    <button onClick={() => savePin(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1 disabled:opacity-40">Set PIN</button>
                    <button onClick={() => { setPinFor(null); setPinDraft('') }} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                )}
              </div>

              {emailFor === u.id ? (
                <div className="mt-2 flex gap-2">
                  <input className="flex-1 border rounded p-1.5 text-sm" type="email" placeholder="notification email (blank = use login email)"
                    value={emailDraft} onChange={e => setEmailDraft(e.target.value)} />
                  <button onClick={() => saveNotifyEmail(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1 disabled:opacity-40">Save</button>
                  <button onClick={() => { setEmailFor(null); setEmailDraft('') }} className="text-xs border rounded px-3 py-1">Cancel</button>
                </div>
              ) : (
                <div className="mt-1 flex items-center gap-1 text-xs text-gray-500">
                  <span className="text-gray-400">notify:</span>
                  <span>{u.notifyEmail || <span className="italic text-gray-400">login email ({u.email})</span>}</span>
                  <button onClick={() => { setEmailFor(u.id); setEmailDraft(u.notifyEmail || ''); setMsg(null) }} className="text-blue-600 ml-1">edit</button>
                </div>
              )}

              {/* Employment window. joinedOn drives payroll proration and leftOn stops a departed
                  worker generating attendance days forever; blank joinedOn silently falls back to
                  the account's creation date, which underpays anyone whose login was made late. */}
              {empFor === u.id ? (
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <label className="text-xs text-gray-500">joined
                    <input className="block border rounded p-1.5 text-sm" type="date"
                      value={empDraft.joinedOn} onChange={e => setEmpDraft({ ...empDraft, joinedOn: e.target.value })} />
                  </label>
                  <label className="text-xs text-gray-500">left (blank = still employed)
                    <input className="block border rounded p-1.5 text-sm" type="date"
                      value={empDraft.leftOn} onChange={e => setEmpDraft({ ...empDraft, leftOn: e.target.value })} />
                  </label>
                  <button onClick={() => saveEmployment(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1.5 disabled:opacity-40">Save</button>
                  <button onClick={() => setEmpFor(null)} className="text-xs border rounded px-3 py-1.5">Cancel</button>
                </div>
              ) : (
                <div className="mt-1 flex items-center gap-1 text-xs text-gray-500">
                  <span className="text-gray-400">joined:</span>
                  <span className={u.joinedOn ? '' : 'italic text-amber-700'}>
                    {u.joinedOn ? String(u.joinedOn).slice(0, 10) : 'not set — payroll will assume the account creation date'}
                  </span>
                  {u.leftOn && <span className="text-gray-400">· left {String(u.leftOn).slice(0, 10)}</span>}
                  <button onClick={() => {
                    setEmpFor(u.id)
                    setEmpDraft({ joinedOn: u.joinedOn ? String(u.joinedOn).slice(0, 10) : '', leftOn: u.leftOn ? String(u.leftOn).slice(0, 10) : '' })
                    setMsg(null)
                  }} className="text-blue-600 ml-1">edit</button>
                </div>
              )}

              {editing === u.id ? (
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap gap-1">
                    {ROLES.map(r => (
                      <button key={r} type="button" onClick={() => setDraft(toggle(draft, r))}
                        className={`text-xs rounded-full px-2 py-1 border ${draft.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => saveRoles(u)} disabled={busy} className="text-xs bg-blue-600 text-white rounded px-3 py-1 disabled:opacity-40">{busy ? 'Saving…' : 'Save'}</button>
                    <button onClick={() => setEditing(null)} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1 items-center">
                  {u.roles.map(r => <span key={r} className="text-xs rounded-full px-2 py-0.5 bg-gray-100 text-gray-700">{r}</span>)}
                  <button onClick={() => { setEditing(u.id); setDraft(u.roles); setMsg(null) }} className="text-xs text-blue-600 ml-1">edit</button>
                </div>
              )}

              {editingSkills === u.id ? (
                <div className="mt-2 space-y-2 border-t pt-2">
                  <p className="text-[11px] text-gray-400">Skills (within-role affinity — optional)</p>
                  <div className="flex flex-wrap gap-1">
                    {SKILLS.map(s => (
                      <button key={s} type="button" onClick={() => setSkillDraft(toggle(skillDraft, s))}
                        className={`text-xs rounded-full px-2 py-1 border ${skillDraft.includes(s) ? 'bg-teal-600 text-white border-teal-600' : 'border-gray-300 text-gray-600'}`}>{s}</button>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => saveSkills(u)} disabled={busy} className="text-xs bg-teal-600 text-white rounded px-3 py-1 disabled:opacity-40">{busy ? 'Saving…' : 'Save skills'}</button>
                    <button onClick={() => setEditingSkills(null)} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="mt-1 flex flex-wrap gap-1 items-center">
                  <span className="text-[11px] text-gray-400 mr-1">skills:</span>
                  {(u.skills ?? []).length === 0 && <span className="text-xs text-gray-400">none</span>}
                  {(u.skills ?? []).map(s => <span key={s} className="text-xs rounded-full px-2 py-0.5 bg-teal-50 text-teal-700">{s}</span>)}
                  <button onClick={() => { setEditingSkills(u.id); setSkillDraft((u.skills ?? []).filter(s => (SKILLS as readonly string[]).includes(s))); setMsg(null) }} className="text-xs text-blue-600 ml-1">edit</button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
