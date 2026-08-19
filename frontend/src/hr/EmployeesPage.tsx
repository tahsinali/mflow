import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchEmployees, fetchEmployeeProfile, updateEmployeeProfile, updateEmployment, type EmployeeRow, type WageType } from './api'
import { fetchWages, addWage, bulkSaveWages, type WageRow, type WageWrite } from '../reports/api'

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

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const SUNDAY = 0

// Every date in 'YYYY-MM', as 'YYYY-MM-DD'. UTC arithmetic on purpose — these are calendar dates,
// so this is pure counting and cannot be shifted by a timezone.
function datesInMonth(month: string): string[] {
  const out: string[] = []
  const start = Date.parse(`${month}-01T00:00:00Z`)
  if (!Number.isFinite(start)) return out
  const d = new Date(start)
  const m = d.getUTCMonth()
  while (d.getUTCMonth() === m) {
    out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}

/** This worker's working days in `month` — the month minus THEIR off day minus holidays. Mirrors
 *  services/attendanceCalendar.ts workingDaysForWorker exactly, including returning null when no off
 *  day is set: there is no org-level fallback, so an unset off day means the worker cannot be priced
 *  and the grid must say so rather than show a number derived from a guess. */
function workingDaysFor(month: string, offDay: number | null, holidays: Set<string>): number | null {
  if (offDay == null) return null
  return datesInMonth(month)
    .filter(d => new Date(`${d}T00:00:00Z`).getUTCDay() !== offDay && !holidays.has(d)).length
}

type Draft = {
  phone: string; address: string
  accountNumber: string; ifsc: string; holderName: string
  joinedOn: string; leftOn: string
  daily: boolean
  // Rate book, folded in from the retired Wages page. `effectiveMonth` defaults to the current month
  // but can be pushed forward — "starting next month, Ravi earns ₹X" — never backward: rewriting an
  // ALREADY-ELAPSED month's rate is the history-rewrite footgun the rate book was redesigned to
  // prevent. The grid below handles the CURRENT month in bulk; this card is where a future-dated
  // change is made, which is why the rate block stays here too.
  rate: string; dailyHours: string; effectiveMonth: string
  shiftStart: string
  // Carried explicitly, never omitted: a future-dated save INSERTS a new row, and a field the card
  // doesn't send is simply absent on that row. For weeklyOffDay that would silently make the worker
  // unpriceable from that month onward, so it is prefilled from their current row and always sent.
  weeklyOffDay: string
  grace: string
}
const emptyDraft: Draft = {
  phone: '', address: '', accountNumber: '', ifsc: '', holderName: '', joinedOn: '', leftOn: '', daily: false,
  rate: '', dailyHours: '8', effectiveMonth: thisMonth(), shiftStart: '', weeklyOffDay: '', grace: '0',
}

// One editable row of the rate grid. All strings — these are raw input values, validated on save.
type GridRow = {
  daily: boolean
  rate: string
  dailyHours: string
  shiftStart: string
  weeklyOffDay: string
  grace: string
}
const gridRowOf = (emp: EmployeeRow, rate: WageRow | undefined): GridRow => ({
  daily: emp.wageType === 'daily',
  rate: rate?.monthlyWage != null ? String(rate.monthlyWage) : '',
  dailyHours: String(rate?.dailyHours ?? 8),
  shiftStart: rate?.shiftStart != null ? minutesToClock(rate.shiftStart) : '',
  weeklyOffDay: rate?.weeklyOffDay != null ? String(rate.weeklyOffDay) : '',
  grace: String(rate?.absenceGraceDays ?? 0),
})
const sameRow = (a: GridRow, b: GridRow) =>
  a.daily === b.daily && a.rate === b.rate && a.dailyHours === b.dailyHours &&
  a.shiftStart === b.shiftStart && a.weeklyOffDay === b.weeklyOffDay && a.grace === b.grace

// The employee master — plant-manager + hr gated (it carries bank details and pay-driving fields,
// stricter than the app's general money gate). Users & Roles keeps access (email, roles, login code,
// PIN). This page owns everything about the person AS an employee: contact, bank, employment window,
// pay type, AND the rate itself.
//
// TWO TIERS, deliberately:
//   - the per-worker card, for the rare careful edits (bank, address, a future-dated raise);
//   - the rate grid, for correcting the whole roster in one sitting. Rates, hours, shift, week off
//     and grace are what actually change when pay rules change, and doing 21 of those through an
//     expand-edit-save cycle each is the thing this page existed to stop being.
export default function EmployeesPage() {
  const [rows, setRows] = useState<EmployeeRow[]>([])
  const [rates, setRates] = useState<Map<string, WageRow>>(new Map())
  const [holidays, setHolidays] = useState<Set<string>>(new Set())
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

  // Rate grid state. `initial` is the loaded snapshot, kept so the confirm step can describe what
  // actually changed — Save sends every row with a rate, but a plant manager still has to be shown
  // what they are about to move before 21 people's pay changes.
  const [grid, setGrid] = useState<Map<string, GridRow>>(new Map())
  const [initial, setInitial] = useState<Map<string, GridRow>>(new Map())
  const [confirming, setConfirming] = useState(false)
  const [savingGrid, setSavingGrid] = useState(false)
  const [failed, setFailed] = useState<Set<string>>(new Set())

  const month = thisMonth()

  const load = useCallback(async () => {
    setErr(null)
    try {
      const [employees, wageRes] = await Promise.all([fetchEmployees(), fetchWages(month)])
      setRows(employees)
      const byUid = new Map(wageRes.wages.map(w => [w.userId, w]))
      setRates(byUid)
      setHolidays(new Set(wageRes.holidays ?? []))
      setPool(wageRes.pool)
      const g = new Map(employees.map(e => [e.firebaseUid, gridRowOf(e, byUid.get(e.firebaseUid))]))
      setGrid(g)
      setInitial(new Map([...g].map(([k, v]) => [k, { ...v }])))
      setFailed(new Set())
    } catch (e: unknown) {
      setErr(e instanceof Error && /403|forbidden/i.test(e.message)
        ? 'Employees is visible to the plant manager and HR only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); load() }, [load])

  const startEdit = async (row: EmployeeRow) => {
    setEditingId(row.id); setMsg(null); setDraftLoading(true); setDraftLoaded(false)
    const rate = rates.get(row.firebaseUid)
    setDraft({
      ...emptyDraft,
      joinedOn: asDateInput(row.joinedOn), leftOn: asDateInput(row.leftOn), daily: row.wageType === 'daily',
      // Both wage types price off monthlyWage now, so there is one rate field to prefill and no
      // stale-opposite-field problem to guard against.
      rate: rate?.monthlyWage != null ? String(rate.monthlyWage) : '',
      dailyHours: String(rate?.dailyHours ?? 8),
      shiftStart: rate?.shiftStart != null ? minutesToClock(rate.shiftStart) : '',
      weeklyOffDay: rate?.weeklyOffDay != null ? String(rate.weeklyOffDay) : '',
      grace: String(rate?.absenceGraceDays ?? 0),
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
      const writes: Promise<unknown>[] = [
        updateEmployeeProfile(row.id, {
          phone: draft.phone.trim() || null,
          address: draft.address.trim() || null,
          wageType,
          bank: { accountNumber: draft.accountNumber.trim(), ifsc: draft.ifsc.trim(), holderName: draft.holderName.trim() },
        }),
        updateEmployment(row.id, { joinedOn: draft.joinedOn || null, leftOn: draft.leftOn || null }),
      ]
      // Only touch the rate book if a rate was actually entered — leaving it blank saves everything
      // else (contact, bank, employment, pay type) without forcing a rate to be typed in right now.
      const rateNum = draft.rate.trim() === '' ? null : Number(draft.rate)
      if (rateNum != null) {
        if (!Number.isFinite(rateNum) || rateNum < 0) throw new Error('invalid_rate')
        let shiftStartMin: number | null = null
        if (draft.shiftStart.trim() !== '') {
          shiftStartMin = clockToMinutes(draft.shiftStart)
          if (shiftStartMin == null) throw new Error('invalid_shift_start')
        }
        writes.push(addWage({
          userId: row.firebaseUid,
          monthlyWage: rateNum,
          dailyHours: Number(draft.dailyHours) || 8,
          shiftStart: shiftStartMin,
          // Always sent, never omitted — see the Draft comment. Omitting it on a future-dated insert
          // would leave the new row with no off day and quietly make the worker unpriceable.
          weeklyOffDay: draft.weeklyOffDay === '' ? null : Number(draft.weeklyOffDay),
          absenceGraceDays: Number(draft.grace) || 0,
        }, draft.effectiveMonth || month))
      }
      await Promise.all(writes)
      setMsg({ ok: true, text: `Saved ${row.displayName}` })
      setEditingId(null); setDraft(emptyDraft)
      await load()
    } catch {
      setMsg({ ok: false, text: `Could not save ${row.displayName} — check the employment dates aren't inverted, and that the rate, shift start and week off are valid.` })
    } finally { setBusy(null) }
  }

  // ── rate grid ──────────────────────────────────────────────────────────────

  const setCell = (uid: string, patch: Partial<GridRow>) =>
    setGrid(g => new Map(g).set(uid, { ...g.get(uid)!, ...patch }))

  /** Monthly employees are uniformly Sunday, so filling those dropdowns one at a time is pointless
   *  typing. Fills them as PENDING changes visible in the grid, which then go through the same
   *  confirm as everything else — deliberately a button rather than a default, because Save sends
   *  every row and a silent default would stamp Sunday on people nobody looked at. Never touches a
   *  daily row: those varying is the entire reason this field exists. */
  const setAllMonthlyToSunday = () => {
    setGrid(g => {
      const next = new Map(g)
      for (const [uid, r] of g) if (!r.daily) next.set(uid, { ...r, weeklyOffDay: String(SUNDAY) })
      return next
    })
  }

  const employedRows = useMemo(() => rows.filter(r => r.joinedOn && !r.leftOn), [rows])

  // Rows that will actually be written: a blank salary is SKIPPED, never sent as 0. A wage row is
  // what enrols someone into payroll at all (services/attendanceCalendar.ts enrolledWorkers), so
  // writing a zero row would silently enrol them at ₹0 — worse than leaving the gap visible.
  const writable = useMemo(
    () => employedRows.filter(r => (grid.get(r.firebaseUid)?.rate ?? '').trim() !== ''),
    [employedRows, grid],
  )

  const changed = useMemo(() => {
    const out: { row: EmployeeRow; from: GridRow; to: GridRow }[] = []
    for (const r of employedRows) {
      const to = grid.get(r.firebaseUid), from = initial.get(r.firebaseUid)
      if (to && from && !sameRow(from, to)) out.push({ row: r, from, to })
    }
    return out
  }, [employedRows, grid, initial])

  const invalid = useMemo(() => {
    const bad: string[] = []
    for (const r of writable) {
      const g = grid.get(r.firebaseUid)!
      const rate = Number(g.rate)
      const hours = Number(g.dailyHours)
      const grace = Number(g.grace)
      if (!Number.isFinite(rate) || rate < 0) bad.push(`${r.displayName}: salary`)
      else if (!Number.isFinite(hours) || hours < 1 || hours > 24) bad.push(`${r.displayName}: daily hours`)
      else if (!Number.isInteger(grace) || grace < 0 || grace > 31) bad.push(`${r.displayName}: grace days`)
      else if (g.shiftStart.trim() !== '' && clockToMinutes(g.shiftStart) == null) bad.push(`${r.displayName}: shift start`)
    }
    return bad
  }, [writable, grid])

  const saveGrid = async () => {
    setSavingGrid(true); setMsg(null)
    try {
      const payload: WageWrite[] = writable.map(r => {
        const g = grid.get(r.firebaseUid)!
        return {
          userId: r.firebaseUid,
          wageType: g.daily ? 'daily' : 'monthly',
          monthlyWage: Number(g.rate),
          dailyHours: Number(g.dailyHours) || 8,
          shiftStart: g.shiftStart.trim() === '' ? null : clockToMinutes(g.shiftStart),
          weeklyOffDay: g.weeklyOffDay === '' ? null : Number(g.weeklyOffDay),
          absenceGraceDays: Number(g.grace) || 0,
        }
      })
      const res = await bulkSaveWages(payload, month)
      const bad = res.results.filter(r => !r.ok)
      setFailed(new Set(bad.map(r => r.userId)))
      setConfirming(false)
      if (bad.length) {
        const names = bad.map(b => employedRows.find(e => e.firebaseUid === b.userId)?.displayName || b.userId)
        setMsg({ ok: false, text: `Saved ${res.saved}. ${bad.length} failed and are still highlighted: ${names.join(', ')}` })
        // Deliberately NOT reloading: a reload would discard the failed rows' edits and leave nothing
        // to correct. The rows that saved are already correct on the server.
      } else {
        setMsg({ ok: true, text: `Saved ${res.saved} employee${res.saved === 1 ? '' : 's'} for ${month}` })
        await load()
      }
    } catch {
      setConfirming(false)
      setMsg({ ok: false, text: 'Could not save the rate grid — nothing was changed. Try again.' })
    } finally { setSavingGrid(false) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>
  if (err) return <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-gray-900">Employees</h1><p className="mt-3 text-sm text-red-600">{err}</p></div>

  // "No rate on file" = genuinely never had one, employed or not — a real gap, not a monthly
  // re-confirmation nag. `rates` already resolves each worker's LATEST effective row regardless of
  // month, so this list is stable across the whole month.
  const noRate = employedRows.filter(r => !rates.has(r.firebaseUid))
  // No week off = cannot be priced at all. There is no org-level fallback by design, so this is a
  // harder gap than a missing rate: it blocks the month close.
  const noOffDay = employedRows.filter(r => rates.get(r.firebaseUid)?.weeklyOffDay == null)

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4">
      <div className="max-w-2xl mx-auto space-y-4">
        <h1 className="font-semibold text-gray-900">Employees</h1>

        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="text-[11px] text-gray-400 leading-tight">Active labour pool for {month}</p>
          <p className="text-lg font-semibold tabular-nums text-gray-900">{rupees(pool)}</p>
        </div>

        {noOffDay.length > 0 && (
          <div className="bg-red-50 border border-red-200 rounded-lg p-3">
            <p className="text-xs font-medium text-red-900">
              {noOffDay.length} employee{noOffDay.length > 1 ? 's have' : ' has'} no week off set
            </p>
            <p className="text-[11px] text-red-800 mt-0.5">
              {noOffDay.map(m => m.displayName).join(', ')} — their working days can’t be counted, so they
              can’t be paid and the month can’t be closed. Set it in the rate grid below.
            </p>
          </div>
        )}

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
      </div>

      {/* ── rate grid ─────────────────────────────────────────────────────── */}
      <div className="max-w-5xl mx-auto bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-gray-700">Rates — {month}</p>
            <p className="text-[11px] text-gray-400 mt-0.5">
              Everyone at once. A day is worth <span className="font-medium">salary ÷ that person’s working days</span>,
              which is the month minus their week off minus holidays.
            </p>
          </div>
          <button onClick={setAllMonthlyToSunday}
            className="text-xs border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600 hover:bg-gray-50">
            Set all monthly to Sunday
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-gray-400 text-left">
                <th className="px-3 py-2 font-normal">Worker</th>
                <th className="px-3 py-2 font-normal">Type</th>
                <th className="px-3 py-2 font-normal text-right">Monthly ₹</th>
                <th className="px-3 py-2 font-normal text-right">Hrs</th>
                <th className="px-3 py-2 font-normal">Shift</th>
                <th className="px-3 py-2 font-normal">Week off</th>
                <th className="px-3 py-2 font-normal text-right">Grace</th>
                <th className="px-3 py-2 font-normal text-right">Per day</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {employedRows.length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-gray-400">No employed workers.</td></tr>
              )}
              {employedRows.map(r => {
                const g = grid.get(r.firebaseUid)
                if (!g) return null
                const offDay = g.weeklyOffDay === '' ? null : Number(g.weeklyOffDay)
                const wd = workingDaysFor(month, offDay, holidays)
                const rate = Number(g.rate)
                const perDay = wd && wd > 0 && Number.isFinite(rate) && g.rate.trim() !== '' ? rate / wd : null
                const dirty = !sameRow(initial.get(r.firebaseUid)!, g)
                return (
                  <tr key={r.id} className={failed.has(r.firebaseUid) ? 'bg-red-50' : dirty ? 'bg-amber-50/50' : ''}>
                    <td className="px-3 py-2 text-gray-800 whitespace-nowrap">{r.displayName}</td>
                    <td className="px-3 py-2">
                      <select className="border border-gray-200 rounded-lg p-1 text-xs bg-white"
                        value={g.daily ? 'daily' : 'monthly'}
                        onChange={e => setCell(r.firebaseUid, { daily: e.target.value === 'daily' })}>
                        <option value="monthly">Monthly</option>
                        <option value="daily">Daily</option>
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      <input type="number" min="0" placeholder="—" value={g.rate}
                        onChange={e => setCell(r.firebaseUid, { rate: e.target.value })}
                        className="w-24 border border-gray-200 rounded-lg p-1 text-sm text-right tabular-nums" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="number" step="0.5" min="1" max="24" value={g.dailyHours}
                        onChange={e => setCell(r.firebaseUid, { dailyHours: e.target.value })}
                        className="w-14 border border-gray-200 rounded-lg p-1 text-sm text-right tabular-nums" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="time" value={g.shiftStart}
                        onChange={e => setCell(r.firebaseUid, { shiftStart: e.target.value })}
                        className="w-28 border border-gray-200 rounded-lg p-1 text-sm" />
                    </td>
                    <td className="px-3 py-2">
                      <select value={g.weeklyOffDay}
                        onChange={e => setCell(r.firebaseUid, { weeklyOffDay: e.target.value })}
                        className={`border rounded-lg p-1 text-xs bg-white ${g.weeklyOffDay === '' ? 'border-red-300 text-red-600' : 'border-gray-200'}`}>
                        <option value="">— set —</option>
                        {DAYS.map((d, i) => <option key={d} value={String(i)}>{d}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      {/* Grace is a MONTHLY-only concept: a daily worker's absence is already unpaid,
                          so an allowance there would mean paying for a day not worked. */}
                      <input type="number" min="0" max="31" value={g.daily ? '' : g.grace} disabled={g.daily}
                        onChange={e => setCell(r.firebaseUid, { grace: e.target.value })}
                        className="w-14 border border-gray-200 rounded-lg p-1 text-sm text-right tabular-nums disabled:bg-gray-50 disabled:border-gray-100" />
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap tabular-nums text-xs">
                      {perDay == null
                        ? <span className="text-red-500 italic">{offDay == null ? 'no week off' : 'no salary'}</span>
                        : <span className="text-gray-700">{rupees(perDay)}<span className="text-gray-400"> · {wd}d</span></span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-3 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-gray-400">
            {changed.length === 0 ? 'No changes' : `${changed.length} employee${changed.length === 1 ? '' : 's'} changed`}
            {invalid.length > 0 && <span className="text-red-600"> · {invalid.join(' · ')}</span>}
          </p>
          <button onClick={() => setConfirming(true)}
            disabled={changed.length === 0 || invalid.length > 0 || savingGrid}
            className="text-xs bg-gray-900 text-white rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
            Review {changed.length} change{changed.length === 1 ? '' : 's'} →
          </button>
        </div>
      </div>

      {/* Confirm before moving the roster's pay. Editing daily hours alone silently moves three
          things — the overtime hourly rate, the threshold overtime starts after, and the stale-punch
          window — so the change gets stated in words before it commits. */}
      {confirming && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-20">
          <div className="bg-white rounded-lg shadow-lg max-w-lg w-full max-h-[80vh] overflow-y-auto">
            <div className="px-4 py-3 border-b border-gray-100">
              <p className="text-sm font-medium text-gray-800">Confirm {changed.length} change{changed.length === 1 ? '' : 's'}</p>
              <p className="text-[11px] text-gray-400 mt-0.5">Effective {month}. This is what people will be paid on.</p>
            </div>
            <div className="p-4 space-y-2">
              {changed.map(({ row, from, to }) => (
                <div key={row.id} className="text-xs">
                  <p className="font-medium text-gray-800">{row.displayName}</p>
                  <ul className="text-[11px] text-gray-600 ml-3 list-disc">
                    {from.daily !== to.daily && <li>pay type {from.daily ? 'daily' : 'monthly'} → <b>{to.daily ? 'daily' : 'monthly'}</b></li>}
                    {from.rate !== to.rate && <li>salary {from.rate || '—'} → <b>{to.rate || '—'}</b></li>}
                    {from.dailyHours !== to.dailyHours && <li>daily hours {from.dailyHours} → <b>{to.dailyHours}</b> (also moves their overtime rate and trigger)</li>}
                    {from.shiftStart !== to.shiftStart && <li>shift start {from.shiftStart || 'mill default'} → <b>{to.shiftStart || 'mill default'}</b></li>}
                    {from.weeklyOffDay !== to.weeklyOffDay && <li>week off {from.weeklyOffDay === '' ? 'not set' : DAYS_SHORT[Number(from.weeklyOffDay)]} → <b>{to.weeklyOffDay === '' ? 'not set' : DAYS_SHORT[Number(to.weeklyOffDay)]}</b></li>}
                    {from.grace !== to.grace && <li>grace days {from.grace} → <b>{to.grace}</b></li>}
                  </ul>
                </div>
              ))}
              {writable.length < employedRows.length && (
                <p className="text-[11px] text-gray-400 pt-2 border-t border-gray-100">
                  {employedRows.length - writable.length} employee(s) have no salary entered and will be skipped —
                  a blank salary is never saved as ₹0.
                </p>
              )}
            </div>
            <div className="px-4 py-3 border-t border-gray-100 flex gap-2 justify-end">
              <button onClick={() => setConfirming(false)} disabled={savingGrid}
                className="text-xs border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600">Cancel</button>
              <button onClick={saveGrid} disabled={savingGrid}
                className="text-xs bg-gray-900 text-white rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
                {savingGrid ? 'Saving…' : 'Save all'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── per-worker record ─────────────────────────────────────────────── */}
      <div className="max-w-2xl mx-auto bg-white rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100">
          <p className="text-sm font-medium text-gray-700">Roster</p>
          <p className="text-[11px] text-gray-400 mt-0.5">
            The full record — contact, bank, employment window. Use this to future-date a raise;
            the grid above edits the current month.
          </p>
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
                      {rate?.weeklyOffDay != null && (
                        <span className="text-[10px] rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">
                          off {DAYS_SHORT[rate.weeklyOffDay]}
                        </span>
                      )}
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
                      {rate?.monthlyWage != null
                        ? `${rupees(rate.monthlyWage)}/mo`
                        : <span className="text-gray-400 font-normal italic">no rate</span>}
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
                          Daily wage (unchecked = monthly). Both take a monthly salary — daily divides it by working days.
                        </label>

                        <div className="grid grid-cols-3 gap-2 items-end rounded-lg bg-gray-50 p-2">
                          <label className="text-[11px] text-gray-500">Monthly salary ₹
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
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="month" min={month}
                              value={draft.effectiveMonth} onChange={e => setDraft({ ...draft, effectiveMonth: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500" title="Fixed shift start time — used for late-arrival detection. Blank = use the mill's default shift window">
                            Shift start
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm" type="time"
                              value={draft.shiftStart} onChange={e => setDraft({ ...draft, shiftStart: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-gray-500" title="This worker's weekly off day. There is no mill-wide default — without it their working days can't be counted.">
                            Week off
                            <select className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm bg-white"
                              value={draft.weeklyOffDay} onChange={e => setDraft({ ...draft, weeklyOffDay: e.target.value })}>
                              <option value="">— set —</option>
                              {DAYS.map((d, i) => <option key={d} value={String(i)}>{d}</option>)}
                            </select>
                          </label>
                          <label className="text-[11px] text-gray-500" title="Unauthorised days absorbed before pay is docked. Monthly workers only.">
                            Grace days
                            <input className="mt-0.5 w-full border border-gray-200 rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" min="0" max="31"
                              disabled={draft.daily}
                              value={draft.daily ? '' : draft.grace} onChange={e => setDraft({ ...draft, grace: e.target.value })} />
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
