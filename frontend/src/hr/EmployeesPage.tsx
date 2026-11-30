import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchEmployees, fetchEmployeeProfile, updateEmployeeProfile, updateEmployment, type EmployeeRow, type WageType } from './api'
import { fetchWages, addWage, bulkSaveWages, type WageRow, type WageWrite } from '../reports/api'
import { apiPost } from '../api/client'
import { HR_GRANTABLE_ROLES } from '../auth/roles'
import { LEAVE_TYPES, LEAVE_TYPE_LABELS, type LeaveType } from '../attendance/api'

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
  // Per-worker leave accrual, one slot per leave type (attendance/api.ts LEAVE_TYPES). BLANK means
  // "follow the org default" and is not the same as '0', which is an explicit decision that this
  // person accrues nothing — a distinction the wire format keeps too (omit / null / number, see
  // WageWrite). Keyed rather than named so adding a type adds a column, not a schema change here.
  leave: Record<LeaveType, string>
}
const gridRowOf = (emp: EmployeeRow, rate: WageRow | undefined): GridRow => ({
  daily: emp.wageType === 'daily',
  rate: rate?.monthlyWage != null ? String(rate.monthlyWage) : '',
  dailyHours: String(rate?.dailyHours ?? 8),
  shiftStart: rate?.shiftStart != null ? minutesToClock(rate.shiftStart) : '',
  weeklyOffDay: rate?.weeklyOffDay != null ? String(rate.weeklyOffDay) : '',
  grace: String(rate?.absenceGraceDays ?? 0),
  leave: Object.fromEntries(LEAVE_TYPES.map(t => {
    const v = (rate as Record<string, unknown> | undefined)?.[`${t}PerMonth`]
    return [t, v != null ? String(v) : '']
  })) as Record<LeaveType, string>,
})
const sameRow = (a: GridRow, b: GridRow) =>
  a.daily === b.daily && a.rate === b.rate && a.dailyHours === b.dailyHours &&
  a.shiftStart === b.shiftStart && a.weeklyOffDay === b.weeklyOffDay && a.grace === b.grace &&
  LEAVE_TYPES.every(t => a.leave[t] === b.leave[t])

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
// New joiner's account (2026-11-30): HR can create it here, with floor roles only — the server refuses any
// other role (HR_GRANTABLE_ROLES). Manager roles, and changing roles later, stay in Users & Roles.
function NewJoinerForm({ onCreated }: { onCreated: (text: string) => Promise<void> }) {
  const blank = { email: '', displayName: '', password: '', roles: [] as string[], joinedOn: '' }
  const [form, setForm] = useState(blank)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const toggle = (r: string) => setForm(f => ({ ...f, roles: f.roles.includes(r) ? f.roles.filter(x => x !== r) : [...f.roles, r] }))
  const create = async () => {
    setErr('')
    if (!form.email.trim() || !form.displayName.trim()) return setErr('Enter an email and a name.')
    if (form.password.length < 6) return setErr('Password must be at least 6 characters.')
    if (!form.roles.length) return setErr('Pick at least one role.')
    if (!form.joinedOn) return setErr('Enter the joining date.')
    setBusy(true)
    try {
      const r = await apiPost<{ loginCode: string | null }>('/users', { ...form, email: form.email.trim(), displayName: form.displayName.trim() })
      const name = form.displayName.trim()
      setForm(blank); setOpen(false)
      await onCreated(`Created ${name}${r.loginCode ? ` · floor login code ${r.loginCode}` : ''}. Set their rate and week off below.`)
    } catch (e) {
      setErr(e instanceof Error && /role_not_grantable/.test(e.message) ? 'HR can only give floor roles. Ask the plant manager for any other role.'
        : 'Could not create the account. The email may already be in use.')
    } finally { setBusy(false) }
  }
  if (!open) return (
    <button onClick={() => setOpen(true)} className="rounded-lg border border-accent bg-accent-soft px-3 py-1.5 text-sm text-accent">+ Add new joiner</button>
  )
  return (
    <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">Add new joiner</p>
      <input className="w-full border rounded p-2 text-sm" placeholder="email"
        value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
      <input className="w-full border rounded p-2 text-sm" placeholder="name"
        value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })} />
      <input className="w-full border rounded p-2 text-sm" type="text" placeholder="initial password (at least 6)"
        value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
      {/* Payroll prorates a partial month from this date — set it to when they actually started. */}
      <label className="block text-xs text-ink-soft">
        Joining date: when they actually started, not today
        <input className="mt-1 w-full border rounded p-2 text-sm" type="date"
          value={form.joinedOn} onChange={e => setForm({ ...form, joinedOn: e.target.value })} />
      </label>
      <div className="flex flex-wrap gap-1">
        {HR_GRANTABLE_ROLES.map(r => (
          <button key={r} type="button" onClick={() => toggle(r)}
            className={`text-xs rounded-full px-2 py-1 border ${form.roles.includes(r) ? 'bg-accent text-white border-accent' : 'border-line text-ink-soft'}`}>{r}</button>
        ))}
      </div>
      <p className="text-[11px] text-ink-faint">Floor roles only. For any other role, ask the plant manager (Users &amp; Roles).</p>
      {err && <p className="text-xs text-bad">{err}</p>}
      <div className="flex gap-2">
        <button onClick={create} disabled={busy} className="flex-1 bg-accent text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">{busy ? 'Working…' : 'Create account'}</button>
        <button onClick={() => { setOpen(false); setErr('') }} disabled={busy} className="rounded-lg border border-line px-3 text-sm text-ink-soft">Cancel</button>
      </div>
    </div>
  )
}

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
      // Touch the rate book when there is something to store on it — a salary, a week off, or a
      // shift start. A blank salary no longer skips the write: week off and shift start live on the
      // same row and are routinely settled before a rate is agreed, and skipping meant the drawer
      // reported "Saved <name>" while dropping the week off the user had just picked.
      //
      // Still conditional, not unconditional: a drawer save that only edits phone or bank must not
      // mint a pay record, because a pay record is what enrols someone into payroll.
      const rateNum = draft.rate.trim() === '' ? null : Number(draft.rate)
      const touchesRateBook = rateNum != null || draft.weeklyOffDay !== '' || draft.shiftStart.trim() !== ''
      if (touchesRateBook) {
        if (rateNum != null && (!Number.isFinite(rateNum) || rateNum < 0)) throw new Error('invalid_rate')
        let shiftStartMin: number | null = null
        if (draft.shiftStart.trim() !== '') {
          shiftStartMin = clockToMinutes(draft.shiftStart)
          if (shiftStartMin == null) throw new Error('invalid_shift_start')
        }
        writes.push(addWage({
          userId: row.firebaseUid,
          // null, never 0 — see WageWrite. Blank means "not priced yet", not "paid nothing".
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

  const edited = useMemo(() => {
    const out: { row: EmployeeRow; from: GridRow; to: GridRow }[] = []
    for (const r of employedRows) {
      const to = grid.get(r.firebaseUid), from = initial.get(r.firebaseUid)
      if (to && from && !sameRow(from, to)) out.push({ row: r, from, to })
    }
    return out
  }, [employedRows, grid, initial])

  const changed = edited

  /** Edits that will CREATE a pay record carrying no salary. Saving these is allowed (the server
   *  stores week off / shift / hours without a rate), but it enrols the worker into payroll —
   *  `enrolledWorkers` reads WorkerWage — so their attendance starts materialising and they block
   *  the month close until a salary is entered. Loud in the confirm dialog, never silent. */
  const enrolsUnpriced = useMemo(
    () => changed.filter(c =>
      (grid.get(c.row.firebaseUid)?.rate ?? '').trim() === '' && !rates.has(c.row.firebaseUid)),
    [changed, grid, rates],
  )

  const invalid = useMemo(() => {
    const bad: string[] = []
    for (const r of employedRows) {
      const g = grid.get(r.firebaseUid)!
      const blankRate = g.rate.trim() === ''
      const rate = Number(g.rate)
      const hours = Number(g.dailyHours)
      const grace = Number(g.grace)
      // A BLANK salary is legal now — it stores the rest of the row and leaves the worker unpriced.
      // A salary that was typed and is nonsense is still an error.
      if (!blankRate && (!Number.isFinite(rate) || rate < 0)) bad.push(`${r.displayName}: salary`)
      else if (!Number.isFinite(hours) || hours < 1 || hours > 24) bad.push(`${r.displayName}: daily hours`)
      else if (!Number.isInteger(grace) || grace < 0 || grace > 31) bad.push(`${r.displayName}: grace days`)
      else if (g.shiftStart.trim() !== '' && clockToMinutes(g.shiftStart) == null) bad.push(`${r.displayName}: shift start`)

      // Checked separately rather than folded into the else-if chain above: those fields are all
      // one-per-row, these are two, and a bad accrual should be named even when the row already has
      // another complaint.
      for (const [label, raw] of LEAVE_TYPES.map(t => [`${LEAVE_TYPE_LABELS[t].toLowerCase()} leave`, g.leave[t]] as const)) {
        if (g.daily || raw.trim() === '') continue
        const n = Number(raw)
        // Halves are allowed — 1.5 days a month is an ordinary annual-leave policy — but nothing
        // finer, because accrual rounds to halves and a third of a day would silently vanish.
        if (!Number.isFinite(n) || n < 0 || n > 31 || (n * 2) % 1 !== 0) bad.push(`${r.displayName}: ${label}`)
      }
    }
    return bad
  }, [employedRows, grid])

  const saveGrid = async () => {
    setSavingGrid(true); setMsg(null)
    try {
      // ONLY the rows that changed. This used to send every writable row on every save, which was
      // harmless while a blank salary meant "skip" — now it would mean "create a pay record", and
      // one edit would enrol the entire unpriced roster into payroll in a single click.
      const payload: WageWrite[] = changed.map(({ row: r }) => {
        const g = grid.get(r.firebaseUid)!
        return {
          userId: r.firebaseUid,
          wageType: g.daily ? 'daily' : 'monthly',
          // null, never 0 — `0` is a real salary that would pay ₹0 and pass the close blocker,
          // whereas null leaves them explicitly unpriced and named by `workersWithoutWage`.
          monthlyWage: g.rate.trim() === '' ? null : Number(g.rate),
          dailyHours: Number(g.dailyHours) || 8,
          shiftStart: g.shiftStart.trim() === '' ? null : clockToMinutes(g.shiftStart),
          weeklyOffDay: g.weeklyOffDay === '' ? null : Number(g.weeklyOffDay),
          absenceGraceDays: Number(g.grace) || 0,
          // null clears the override and falls the worker back to the org default; a number pins
          // their own rate. A daily wager accrues nothing whatever is typed, so their cells are
          // disabled and always send null.
          ...Object.fromEntries(LEAVE_TYPES.map(t => [
            `${t}PerMonth`, g.daily || g.leave[t].trim() === '' ? null : Number(g.leave[t]),
          ])),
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

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>
  if (err) return <div className="min-h-screen bg-surface-solid-alt p-4 max-w-2xl mx-auto"><h1 className="font-semibold text-ink">Employees</h1><p className="mt-3 text-sm text-bad">{err}</p></div>

  // "No rate on file" = genuinely never had one, employed or not — a real gap, not a monthly
  // re-confirmation nag. `rates` already resolves each worker's LATEST effective row regardless of
  // month, so this list is stable across the whole month.
  // Keyed on the SALARY, not on the row existing. A wage row can now be created with no salary — it
  // carries the week off and shift start — so `!rates.has(uid)` would have quietly dropped exactly
  // those workers off this warning while they remained unpayable. Mirrors the server's blocker
  // (services/payroll.ts openItems.workersWithoutWage: `!wages.get(uid)?.monthlyWage`).
  const noRate = employedRows.filter(r => rates.get(r.firebaseUid)?.monthlyWage == null)
  // No week off = cannot be priced at all. There is no org-level fallback by design, so this is a
  // harder gap than a missing rate: it blocks the month close.
  const noOffDay = employedRows.filter(r => rates.get(r.firebaseUid)?.weeklyOffDay == null)
  // Daily workers with no fixed shift start. NOT a blocker — blank falls back to the mill's default
  // window (backend services/attendance.ts shiftStartMinutesFor), so they can still be paid. But
  // daily workers are exactly the group whose start times differ from each other, so a blank one is
  // almost always an omission rather than a decision, and it silently mis-measures late arrival.
  // Surfaced here because the field is easy to miss: it is one column in a grid that scrolls.
  const noShiftStart = employedRows.filter(
    r => r.wageType === 'daily' && rates.get(r.firebaseUid)?.shiftStart == null,
  )

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4">
      <div className="max-w-2xl mx-auto space-y-4">
        <h1 className="font-semibold text-ink">Employees</h1>

        <NewJoinerForm onCreated={async text => { setMsg({ ok: true, text }); await load() }} />

        <div className="bg-surface rounded-lg p-4 shadow-sm">
          <p className="text-[11px] text-ink-faint leading-tight">Active labour pool for {month}</p>
          <p className="text-lg font-semibold tabular-nums text-ink">{rupees(pool)}</p>
        </div>

        {noOffDay.length > 0 && (
          <div className="bg-bad-soft border border-bad rounded-lg p-3">
            <p className="text-xs font-medium text-bad">
              {noOffDay.length} employee{noOffDay.length > 1 ? 's have' : ' has'} no week off set
            </p>
            <p className="text-[11px] text-bad mt-0.5">
              {noOffDay.map(m => m.displayName).join(', ')} — their working days can’t be counted, so they
              can’t be paid and the month can’t be closed. Set it in the rate grid below.
            </p>
          </div>
        )}

        {noRate.length > 0 && (
          <div className="bg-warn-soft border border-warn rounded-lg p-3">
            <p className="text-xs font-medium text-warn">
              {noRate.length} employee{noRate.length > 1 ? 's have' : ' has'} no rate on file
            </p>
            <p className="text-[11px] text-warn mt-0.5">
              {noRate.map(m => m.displayName).join(', ')} — they cannot be paid, and {month} cannot be closed,
              until a monthly salary is set. Everything else about them (week off, shift start, hours) saves
              without one.
            </p>
          </div>
        )}

        {noShiftStart.length > 0 && (
          <div className="bg-warn-soft border border-warn rounded-lg p-3">
            <p className="text-xs font-medium text-warn">
              {noShiftStart.length} daily worker{noShiftStart.length > 1 ? 's have' : ' has'} no shift start set
            </p>
            <p className="text-[11px] text-warn mt-0.5">
              {noShiftStart.map(m => m.displayName).join(', ')} — they’re being measured against the mill’s
              default shift window, so late arrival may be wrong. Set it in the <span className="font-medium">Shift
              start</span> column below.
            </p>
          </div>
        )}

        {msg && (
          <div className={`sticky top-2 z-10 rounded-lg p-2 text-sm shadow ${msg.ok ? 'bg-good-soft text-good border border-good' : 'bg-bad-soft text-bad border border-bad'}`}>
            {msg.text}
          </div>
        )}
      </div>

      {/* ── rate grid ─────────────────────────────────────────────────────── */}
      <div className="max-w-5xl mx-auto bg-surface-solid rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-line-soft flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-ink-soft">Rates — {month}</p>
            <p className="text-[11px] text-ink-faint mt-0.5">
              Everyone at once. A day is worth <span className="font-medium">salary ÷ that person’s working days</span>,
              which is the month minus their week off minus holidays.
            </p>
            <p className="text-[11px] text-ink-faint mt-0.5">
              <span className="font-medium">Shift start</span> is per person — set it for every daily worker, it is
              what late arrival is measured against. Only <span className="font-medium">Daily</span> workers earn
              overtime; monthly salary already covers the month.
            </p>
          </div>
          <button onClick={setAllMonthlyToSunday}
            className="text-xs border border-line rounded-lg px-3 py-1.5 text-ink-soft hover:bg-surface-alt">
            Set all monthly to Sunday
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-ink-faint text-left">
                <th className="px-3 py-2 font-normal">Worker</th>
                <th className="px-3 py-2 font-normal">Type</th>
                <th className="px-3 py-2 font-normal text-right">Monthly ₹</th>
                <th className="px-3 py-2 font-normal text-right" title="Standard shift LENGTH in hours. For a daily worker this is also where overtime starts.">Hrs</th>
                <th className="px-3 py-2 font-normal" title="When this person's shift STARTS. Blank = the mill's default window. Used for late-arrival detection, so it is per-person: daily workers rarely start at the same time.">Shift start</th>
                <th className="px-3 py-2 font-normal">Week off</th>
                <th className="px-3 py-2 font-normal text-right">Grace</th>
                {LEAVE_TYPES.map(t => (
                  <th key={t} className="px-3 py-2 font-normal text-right"
                    title={`${LEAVE_TYPE_LABELS[t]} leave accrued per completed month. Blank follows the org default.`}>
                    {LEAVE_TYPE_LABELS[t].slice(0, 1)}L/mo
                  </th>
                ))}
                <th className="px-3 py-2 font-normal text-right">Per day</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {employedRows.length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-ink-faint">No employed workers.</td></tr>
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
                  <tr key={r.id} className={failed.has(r.firebaseUid) ? 'bg-bad-soft' : dirty ? 'bg-warn-soft/50' : ''}>
                    <td className="px-3 py-2 text-ink whitespace-nowrap">{r.displayName}</td>
                    <td className="px-3 py-2">
                      {/* This select is also the OVERTIME switch: only daily-wage workers can book
                          overtime at all (backend services/otApproval.ts otEligible). Re-typing
                          someone monthly→daily starts their overtime from the next punch; back
                          again and it stops. */}
                      <select className="border border-line rounded-lg p-1 text-xs bg-surface"
                        title="Daily-wage workers earn overtime past their daily hours. Monthly staff never do — the salary covers the month."
                        value={g.daily ? 'daily' : 'monthly'}
                        onChange={e => setCell(r.firebaseUid, { daily: e.target.value === 'daily' })}>
                        <option value="monthly">Monthly</option>
                        <option value="daily">Daily</option>
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      {/* Blank is allowed — the rest of the row still saves and the worker stays
                          explicitly unpriced (amber banner above, and the close stays blocked). */}
                      <input type="number" min="0" placeholder="—" value={g.rate}
                        onChange={e => setCell(r.firebaseUid, { rate: e.target.value })}
                        className="w-24 border border-line rounded-lg p-1 text-sm text-right tabular-nums" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="number" step="0.5" min="1" max="24" value={g.dailyHours}
                        onChange={e => setCell(r.firebaseUid, { dailyHours: e.target.value })}
                        className="w-14 border border-line rounded-lg p-1 text-sm text-right tabular-nums" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="time" value={g.shiftStart}
                        onChange={e => setCell(r.firebaseUid, { shiftStart: e.target.value })}
                        className="w-28 border border-line rounded-lg p-1 text-sm" />
                    </td>
                    <td className="px-3 py-2">
                      <select value={g.weeklyOffDay}
                        onChange={e => setCell(r.firebaseUid, { weeklyOffDay: e.target.value })}
                        className={`border rounded-lg p-1 text-xs bg-surface ${g.weeklyOffDay === '' ? 'border-bad text-bad' : 'border-line'}`}>
                        <option value="">— set —</option>
                        {DAYS.map((d, i) => <option key={d} value={String(i)}>{d}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      {/* Grace is a MONTHLY-only concept: a daily worker's absence is already unpaid,
                          so an allowance there would mean paying for a day not worked. */}
                      <input type="number" min="0" max="31" value={g.daily ? '' : g.grace} disabled={g.daily}
                        onChange={e => setCell(r.firebaseUid, { grace: e.target.value })}
                        className="w-14 border border-line rounded-lg p-1 text-sm text-right tabular-nums disabled:bg-surface-alt disabled:border-line-soft" />
                    </td>
                    {/* Leave accrual is MONTHLY-only for the same reason grace is: a daily wager's
                        leave already pays nothing, so a balance would price nothing. Blank = follow
                        the org default; a number pins this worker's own rate. */}
                    {LEAVE_TYPES.map(t => (
                      <td key={t} className="px-3 py-2">
                        <input type="number" min="0" max="31" step="0.5" placeholder="—"
                          value={g.daily ? '' : g.leave[t]} disabled={g.daily}
                          onChange={e => setCell(r.firebaseUid, { leave: { ...g.leave, [t]: e.target.value } })}
                          className="w-14 border border-line rounded-lg p-1 text-sm text-right tabular-nums disabled:bg-surface-alt disabled:border-line-soft" />
                      </td>
                    ))}
                    <td className="px-3 py-2 text-right whitespace-nowrap tabular-nums text-xs">
                      {perDay == null
                        ? <span className="text-bad italic">{offDay == null ? 'no week off' : 'no salary'}</span>
                        : <span className="text-ink-soft">{rupees(perDay)}<span className="text-ink-faint"> · {wd}d</span></span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-3 border-t border-line-soft flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-ink-faint">
            {changed.length === 0 ? 'No changes' : `${changed.length} employee${changed.length === 1 ? '' : 's'} changed`}
            {enrolsUnpriced.length > 0 && <span className="text-warn"> · {enrolsUnpriced.length} with no salary</span>}
            {invalid.length > 0 && <span className="text-bad"> · {invalid.join(' · ')}</span>}
          </p>
          <button onClick={() => setConfirming(true)}
            disabled={changed.length === 0 || invalid.length > 0 || savingGrid}
            className="text-xs bg-ink text-canvas rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
            Review {changed.length} change{changed.length === 1 ? '' : 's'} →
          </button>
        </div>
      </div>

      {/* Confirm before moving the roster's pay. Editing daily hours alone silently moves three
          things — the overtime hourly rate, the threshold overtime starts after, and the stale-punch
          window — so the change gets stated in words before it commits. */}
      {confirming && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-20">
          <div className="bg-surface-solid rounded-lg shadow-lg max-w-lg w-full max-h-[80vh] overflow-y-auto">
            <div className="px-4 py-3 border-b border-line-soft">
              <p className="text-sm font-medium text-ink">Confirm {changed.length} change{changed.length === 1 ? '' : 's'}</p>
              <p className="text-[11px] text-ink-faint mt-0.5">Effective {month}. This is what people will be paid on.</p>
            </div>
            {/* Saving a row with no salary is allowed and is often the point — you can set someone's
                week off and shift before their rate is agreed. But it CREATES their pay record, and
                that is what puts them into payroll: attendance starts materialising for them and the
                month cannot close until they are priced. Stated here because nothing else on the
                screen would show it happening. */}
            {enrolsUnpriced.length > 0 && (
              <div className="mx-4 mt-3 rounded-lg bg-warn-soft border border-warn p-3">
                <p className="text-[11px] font-medium text-warn">
                  {enrolsUnpriced.length} will join payroll with no salary
                </p>
                <p className="text-[11px] text-warn mt-0.5">
                  {enrolsUnpriced.map(c => c.row.displayName).join(', ')} — their week off and shift will save, and
                  their attendance starts counting. They can’t be paid, and <span className="font-medium">{month} can’t
                  be closed</span>, until a salary is entered for them.
                </p>
              </div>
            )}
            <div className="p-4 space-y-2">
              {changed.map(({ row, from, to }) => (
                <div key={row.id} className="text-xs">
                  <p className="font-medium text-ink">{row.displayName}</p>
                  <ul className="text-[11px] text-ink-soft ml-3 list-disc">
                    {/* Pay type is now also the overtime switch — spell out which way it moves,
                        because that consequence is invisible in the grid itself. */}
                    {from.daily !== to.daily && (
                      <li>
                        pay type {from.daily ? 'daily' : 'monthly'} → <b>{to.daily ? 'daily' : 'monthly'}</b>
                        {to.daily ? ' (they start earning overtime)' : ' (they stop earning overtime)'}
                      </li>
                    )}
                    {from.rate !== to.rate && <li>salary {from.rate || '—'} → <b>{to.rate || '—'}</b></li>}
                    {/* Daily hours only moves an overtime rate/trigger for someone who can book
                        overtime at all; for monthly staff it now only moves the stale-punch window. */}
                    {from.dailyHours !== to.dailyHours && (
                      <li>
                        daily hours {from.dailyHours} → <b>{to.dailyHours}</b>
                        {to.daily ? ' (also moves their overtime rate and trigger)' : ''}
                      </li>
                    )}
                    {from.shiftStart !== to.shiftStart && <li>shift start {from.shiftStart || 'mill default'} → <b>{to.shiftStart || 'mill default'}</b></li>}
                    {from.weeklyOffDay !== to.weeklyOffDay && <li>week off {from.weeklyOffDay === '' ? 'not set' : DAYS_SHORT[Number(from.weeklyOffDay)]} → <b>{to.weeklyOffDay === '' ? 'not set' : DAYS_SHORT[Number(to.weeklyOffDay)]}</b></li>}
                    {from.grace !== to.grace && <li>grace days {from.grace} → <b>{to.grace}</b></li>}
                    {LEAVE_TYPES.filter(t => from.leave[t] !== to.leave[t]).map(t => (
                      <li key={t}>
                        {LEAVE_TYPE_LABELS[t].toLowerCase()} leave/month {from.leave[t] || 'default'} → <b>{to.leave[t] || 'default'}</b>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            <div className="px-4 py-3 border-t border-line-soft flex gap-2 justify-end">
              <button onClick={() => setConfirming(false)} disabled={savingGrid}
                className="text-xs border border-line rounded-lg px-3 py-1.5 text-ink-soft">Cancel</button>
              <button onClick={saveGrid} disabled={savingGrid}
                className="text-xs bg-ink text-canvas rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
                {savingGrid ? 'Saving…' : 'Save all'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── per-worker record ─────────────────────────────────────────────── */}
      <div className="max-w-2xl mx-auto bg-surface-solid rounded-lg shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-line-soft">
          <p className="text-sm font-medium text-ink-soft">Roster</p>
          <p className="text-[11px] text-ink-faint mt-0.5">
            The full record — contact, bank, employment window. Use this to future-date a raise;
            the grid above edits the current month.
          </p>
        </div>
        <div className="divide-y divide-line">
          {rows.length === 0 && <p className="px-4 py-6 text-sm text-ink-faint text-center">No users yet.</p>}
          {rows.map(row => {
            const rate = rates.get(row.firebaseUid)
            const isEditing = editingId === row.id
            const daily = row.wageType === 'daily'
            return (
              <div key={row.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className={`text-sm truncate ${row.isActive ? 'text-ink' : 'text-ink-faint line-through'}`}>{row.displayName}</p>
                    <div className="mt-0.5 flex flex-wrap gap-1 items-center">
                      {row.roles.map(r => <span key={r} className="text-[10px] rounded-full px-2 py-0.5 bg-surface-alt text-ink-soft">{r}</span>)}
                      <span className={`text-[10px] rounded-full px-2 py-0.5 ${daily ? 'bg-good-soft text-good' : 'bg-surface-alt text-ink-soft'}`}>
                        {daily ? 'Daily wage' : 'Monthly'}
                      </span>
                      {rate?.weeklyOffDay != null && (
                        <span className="text-[10px] rounded-full px-2 py-0.5 bg-surface-alt text-ink-soft">
                          off {DAYS_SHORT[rate.weeklyOffDay]}
                        </span>
                      )}
                      {/* Shift start is only worth a chip for daily workers — they're the ones whose
                          start times differ, and the ones an unset value is a real omission for. */}
                      {daily && (
                        <span className={`text-[10px] rounded-full px-2 py-0.5 ${rate?.shiftStart != null ? 'bg-surface-alt text-ink-soft' : 'bg-warn-soft text-warn'}`}>
                          {rate?.shiftStart != null ? `from ${minutesToClock(rate.shiftStart)}` : 'no shift start'}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-ink-faint">
                      {row.phone || <span className="italic">no phone on file</span>}
                      {' · '}
                      joined {row.joinedOn ? asDateInput(row.joinedOn) : <span className="italic text-warn">not set</span>}
                      {row.leftOn && ` · left ${asDateInput(row.leftOn)}`}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-xs font-medium tabular-nums text-ink">
                      {rate?.monthlyWage != null
                        ? `${rupees(rate.monthlyWage)}/mo`
                        : <span className="text-ink-faint font-normal italic">no rate</span>}
                    </p>
                    {!isEditing && (
                      <button onClick={() => startEdit(row)} disabled={busy === row.id}
                        className="mt-1 text-xs rounded-lg px-3 py-1 border border-line text-ink-soft disabled:opacity-40">Edit</button>
                    )}
                  </div>
                </div>

                {isEditing && (
                  <div className="mt-3 border-t border-line-soft pt-3 space-y-2">
                    {draftLoading ? (
                      <p className="text-xs text-ink-faint">Loading full profile…</p>
                    ) : !draftLoaded ? (
                      // The profile fetch failed. Do NOT show the (blank) draft fields — that's the
                      // shape of the data-loss bug this guards against: a blank bank/phone/address
                      // field next to a live Save button. Retry or back out instead.
                      <div className="space-y-2">
                        <p className="text-xs text-bad">
                          Could not load {row.displayName}’s full profile — editing is disabled so a failed
                          load can’t overwrite their real bank/contact details with blanks.
                        </p>
                        <div className="flex gap-2">
                          <button onClick={() => startEdit(row)} className="text-xs border border-line rounded-lg px-3 py-1.5 text-ink-soft">Retry</button>
                          <button onClick={cancelEdit} className="text-xs border border-line rounded-lg px-3 py-1.5 text-ink-soft">Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-[11px] text-ink-soft">Phone
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm" type="tel"
                              value={draft.phone} onChange={e => setDraft({ ...draft, phone: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft">Address
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm"
                              value={draft.address} onChange={e => setDraft({ ...draft, address: e.target.value })} />
                          </label>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <label className="text-[11px] text-ink-soft">Account number
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm"
                              value={draft.accountNumber} onChange={e => setDraft({ ...draft, accountNumber: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft">IFSC
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm uppercase"
                              value={draft.ifsc} onChange={e => setDraft({ ...draft, ifsc: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft">Account holder
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm"
                              value={draft.holderName} onChange={e => setDraft({ ...draft, holderName: e.target.value })} />
                          </label>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-[11px] text-ink-soft">Joined
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm" type="date"
                              value={draft.joinedOn} onChange={e => setDraft({ ...draft, joinedOn: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft">Left (blank = still employed)
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm" type="date"
                              value={draft.leftOn} onChange={e => setDraft({ ...draft, leftOn: e.target.value })} />
                          </label>
                        </div>

                        <label className="flex items-center gap-2 text-xs text-ink-soft">
                          <input type="checkbox" checked={draft.daily} onChange={e => setDraft({ ...draft, daily: e.target.checked })} />
                          Daily wage (unchecked = monthly). Both take a monthly salary — daily divides it by working days.
                          Only daily-wage workers earn overtime.
                        </label>

                        <div className="grid grid-cols-3 gap-2 items-end rounded-lg bg-surface-alt p-2">
                          <label className="text-[11px] text-ink-soft" title="Blank = no salary agreed yet. The week off and shift still save; they just can't be paid, and the month can't close, until this is filled in.">Monthly salary ₹
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" min="0"
                              placeholder="0" value={draft.rate} onChange={e => setDraft({ ...draft, rate: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft" title="Standard shift length — the basis for the overtime hourly rate">
                            Daily hours
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" step="0.5" min="1" max="24"
                              value={draft.dailyHours} onChange={e => setDraft({ ...draft, dailyHours: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft" title="Applies from this month onward — never rewrites a month that's already elapsed">
                            Effective from
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm" type="month" min={month}
                              value={draft.effectiveMonth} onChange={e => setDraft({ ...draft, effectiveMonth: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft" title="Fixed shift start time — used for late-arrival detection. Blank = use the mill's default shift window">
                            Shift start <span className="text-ink-faint">(blank = mill default)</span>
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm" type="time"
                              value={draft.shiftStart} onChange={e => setDraft({ ...draft, shiftStart: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-soft" title="This worker's weekly off day. There is no mill-wide default — without it their working days can't be counted.">
                            Week off
                            <select className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm bg-surface"
                              value={draft.weeklyOffDay} onChange={e => setDraft({ ...draft, weeklyOffDay: e.target.value })}>
                              <option value="">— set —</option>
                              {DAYS.map((d, i) => <option key={d} value={String(i)}>{d}</option>)}
                            </select>
                          </label>
                          <label className="text-[11px] text-ink-soft" title="Unpaid-leave days absorbed before pay is docked. Monthly employees only.">
                            Grace days
                            <input className="mt-0.5 w-full border border-line rounded-lg p-1.5 text-sm text-right tabular-nums" type="number" min="0" max="31"
                              disabled={draft.daily}
                              value={draft.daily ? '' : draft.grace} onChange={e => setDraft({ ...draft, grace: e.target.value })} />
                          </label>
                        </div>

                        <div className="flex gap-2 pt-1">
                          <button onClick={() => save(row)} disabled={busy === row.id}
                            className="text-xs bg-ink text-canvas rounded-lg px-3 py-1.5 font-medium disabled:opacity-40">
                            {busy === row.id ? 'Saving…' : 'Save'}</button>
                          <button onClick={cancelEdit} className="text-xs border border-line rounded-lg px-3 py-1.5 text-ink-soft">Cancel</button>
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
