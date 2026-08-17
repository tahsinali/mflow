import { useCallback, useEffect, useState } from 'react'
import { fetchEmployees, fetchEmployeeProfile, updateEmployeeProfile, updateEmployment, type EmployeeRow, type WageType } from './api'
import { fetchWages, type WageRow } from '../reports/api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const asDateInput = (v: string | null) => (v ? String(v).slice(0, 10) : '')

type Draft = {
  phone: string; address: string
  accountNumber: string; ifsc: string; holderName: string
  joinedOn: string; leftOn: string
  daily: boolean
}
const emptyDraft: Draft = { phone: '', address: '', accountNumber: '', ifsc: '', holderName: '', joinedOn: '', leftOn: '', daily: false }

// The employee master — plant-manager gated (design doc §1: it carries bank details and pay-driving
// fields, stricter than the general money gate). Users & Roles keeps access (email, roles, login
// code, PIN); this page owns the person: contact, bank, employment window, and pay type. Current
// rate is a read-only mirror of Worker Wages — edited there, not here.
export default function EmployeesPage() {
  const [rows, setRows] = useState<EmployeeRow[]>([])
  const [rates, setRates] = useState<Map<string, WageRow>>(new Map())
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [draftLoading, setDraftLoading] = useState(false)
  // True only once fetchEmployeeProfile has actually resolved for the row being edited. Save must
  // never fire while this is false — the draft is still `emptyDraft` (blank bank/phone/address), and
  // sending it would silently overwrite the worker's real bank details with empty strings.
  const [draftLoaded, setDraftLoaded] = useState(false)

  const load = useCallback(async () => {
    setErr(null)
    try {
      const [employees, wageRes] = await Promise.all([fetchEmployees(), fetchWages(thisMonth())])
      setRows(employees)
      setRates(new Map(wageRes.wages.map(w => [w.userId, w])))
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message)
        ? 'Employees is visible to the plant manager only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { setLoading(true); load() }, [load])

  const startEdit = async (row: EmployeeRow) => {
    setEditingId(row.id); setMsg(null); setDraftLoading(true); setDraftLoaded(false)
    setDraft({ ...emptyDraft, joinedOn: asDateInput(row.joinedOn), leftOn: asDateInput(row.leftOn), daily: row.wageType === 'daily' })
    try {
      const p = await fetchEmployeeProfile(row.id)
      setDraft({
        phone: p.phone, address: p.address,
        accountNumber: p.bank.accountNumber, ifsc: p.bank.ifsc, holderName: p.bank.holderName,
        joinedOn: asDateInput(p.joinedOn), leftOn: asDateInput(p.leftOn),
        daily: p.wageType === 'daily',
      })
      setDraftLoaded(true)
    } catch {
      // draftLoaded stays false — the form below renders a retry state instead of editable fields,
      // so Save can never fire against the blank placeholder draft set above.
      setDraftLoaded(false)
    } finally { setDraftLoading(false) }
  }
  const cancelEdit = () => { setEditingId(null); setDraft(emptyDraft); setDraftLoaded(false) }

  const save = async (row: EmployeeRow) => {
    if (!draftLoaded) return   // belt-and-braces: the Save button is not rendered in this state either
    setBusy(row.id)
    try {
      const wageType: WageType = draft.daily ? 'daily' : 'monthly'
      const nextJoined = draft.joinedOn || null
      const nextLeft = draft.leftOn || null
      await Promise.all([
        updateEmployeeProfile(row.id, {
          phone: draft.phone.trim() || null,
          address: draft.address.trim() || null,
          wageType,
          bank: { accountNumber: draft.accountNumber.trim(), ifsc: draft.ifsc.trim(), holderName: draft.holderName.trim() },
        }),
        updateEmployment(row.id, { joinedOn: nextJoined, leftOn: nextLeft }),
      ])
      setMsg({ ok: true, text: `Saved ${row.displayName}` })
      setEditingId(null); setDraft(emptyDraft)
      await load()
    } catch {
      setMsg({ ok: false, text: `Could not save ${row.displayName} — check the employment dates aren't inverted, and try again.` })
    } finally { setBusy(null) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-gray-900">Employees</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Employees</h1>

      {msg && (
        <div className={`sticky top-2 z-10 rounded-lg p-2 text-sm shadow ${msg.ok ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
          {msg.text}
        </div>
      )}

      <div className="bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100">
          <p className="text-sm font-medium text-gray-700">Roster</p>
          <p className="text-[11px] text-gray-400 mt-0.5">Contact, bank, employment window, and pay type. Rates are edited on Worker Wages.</p>
        </div>
        <div className="divide-y divide-gray-100">
          {rows.length === 0 && <p className="px-4 py-6 text-sm text-gray-400 text-center">No users yet.</p>}
          {rows.map(row => {
            const rate = rates.get(row.firebaseUid)
            const isEditing = editingId === row.id
            return (
              <div key={row.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className={`text-sm truncate ${row.isActive ? 'text-gray-800' : 'text-gray-400 line-through'}`}>{row.displayName}</p>
                    <div className="mt-0.5 flex flex-wrap gap-1 items-center">
                      {row.roles.map(r => <span key={r} className="text-[10px] rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">{r}</span>)}
                      <span className={`text-[10px] rounded-full px-2 py-0.5 ${row.wageType === 'daily' ? 'bg-teal-50 text-teal-700' : 'bg-gray-100 text-gray-600'}`}>
                        {row.wageType === 'daily' ? 'Daily wage' : 'Monthly'}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-gray-400">
                      {row.phone || <span className="italic">no phone on file</span>}
                      {' · '}
                      joined {row.joinedOn ? asDateInput(row.joinedOn) : <span className="italic text-amber-700">not set</span>}
                      {row.leftOn && ` · left ${asDateInput(row.leftOn)}`}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-xs font-medium tabular-nums text-gray-800">
                      {row.wageType === 'daily' ? (
                        // WorkerWage has no dailyRate field yet (Phase 3) — whatever `monthlyWage` a
                        // stale/leftover row carries is not a real daily figure. Showing it with a
                        // "/mo" suffix would be actively wrong, not just outdated, so show neither.
                        <span className="text-gray-400 font-normal italic">rate not tracked yet</span>
                      ) : rate ? (
                        `${rupees(rate.monthlyWage ?? 0)}/mo`
                      ) : (
                        <span className="text-gray-400 font-normal italic">no rate</span>
                      )}
                    </p>
                    {!isEditing && (
                      <button onClick={() => startEdit(row)} disabled={busy === row.id}
                        className="mt-1 text-xs rounded-lg px-3 py-1 border border-gray-200 text-gray-600 disabled:opacity-40">Edit</button>
                    )}
                  </div>
                </div>

                {isEditing && (
                  <div className="mt-3 border-t border-gray-100 pt-3 space-y-2">
                    {draftLoading ? (
                      <p className="text-xs text-gray-400">Loading full profile…</p>
                    ) : !draftLoaded ? (
                      // The profile fetch failed. Do NOT show the (blank) draft fields — that's the
                      // shape of the data-loss bug this guards against: a blank bank/phone/address
                      // field next to a live Save button. Retry or back out instead.
                      <div className="space-y-2">
                        <p className="text-xs text-red-600">
                          Could not load {row.displayName}’s full profile — editing is disabled so a failed
                          load can’t overwrite their real bank/contact details with blanks.
                        </p>
                        <div className="flex gap-2">
                          <button onClick={() => startEdit(row)} className="text-xs border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600">Retry</button>
                          <button onClick={cancelEdit} className="text-xs border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600">Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-[11px] text-gray-500">Phone
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="tel"
                              value={draft.phone} onChange={e => setDraft({ ...draft, phone: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500">Address
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm"
                              value={draft.address} onChange={e => setDraft({ ...draft, address: e.target.value })} />
                          </label>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <label className="text-[11px] text-gray-500">Account number
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm"
                              value={draft.accountNumber} onChange={e => setDraft({ ...draft, accountNumber: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500">IFSC
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm uppercase"
                              value={draft.ifsc} onChange={e => setDraft({ ...draft, ifsc: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500">Account holder
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm"
                              value={draft.holderName} onChange={e => setDraft({ ...draft, holderName: e.target.value })} />
                          </label>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-[11px] text-gray-500">Joined
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="date"
                              value={draft.joinedOn} onChange={e => setDraft({ ...draft, joinedOn: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500">Left (blank = still employed)
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="date"
                              value={draft.leftOn} onChange={e => setDraft({ ...draft, leftOn: e.target.value })} />
                          </label>
                        </div>

                        <label className="flex items-center gap-2 text-xs text-gray-600">
                          <input type="checkbox" checked={draft.daily} onChange={e => setDraft({ ...draft, daily: e.target.checked })} />
                          Daily wage (unchecked = monthly)
                        </label>

                        <div className="flex gap-2 pt-1">
                          <button onClick={() => save(row)} disabled={busy === row.id}
                            className="text-xs bg-gray-900 text-white rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
                            {busy === row.id ? 'Saving…' : 'Save'}</button>
                          <button onClick={cancelEdit} className="text-xs border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600">Cancel</button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
