import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Grid3x3 } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { useAuth, type Role } from '../auth/AuthContext'
import {
  setDisposition, markOvertime, dispositionLabel, dispositionAbbr, dispositionAllowed, DISPOSITION_KEYS,
  WAGE_DEPENDENT_KEYS, REASON_LABELS, LEAVE_TYPES, LEAVE_TYPE_LABELS, OT_STATUS_LABELS, fmtDuration,
  type Disposition, type UnauthorisedReason, type AttendanceDay, type LabelWageType, type LeaveType,
} from '../attendance/api'
import { fetchGrid, bulkDisposition, currentMonth, CELL_STYLE, type MonthGrid, type GridCell } from './api'
import { WageTypeTabs, WAGE_TAB_LABELS, type WageTab } from './WageTypeTabs'

// The ops-manager month grid: workers × days.
//
// This is a REVIEW surface, not the place the work gets done. The supervisor clears each day in
// "Attendance to Confirm" while it's fresh; by the time a month is opened here it should be almost
// entirely green. A wall of red means the daily loop has lapsed — which is exactly the failure this
// design exists to prevent, so the unresolved count is stated plainly rather than left to be
// inferred from the colours.

const dayNum = (d: string) => Number(d.slice(8, 10))

// 'wfh' is offered only to plant manager / HR (Shobhit, 2026-12-14): it makes a paid day without the employee's
// own claim, so it stays with the people who run pay. Everyone else gets WFH by approving the claim an employee
// makes on Punch In/Out (attendance/api.ts requestWfh). Mirrors backend WFH_MARK_ROLES; the server is the gate.
const CHOICES: Disposition[] = ['present', 'approved_leave', 'unauthorised_leave', 'weekly_off', 'holiday']
const WFH_CHOICES: Disposition[] = ['present', 'wfh', 'approved_leave', 'unauthorised_leave', 'weekly_off', 'holiday']
const WFH_MARK_ROLES: Role[] = ['plant_manager', 'hr']
const REASONS = Object.keys(REASON_LABELS) as UnauthorisedReason[]

// Mirrors backend ATTENDANCE_MANAGEMENT_ROLES (services/roles.ts) — who may TYPE overtime in, as
// distinct from who may approve it. This only decides whether the client shows the affordance; the
// server route (POST /attendance/day/:id/ot) is the actual gate and 403s anyone else.
const OT_MARK_ROLES: Role[] = ['plant_manager', 'hr', 'ops_manager', 'supervisor']

const otUnsettled = (s: GridCell['otStatus']) => s === 'pending' || s === 'sent_back'

