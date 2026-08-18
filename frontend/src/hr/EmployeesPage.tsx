import { useCallback, useEffect, useState } from 'react'
import { fetchEmployees, fetchEmployeeProfile, updateEmployeeProfile, updateEmployment, type EmployeeRow, type WageType } from './api'
import { fetchWages, addWage, type WageRow } from '../reports/api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const asDateInput = (v: string | null) => (v ? String(v).slice(0, 10) : '')
// Minutes-since-midnight ↔ "HH:MM" for the shift-start <input type="time">.
const minutesToClock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const clockToMinutes = (v: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(v)
  if (!match) return null
  const h = Number(match[1]), m = Number(match[2])
  return h >= 0 && h < 24 && m >= 0 && m < 60 ? h * 60 + m : null
}

type Draft = {
  phone: string; address: string
  accountNumber: string; ifsc: string; holderName: string
  joinedOn: string; leftOn: string
  daily: boolean
  // Rate book, folded in from the retired Wages page (design doc §2 predates the employee master;
  // now that both live here, there's no reason to make a plant manager visit a second page to set
  // what someone earns). `effectiveMonth` defaults to the current month but can be pushed forward —
  // "starting next month, Ravi earns ₹X" — never backward: rewriting an ALREADY-ELAPSED month's rate
  // is exactly the history-rewrite footgun the rate book was redesigned to prevent, and future-dating
  // doesn't need to reopen that.
  rate: string; dailyHours: string; effectiveMonth: string
  // "HH:MM", or '' — this worker's fixed shift start (fixed per person, no rotation). Blank means
  // no fixed shift assigned; late-arrival detection falls back to the org-wide shift window.
  shiftStart: string
}
const emptyDraft: Draft = {
  phone: '', address: '', accountNumber: '', ifsc: '', holderName: '', joinedOn: '', leftOn: '', daily: false,
  rate: '', dailyHours: '8', effectiveMonth: thisMonth(), shiftStart: '',
}

