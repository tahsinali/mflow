import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Grid3x3 } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { setDisposition, DISPOSITION_LABELS, REASON_LABELS, type Disposition, type UnauthorisedReason } from '../attendance/api'
import { fetchGrid, bulkDisposition, CELL_STYLE, CELL_ABBR, type MonthGrid, type GridCell } from './api'

// The ops-manager month grid: workers × days.
//
// This is a REVIEW surface, not the place the work gets done. The supervisor clears each day in
// "Attendance to Confirm" while it's fresh; by the time a month is opened here it should be almost
// entirely green. A wall of red means the daily loop has lapsed — which is exactly the failure this
// design exists to prevent, so the unresolved count is stated plainly rather than left to be
// inferred from the colours.

const lastMonth = () => {
  const d = new Date()
  d.setDate(0)
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
}

const dayNum = (d: string) => Number(d.slice(8, 10))

const CHOICES: Disposition[] = ['present', 'approved_leave', 'unauthorised_leave', 'weekly_off', 'holiday']
const REASONS = Object.keys(REASON_LABELS) as UnauthorisedReason[]

export default function MonthGridPage() {
  const [month, setMonth] = useState(lastMonth())
  const [grid, setGrid] = useState<MonthGrid | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [sel, setSel] = useState<{ cell: GridCell; userName: string } | null>(null)
  const [bulk, setBulk] = useState<{ userId?: string; date?: string } | null>(null)

  const load = useCallback(async () => {
    setErr('')
    try { setGrid(await fetchGrid(month)) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); void load() }, [load])

  async function applyOne(d: Disposition, reason?: UnauthorisedReason) {
    if (!sel) return
    try {
      await setDisposition(sel.cell._id, { disposition: d, unauthorisedReason: reason })
      setSel(null)
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
  }

  async function applyBulk(d: Disposition, reason?: UnauthorisedReason) {
    if (!bulk || !grid) return
    try {
      const dates = bulk.date ? [bulk.date] : grid.dates
      const userIds = bulk.userId ? [bulk.userId] : undefined
      await bulkDisposition(month, { dates, userIds, disposition: d, unauthorisedReason: reason })
      setBulk(null)
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
  }

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>

  const b = grid?.blockers
  const totalUnresolved = grid?.rows.reduce((s, r) => s + r.unresolved, 0) ?? 0

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Grid3x3 className="h-5 w-5 text-gray-500" />
        <h1 className="font-semibold text-gray-900">Attendance Month</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)}
          className="rounded-lg border border-gray-200 px-2 py-1 text-sm" />
        {/* No link to the payout sheet: that is plant_manager-only, and this page is open to ops. */}
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      {b && (
        <div className={`rounded-lg p-3 text-xs ${totalUnresolved || b.pendingOt || b.openIrregularities || b.workersWithoutWage.length
          ? 'border border-amber-200 bg-amber-50 text-amber-900' : 'border border-teal-200 bg-teal-50 text-teal-900'}`}>
          {totalUnresolved === 0 && !b.pendingOt && !b.openIrregularities && !b.workersWithoutWage.length
            ? 'Every day is accounted for. This month is ready to close.'
            : (
              <ul className="space-y-0.5">
                {totalUnresolved > 0 && <li>{totalUnresolved} day{totalUnresolved > 1 ? 's' : ''} with no decision — these block close.</li>}
                {b.pendingOt > 0 && <li>{b.pendingOt} overtime day{b.pendingOt > 1 ? 's' : ''} undecided — <Link className="underline" to={`/payroll/overtime?month=${month}`}>review overtime</Link>.</li>}
                {b.openIrregularities > 0 && <li>{b.openIrregularities} unresolved punch irregularit{b.openIrregularities > 1 ? 'ies' : 'y'} — <Link className="underline" to="/attendance/review">attendance review</Link>.</li>}
                {b.workersWithoutWage.length > 0 && <li>No wage on file for {b.workersWithoutWage.join(', ')} — they would compute to ₹0.</li>}
              </ul>
            )}
        </div>
      )}

      {/* Wide content scrolls inside its own container so the page body never scrolls sideways. */}
      <div className="overflow-x-auto rounded-lg bg-white shadow-sm">
        <table className="min-w-max text-xs">
          <thead>
            <tr className="border-b border-gray-100">
              <th className="sticky left-0 z-10 bg-white px-3 py-2 text-left font-medium text-gray-600">Worker</th>
              {grid?.dates.map(d => (
                <th key={d} className="px-1 py-2 font-normal text-gray-400">
                  <button onClick={() => setBulk({ date: d })} className="hover:text-gray-900" title="Apply to this day for everyone">
                    {dayNum(d)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {grid?.rows.map(row => {
              const byDate = new Map(row.cells.map(c => [c.date, c]))
              return (
                <tr key={row.userId} className="border-b border-gray-50">
                  <td className="sticky left-0 z-10 bg-white px-3 py-1.5 whitespace-nowrap">
                    <button onClick={() => setBulk({ userId: row.userId })} className="font-medium text-gray-800 hover:underline">
                      {row.userName}
                    </button>
                    {row.unresolved > 0 && <span className="ml-2 text-[10px] text-red-600">{row.unresolved}</span>}
                  </td>
                  {grid.dates.map(d => {
                    const c = byDate.get(d)
                    if (!c) {
                      // Outside the employment window — not a gap in attendance.
                      return <td key={d} className="px-1 py-1.5"><div className="h-6 w-6 rounded bg-gray-50" /></td>
                    }
                    const key = c.disposition ?? 'unset'
                    return (
                      <td key={d} className="px-1 py-1.5">
                        <button
                          onClick={() => setSel({ cell: c, userName: row.userName })}
                          title={`${d} · ${c.disposition ? DISPOSITION_LABELS[c.disposition] : 'Undecided'}${c.otStatus === 'pending' ? ' · OT pending' : ''}`}
                          className={`relative h-6 w-6 rounded text-[10px] font-medium ${CELL_STYLE[key]}`}
                        >
                          {CELL_ABBR[key]}
                          {c.otStatus === 'pending' && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500" />}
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

      <div className="flex flex-wrap gap-3 text-[11px] text-gray-500">
        {Object.entries(CELL_ABBR).map(([k, v]) => (
          <span key={k} className="flex items-center gap-1">
            <span className={`inline-flex h-4 w-4 items-center justify-center rounded ${CELL_STYLE[k]}`}>{v}</span>
            {k === 'unset' ? 'Undecided' : DISPOSITION_LABELS[k as Disposition]}
          </span>
        ))}
      </div>

      {/* Single-cell editor */}
      {sel && (
        <Picker
          title={`${sel.userName} · ${sel.cell.date}`}
          subtitle={sel.cell.dispositionSource === 'human' ? `Set by ${sel.cell.dispositionByName || 'a supervisor'}` : 'Set automatically'}
          onPick={applyOne}
          onClose={() => setSel(null)}
        />
      )}

      {/* Bulk editor. Only fills days that are still undecided — a bulk action must never quietly
          overwrite a supervisor's decision, which at this scale would be invisible. */}
      {bulk && (
        <Picker
          title={bulk.date ? `All workers · ${bulk.date}` : `${grid?.rows.find(r => r.userId === bulk.userId)?.userName} · whole month`}
          subtitle="Fills only the days still undecided — existing decisions are left alone."
          onPick={applyBulk}
          onClose={() => setBulk(null)}
        />
      )}
    </div>
  )
}

function Picker({ title, subtitle, onPick, onClose }: {
  title: string
  subtitle: string
  onPick: (d: Disposition, reason?: UnauthorisedReason) => void
  onClose: () => void
}) {
  const [pending, setPending] = useState<Disposition | null>(null)

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/30 p-4 sm:items-center" onClick={onClose}>
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-lg" onClick={e => e.stopPropagation()}>
        <p className="font-medium text-gray-900">{title}</p>
        <p className="mt-0.5 text-[11px] text-gray-400">{subtitle}</p>

        {pending === 'unauthorised_leave' ? (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-gray-600">Reason — recorded for the record; the deduction is the same either way.</p>
            <div className="flex flex-wrap gap-2">
              {REASONS.map(r => (
                <button key={r} onClick={() => onPick('unauthorised_leave', r)}
                  className="rounded-lg border border-amber-300 px-2.5 py-1 text-xs text-amber-900 hover:bg-amber-50">
                  {REASON_LABELS[r]}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {CHOICES.map(d => (
              <button key={d}
                onClick={() => (d === 'unauthorised_leave' ? setPending(d) : onPick(d))}
                className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                {DISPOSITION_LABELS[d]}
              </button>
            ))}
          </div>
        )}

        <button onClick={onClose} className="mt-4 text-xs text-gray-500 hover:underline">Cancel</button>
      </div>
    </div>
  )
}