export default function MonthGridPage() {
  const { user } = useAuth()
  const canMarkOt = OT_MARK_ROLES.some(r => (user?.roles ?? []).includes(r))
  const canMarkWfh = WFH_MARK_ROLES.some(r => (user?.roles ?? []).includes(r))
  const [month, setMonth] = useState(currentMonth())
  const [grid, setGrid] = useState<MonthGrid | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [sel, setSel] = useState<{ cell: GridCell; userName: string; wageType: LabelWageType } | null>(null)
  const [bulk, setBulk] = useState<{ userId?: string; date?: string } | null>(null)
  // Which pay model is being read. The two share a grid and nothing else — see WageTypeTabs.
  const [tab, setTab] = useState<WageTab>('monthly')

  const load = useCallback(async () => {
    setErr('')
    try { setGrid(await fetchGrid(month)) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); void load() }, [load])

  async function applyOne(d: Disposition, reason?: UnauthorisedReason, leaveType?: LeaveType) {
    if (!sel) return
    try {
      await setDisposition(sel.cell._id, { disposition: d, unauthorisedReason: reason, leaveType })
      setSel(null)
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
  }

  async function applyBulk(d: Disposition, reason?: UnauthorisedReason, leaveType?: LeaveType) {
    if (!bulk || !grid) return
    try {
      const dates = bulk.date ? [bulk.date] : grid.dates
      // A COLUMN bulk is scoped to the group on screen, never the whole roster. Marking a holiday
      // while reading the monthly tab must not reach the daily wagers behind it — they observe no
      // holidays at all, and a bulk action nobody can see is invisible and unrecoverable at scale.
      const userIds = bulk.userId ? [bulk.userId] : visible.map(r => r.userId)
      await bulkDisposition(month, { dates, userIds, disposition: d, unauthorisedReason: reason, leaveType })
      setBulk(null)
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
  }

  const allRows = grid?.rows ?? []
  const dates = grid?.dates ?? []
  const counts: Record<WageTab, number> = {
    monthly: allRows.filter(r => r.wageType === 'monthly').length,
    daily: allRows.filter(r => r.wageType === 'daily').length,
  }
  // With only one group on the roster there are no tabs, so the lens must fall back to the group
  // that exists — otherwise a daily-only mill opens on an empty "monthly" grid.
  const activeTab: WageTab = counts[tab] > 0 ? tab : (counts.daily > 0 ? 'daily' : 'monthly')
  const visible = allRows.filter(r => r.wageType === activeTab)
  // Undecided days per group, so the tab the user is NOT on still shows work outstanding.
  const unresolvedBy: Partial<Record<WageTab, number>> = {
    monthly: allRows.filter(r => r.wageType === 'monthly').reduce((s, r) => s + r.unresolved, 0),
    daily: allRows.filter(r => r.wageType === 'daily').reduce((s, r) => s + r.unresolved, 0),
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const b = grid?.blockers
  // Whole-roster, deliberately: the close is one act for the mill, so what gates it is counted
  // across both groups however the grid is being read.
  const totalUnresolved = allRows.reduce((s, r) => s + r.unresolved, 0)
  // Mirrors backend hasBlockers: only the things that genuinely stop a close. The leave warnings
  // below are deliberately not part of it.
  const blocked = Boolean(totalUnresolved || b?.pendingOt || b?.pendingWfh || b?.pendingLeave
    || b?.openIrregularities || b?.workersWithoutWage.length)

  // The legend has to describe a MIXED roster. Two of the five dispositions read differently for a
  // daily wager than for a monthly employee (their leave pays nothing either way), so those two are
  // listed once per wage type actually on screen and qualified — rather than picking one pair and
  // quietly mislabelling the other group. With a single-wage-type roster nothing is duplicated.
  const wageTypesOnScreen = [...new Set(visible.map(r => r.wageType))].sort()
  const legendTypes: LabelWageType[] = wageTypesOnScreen.length ? wageTypesOnScreen : ['monthly']
  // Holiday is dropped from the legend when NOBODY on screen observes holidays — an all-daily
  // roster. On a mixed roster it stays, because the monthly half still has them.
  const legend = DISPOSITION_KEYS.filter(k => legendTypes.some(w => dispositionAllowed(k, w))).flatMap(k => {
    const split = WAGE_DEPENDENT_KEYS.includes(k) && legendTypes.length > 1
    return (split ? legendTypes : [legendTypes[0]]).map(w => ({
      key: `${k}:${w}`,
      style: CELL_STYLE[k],
      abbr: dispositionAbbr(k, w),
      text: dispositionLabel(k, w) + (split ? (w === 'daily' ? ' · daily wager' : ' · monthly') : ''),
    }))
  }).concat([{ key: 'unset', style: CELL_STYLE.unset, abbr: dispositionAbbr('unset'), text: 'Undecided' }])

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Grid3x3 className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Attendance Month</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)}
          className="rounded-lg border border-line px-2 py-1 text-sm" />
        {/* No link to the payout sheet: that is plant_manager-only, and this page is open to ops. */}
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}

      {b && (
        <div className={`rounded-lg p-3 text-xs ${blocked
          ? 'border border-warn bg-warn-soft text-warn' : 'border border-good bg-good-soft text-good'}`}>
          {!blocked
            ? 'Every day is accounted for. This month is ready to close.'
            : (
              <ul className="space-y-0.5">
                {totalUnresolved > 0 && <li>{totalUnresolved} day{totalUnresolved > 1 ? 's' : ''} with no decision — these block close.</li>}
                {b.pendingOt > 0 && <li>{b.pendingOt} overtime day{b.pendingOt > 1 ? 's' : ''} undecided — <Link className="underline" to={`/payroll/overtime?month=${month}`}>review overtime</Link>.</li>}
                {/* A pending WFH claim blocks for the same reason pending overtime does: left alone
                    it is either silently forfeited or silently paid. */}
                {b.pendingWfh > 0 && <li>{b.pendingWfh} work-from-home claim{b.pendingWfh > 1 ? 's' : ''} undecided — <Link className="underline" to="/attendance/queue">confirm attendance</Link>.</li>}
                {/* A leave application left waiting is either taken as absence the worker never
                    agreed to, or paid as leave nobody granted. Same argument as a pending WFH claim. */}
                {b.pendingLeave > 0 && <li>{b.pendingLeave} day{b.pendingLeave > 1 ? 's' : ''} of leave applied for and undecided — <Link className="underline" to="/attendance/queue">confirm attendance</Link>.</li>}
                {b.openIrregularities > 0 && <li>{b.openIrregularities} unresolved punch irregularit{b.openIrregularities > 1 ? 'ies' : 'y'} — <Link className="underline" to="/attendance/review">attendance review</Link>.</li>}
                {b.workersWithoutWage.length > 0 && <li>No wage on file for {b.workersWithoutWage.join(', ')} — they would compute to ₹0.</li>}
              </ul>
            )}
        </div>
      )}

      {/* Leave WARNINGS, kept visually apart from the blockers above because they are not blockers:
          a negative balance is allowed by design, and an unconfigured accrual start is a setup gap.
          Neither may make a month unclosable, and neither should turn the panel above amber. */}
      {b && (b.negativeLeaveBalances.length > 0 || b.leaveAccrualUnconfigured) && (
        <div className="rounded-lg border border-line bg-surface p-3 text-xs text-ink-soft">
          <ul className="space-y-0.5">
            {b.leaveAccrualUnconfigured && (
              <li>Leave accrual has no start month set, so no balances are being credited — <Link className="underline" to="/hr/leave">leave balances</Link>.</li>
            )}
            {b.negativeLeaveBalances.length > 0 && (
              <li>
                {b.negativeLeaveBalances.join(', ')} {b.negativeLeaveBalances.length > 1 ? 'have' : 'has'} taken
                more leave than accrued. That is allowed and does not block this month.
              </li>
            )}
          </ul>
        </div>
      )}

      <WageTypeTabs tab={activeTab} onPick={setTab} counts={counts} flags={unresolvedBy} />

      {/* Wide content scrolls inside its own container so the page body never scrolls sideways. */}
      <div className="overflow-x-auto rounded-lg bg-surface shadow-sm">
        <table className="min-w-max text-xs">
          <thead>
            <tr className="border-b border-line-soft">
              <th className="sticky left-0 z-10 bg-surface-solid px-3 py-2 text-left font-medium text-ink-soft">Worker</th>
              {grid?.dates.map(d => (
                <th key={d} className="px-1 py-2 font-normal text-ink-faint">
                  <button onClick={() => setBulk({ date: d })} className="hover:text-ink"
                    title={`Apply to this day for every ${activeTab === 'daily' ? 'daily wager' : 'monthly employee'} shown`}>
                    {dayNum(d)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map(row => {
              const byDate = new Map(row.cells.map(c => [c.date, c]))
              return (
                <tr key={row.userId} className="border-b border-line-soft">
                  <td className="sticky left-0 z-10 bg-surface-solid px-3 py-1.5 whitespace-nowrap">
                    <button onClick={() => setBulk({ userId: row.userId })} className="font-medium text-ink hover:underline">
                      {row.userName}
                    </button>
                    {row.unresolved > 0 && <span className="ml-2 text-[10px] text-bad">{row.unresolved}</span>}
                  </td>
                  {dates.map(d => {
                    const c = byDate.get(d)
                    if (!c) {
                      // Outside the employment window — not a gap in attendance.
                      return <td key={d} className="px-1 py-1.5"><div className="h-6 w-6 rounded bg-surface-alt" /></td>
                    }
                    const key = c.disposition ?? 'unset'
                    return (
                      <td key={d} className="px-1 py-1.5">
                        <button
                          onClick={() => setSel({ cell: c, userName: row.userName, wageType: row.wageType })}
                          title={`${d} · ${c.disposition ? dispositionLabel(c.disposition, row.wageType) : 'Undecided'}${otUnsettled(c.otStatus) ? ` · OT ${OT_STATUS_LABELS[c.otStatus].toLowerCase()}` : ''}`}
                          className={`relative h-6 w-6 rounded text-[10px] font-medium ${CELL_STYLE[key]}`}
                        >
                          {dispositionAbbr(key, row.wageType)}
                          {otUnsettled(c.otStatus) && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-warn" />}
                        </button>
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap gap-3 text-[11px] text-ink-soft">
        {legend.map(l => (
          <span key={l.key} className="flex items-center gap-1">
            <span className={`inline-flex h-4 w-4 items-center justify-center rounded ${l.style}`}>{l.abbr}</span>
            {l.text}
          </span>
        ))}
      </div>

      {/* Single-cell editor. Overtime is a second, independent decision on the same day — shown below
          the disposition choices, not merged with them, and only to roles the server would actually
          let mark it (OT_MARK_ROLES). */}
      {sel && (
        <Picker
          title={`${sel.userName} · ${sel.cell.date}`}
          subtitle={sel.cell.dispositionSource === 'human' ? `Set by ${sel.cell.dispositionByName || 'a supervisor'}` : 'Set automatically'}
          wageType={sel.wageType}
          leaveTracking={grid?.leaveTracking ?? false}
          canMarkWfh={canMarkWfh}
          onPick={applyOne}
          onClose={() => setSel(null)}
          extra={canMarkOt ? (
            <OtEditor
              cell={sel.cell}
              onChanged={day => {
                setSel(s => s ? {
                  ...s,
                  cell: {
                    ...s.cell,
                    otMinutes: day.otMinutes, otSource: day.otSource, otStatus: day.otStatus,
                    otApprovedMinutes: day.otApprovedMinutes,
                  },
                } : s)
                void load()
              }}
            />
          ) : undefined}
        />
      )}

      {/* Bulk editor. Only fills days that are still undecided — a bulk action must never quietly
          overwrite a supervisor's decision, which at this scale would be invisible.
          A ROW bulk is one worker, so its choices can be labelled for that worker's pay model. A
          COLUMN bulk is every worker at once and has no single wage type, so it falls back to the
          monthly wording — the documented default for a screen with no one worker in view. */}
      {bulk && (
        <Picker
          title={bulk.date
            ? `${WAGE_TAB_LABELS[activeTab]} · ${bulk.date}`
            : `${allRows.find(r => r.userId === bulk.userId)?.userName} · whole month`}
          subtitle="Fills only the days still undecided — existing decisions are left alone."
          wageType={bulk.userId ? allRows.find(r => r.userId === bulk.userId)?.wageType : activeTab}
          leaveTracking={grid?.leaveTracking ?? false}
          canMarkWfh={canMarkWfh}
          onPick={applyBulk}
          onClose={() => setBulk(null)}
        />
      )}
    </div>
  )
}

function Picker({ title, subtitle, wageType = 'monthly', leaveTracking = false, canMarkWfh = false, onPick, onClose, extra }: {
  title: string
  subtitle: string
  /** Whose pay model the choices are being described in. Omitted where the action spans a mixed
   *  roster (a whole-column bulk), which is exactly when the monthly default is the right one. */
  wageType?: LabelWageType
  /** Whether paid leave draws on a balance in this org. When it does, a monthly employee's paid
   *  leave has to say WHICH balance — the server requires it, so the picker asks for it. */
  leaveTracking?: boolean
  /** Plant manager / HR: offer Work from home (monthly employees only, via dispositionAllowed). */
  canMarkWfh?: boolean
  onPick:(d: Disposition, reason?: UnauthorisedReason, leaveType?: LeaveType) => void
  onClose: () => void
  extra?: React.ReactNode
}) {
  const [pending, setPending] = useState<Disposition | null>(null)

  // A daily wager's leave draws on nothing (they earn per day present), so they are never asked.
  const needsLeaveType = leaveTracking && wageType !== 'daily'

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/30 p-4 sm:items-center" onClick={onClose}>
      <div className="w-full max-w-md rounded-lg bg-surface-solid p-4 shadow-lg" onClick={e => e.stopPropagation()}>
        <p className="font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-[11px] text-ink-faint">{subtitle}</p>

        {pending === 'approved_leave' ? (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-ink-soft">Which balance does this come out of?</p>
            <div className="flex flex-wrap gap-2">
              {LEAVE_TYPES.map(t => (
                <button key={t} onClick={() => onPick('approved_leave', undefined, t)}
                  className="rounded-lg border border-accent px-2.5 py-1 text-xs text-accent hover:bg-accent-soft">
                  {LEAVE_TYPE_LABELS[t]}
                </button>
              ))}
            </div>
            {/* The balance is allowed to go negative — leave is granted on the approver's
                judgement, not on what the ledger says. So this asks which balance, never whether
                there is one. */}
          </div>
        ) : pending === 'unauthorised_leave' ? (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-ink-soft">
              {wageType === 'daily'
                // A daily wager earns only for days present, so there is no deduction to be the
                // same — saying there is would describe a payslip they never receive.
                ? 'Reason — recorded for the record; the day is unpaid either way.'
                : 'Reason — recorded for the record; the deduction is the same either way.'}
            </p>
            <div className="flex flex-wrap gap-2">
              {REASONS.map(r => (
                <button key={r} onClick={() => onPick('unauthorised_leave', r)}
                  className="rounded-lg border border-warn px-2.5 py-1 text-xs text-warn hover:bg-warn-soft">
                  {REASON_LABELS[r]}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {(canMarkWfh ? WFH_CHOICES : CHOICES).filter(d => dispositionAllowed(d, wageType)).map(d => (
              <button key={d}
                onClick={() => (
                  d === 'unauthorised_leave' || (d === 'approved_leave' && needsLeaveType)
                    ? setPending(d)
                    : onPick(d)
                )}
                className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft hover:bg-surface-alt">
                {dispositionLabel(d, wageType)}
              </button>
            ))}
          </div>
        )}

        {extra}

        <button onClick={onClose} className="mt-4 text-xs text-ink-soft hover:underline">Cancel</button>
      </div>
    </div>
  )
}

// Types the day's overtime minutes by hand — including on a day with no punches at all (5.2: "HR, a
// supervisor, or a manager can also mark or adjust OT on any day"). Marking is not approving: this
// always lands as 'pending' for an approver to decide, never pays anything itself. 0 clears it.
function OtEditor({ cell, onChanged }: { cell: GridCell; onChanged: (day: AttendanceDay) => void }) {
  const [minutes, setMinutes] = useState(String(cell.otMinutes))
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => { setMinutes(String(cell.otMinutes)); setNote('') }, [cell._id, cell.otMinutes])

  async function save(value: number) {
    setBusy(true); setErr('')
    try {
      const { day } = await markOvertime(cell._id, { minutes: value, note: note || undefined })
      onChanged(day)
      setNote('')
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  const locked = cell.otStatus === 'approved'

  return (
    <div className="mt-4 border-t border-line-soft pt-3">
      <p className="text-xs font-medium text-ink-soft">Overtime</p>
      <p className="mt-0.5 text-[11px] text-ink-faint">
        {cell.otMinutes > 0
          ? `${fmtDuration(cell.otMinutes)} recorded (${cell.otSource === 'human' ? 'typed in' : 'from punches'}) · ${OT_STATUS_LABELS[cell.otStatus]}`
          : 'No overtime recorded'}
      </p>

      {locked ? (
        <p className="mt-1 text-[11px] text-warn">Already approved — revisit from the overtime approval screen.</p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input type="number" min={0} value={minutes} onChange={e => setMinutes(e.target.value)}
            className="w-20 rounded-lg border border-line px-2 py-1 text-xs text-right tabular-nums" />
          <span className="text-[11px] text-ink-faint">minutes</span>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
            className="min-w-[8rem] flex-1 rounded-lg border border-line px-2 py-1 text-xs" />
          <button
            onClick={() => { const m = Number(minutes); if (Number.isFinite(m) && m >= 0) void save(m) }}
            disabled={busy || !Number.isFinite(Number(minutes)) || Number(minutes) < 0}
            className="rounded-lg bg-good px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
          >
            Save
          </button>
          {cell.otMinutes > 0 && (
            <button onClick={() => { setMinutes('0'); void save(0) }} disabled={busy}
              className="text-[11px] text-ink-soft hover:underline disabled:opacity-40">
              Clear
            </button>
          )}
        </div>
      )}
      {err && <p className="mt-1 text-[11px] text-bad">{err}</p>}
    </div>
  )
}