// The employee master — plant-manager gated (design doc §1: it carries bank details and pay-driving
// fields, stricter than the general money gate). Users & Roles keeps access (email, roles, login
// code, PIN). This page owns everything about the person AS an employee: contact, bank, employment
// window, pay type, AND the rate itself — the standalone Wages page was retired once this page could
// hold the whole record; a plant manager should not need two pages to answer "what does this person
// earn." Rate-editing here is deliberately NOT open to `accountant` (unlike the old Wages page),
// matching this page's existing stricter gate.
export default function EmployeesPage() {
  const [rows, setRows] = useState<EmployeeRow[]>([])
  const [rates, setRates] = useState<Map<string, WageRow>>(new Map())
  const [pool, setPool] = useState(0)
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
      setPool(wageRes.pool)
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message)
        ? 'Employees is visible to the plant manager only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { setLoading(true); load() }, [load])

  const startEdit = async (row: EmployeeRow) => {
    setEditingId(row.id); setMsg(null); setDraftLoading(true); setDraftLoaded(false)
    const rate = rates.get(row.firebaseUid)
    const daily = row.wageType === 'daily'
    setDraft({
      ...emptyDraft,
      joinedOn: asDateInput(row.joinedOn), leftOn: asDateInput(row.leftOn), daily,
      // Prefill from whichever field the worker's CURRENT type actually reads — never the other
      // field. A worker just flipped to daily still carrying only an old `monthlyWage` row has
      // no real daily figure to show; showing that stale monthly number in the "daily rate ₹" box
      // would look like a real answer and isn't one — leave it blank so it has to be typed in.
      rate: rate ? String(daily ? (rate.dailyRate ?? '') : (rate.monthlyWage ?? '')) : '',
      dailyHours: String(rate?.dailyHours ?? 8),
      shiftStart: rate?.shiftStart != null ? minutesToClock(rate.shiftStart) : '',
    })
    try {
      const p = await fetchEmployeeProfile(row.id)
      setDraft(d => ({
        ...d,
        phone: p.phone, address: p.address,
        accountNumber: p.bank.accountNumber, ifsc: p.bank.ifsc, holderName: p.bank.holderName,
        joinedOn: asDateInput(p.joinedOn), leftOn: asDateInput(p.leftOn),
        daily: p.wageType === 'daily',
      }))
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
      const writes: Promise<unknown>[] = [
        updateEmployeeProfile(row.id, {
          phone: draft.phone.trim() || null,
          address: draft.address.trim() || null,
          wageType,
          bank: { accountNumber: draft.accountNumber.trim(), ifsc: draft.ifsc.trim(), holderName: draft.holderName.trim() },
        }),
        updateEmployment(row.id, { joinedOn: nextJoined, leftOn: nextLeft }),
      ]
      // Only touch the rate book if a rate was actually entered — leaving it blank saves everything
      // else (contact, bank, employment, pay type) without forcing a rate to be typed in right now.
      const rateNum = draft.rate.trim() === '' ? null : Number(draft.rate)
      if (rateNum != null) {
        if (!Number.isFinite(rateNum) || rateNum < 0) throw new Error('invalid_rate')
        const hours = Number(draft.dailyHours) || 8
        // Blank clears shift start back to the org-wide default; a filled box sets it. Both go on
        // the SAME wage-row write — shift start lives on WorkerWage, right next to dailyHours.
        let shiftStartMin: number | null = null
        if (draft.shiftStart.trim() !== '') {
          shiftStartMin = clockToMinutes(draft.shiftStart)
          if (shiftStartMin == null) throw new Error('invalid_shift_start')
        }
        writes.push(addWage(
          row.firebaseUid,
          draft.daily ? { dailyRate: rateNum } : { monthlyWage: rateNum },
          draft.effectiveMonth || thisMonth(),
          hours,
          shiftStartMin,
        ))
      }
      await Promise.all(writes)
      setMsg({ ok: true, text: `Saved ${row.displayName}` })
      setEditingId(null); setDraft(emptyDraft)
      await load()
    } catch {
      setMsg({ ok: false, text: `Could not save ${row.displayName} — check the employment dates aren't inverted, the rate and shift start are valid, and try again.` })
    } finally { setBusy(null) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-gray-900">Employees</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  // "No rate on file" = genuinely never had one, employed or not — a real gap, not a monthly
  // re-confirmation nag. `rates` already resolves each worker's LATEST effective row regardless of
  // month, so this list is stable across the whole month, not something that needs refreshing.
  const noRate = rows.filter(r => r.joinedOn && !r.leftOn && !rates.has(r.firebaseUid))

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Employees</h1>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-[11px] text-gray-400 leading-tight">Active labour pool for {thisMonth()}</p>
        <p className="text-lg font-semibold tabular-nums text-gray-900">{rupees(pool)}</p>
      </div>

      {noRate.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <p className="text-xs font-medium text-amber-900">
            {noRate.length} employee{noRate.length > 1 ? 's have' : ' has'} no rate on file
          </p>
          <p className="text-[11px] text-amber-800 mt-0.5">
            {noRate.map(m => m.displayName).join(', ')} — they cannot be paid until a rate is set.
          </p>
        </div>
      )}

      {msg && (
        <div className={`sticky top-2 z-10 rounded-lg p-2 text-sm shadow ${msg.ok ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
          {msg.text}
        </div>
      )}

      <div className="bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100">
          <p className="text-sm font-medium text-gray-700">Roster</p>
          <p className="text-[11px] text-gray-400 mt-0.5">Contact, bank, employment window, pay type, and rate — all in one place.</p>
        </div>
        <div className="divide-y divide-gray-100">
          {rows.length === 0 && <p className="px-4 py-6 text-sm text-gray-400 text-center">No users yet.</p>}
          {rows.map(row => {
            const rate = rates.get(row.firebaseUid)
            const isEditing = editingId === row.id
            const daily = row.wageType === 'daily'
            return (
              <div key={row.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className={`text-sm truncate ${row.isActive ? 'text-gray-800' : 'text-gray-400 line-through'}`}>{row.displayName}</p>
                    <div className="mt-0.5 flex flex-wrap gap-1 items-center">
                      {row.roles.map(r => <span key={r} className="text-[10px] rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">{r}</span>)}
                      <span className={`text-[10px] rounded-full px-2 py-0.5 ${daily ? 'bg-teal-50 text-teal-700' : 'bg-gray-100 text-gray-600'}`}>
                        {daily ? 'Daily wage' : 'Monthly'}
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
                      {daily ? (
                        rate?.dailyRate != null
                          ? `${rupees(rate.dailyRate)}/day`
                          : <span className="text-gray-400 font-normal italic">no rate</span>
                      ) : (
                        rate?.monthlyWage != null
                          ? `${rupees(rate.monthlyWage)}/mo`
                          : <span className="text-gray-400 font-normal italic">no rate</span>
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

                        {/* The rate book, folded in from the old Wages page. Blank rate = don't touch the
                            rate book this save; a number here always upserts a row for `effectiveMonth`
                            (never rewrites an older, already-elapsed month). Shift start rides the same
                            row — it's a fixed per-person time, no rotation, so it lives right next to
                            the hours it bounds. */}
                        <div className="grid grid-cols-3 gap-2 items-end rounded-lg bg-gray-50 p-2">
                          <label className="text-[11px] text-gray-500">{draft.daily ? 'Daily rate ₹' : 'Monthly wage ₹'}
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" min="0"
                              placeholder="0" value={draft.rate} onChange={e => setDraft({ ...draft, rate: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500" title="Standard shift length — the basis for the overtime hourly rate">
                            Daily hours
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" step="0.5" min="1" max="24"
                              value={draft.dailyHours} onChange={e => setDraft({ ...draft, dailyHours: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500" title="Applies from this month onward — never rewrites a month that's already elapsed">
                            Effective from
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="month" min={thisMonth()}
                              value={draft.effectiveMonth} onChange={e => setDraft({ ...draft, effectiveMonth: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500 col-span-3" title="Fixed shift start time — used for late-arrival detection. Blank = use the mill's default shift window">
                            Shift start (blank = mill default)
                            <input className="mt-0.5 w-40 border border-gray-200 rounded-lg p-1.5 text-sm" type="time"
                              value={draft.shiftStart} onChange={e => setDraft({ ...draft, shiftStart: e.target.value })} />
                          </label>
                        </div>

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
