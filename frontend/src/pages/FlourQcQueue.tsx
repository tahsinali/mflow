import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'

// Plan-driven milling (Task 9/11): the QM's flour QC queue. Job-less production runs (siever's
// POST /production/runs, Task 6/7) land here `status:'pending'`, grouped by (variety,
// plannedForDay) — one QM reading covers the whole group, same pooled-check idiom used for grain/
// intermediate QC elsewhere (GrainInspectionQueuePage). "Pass & release" makes the group drawable
// into the shared flour pool; "Hold" pulls it aside for disposition (FlourHeld) and — like every
// food-safety hold in this app — REQUIRES a reason the backend rejects empty. Today only: a QM
// works this queue live, not a backlog, mirroring PlanBoard/ProductionRun's day-scoped model.

interface PendingGroup { variety: string; day: string; lotCount: number; totalKg: number }

// IST day key, matching the convention used elsewhere (PlanBoard, ProductionRun, AllTasksPage).
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
const keyOf = (g: { variety: string; day: string }) => `${g.variety}::${g.day}`

interface RowState { moisturePct: string; holding: boolean; reason: string }
const EMPTY_ROW: RowState = { moisturePct: '', holding: false, reason: '' }

export default function FlourQcQueue() {
  const [day] = useState(todayIST)
  const [groups, setGroups] = useState<PendingGroup[]>([])
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async () => {
    setError(null)
    try {
      const res = await apiGet<PendingGroup[]>(`/production/qc-queue?day=${encodeURIComponent(day)}`)
      setGroups(res)
      // Seed row state for newly-seen groups only — never clobber an in-progress edit on a group
      // that's still on the list (e.g. after a failed action for a different row).
      setRows(prev => {
        const next = { ...prev }
        for (const g of res) { if (!next[keyOf(g)]) next[keyOf(g)] = { ...EMPTY_ROW } }
        return next
      })
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const patchRow = (key: string, patch: Partial<RowState>) =>
    setRows(prev => ({ ...prev, [key]: { ...(prev[key] ?? EMPTY_ROW), ...patch } }))

  const release = async (g: PendingGroup) => {
    const key = keyOf(g)
    const row = rows[key] ?? EMPTY_ROW
    const moisturePct = row.moisturePct.trim() === '' ? undefined : Number(row.moisturePct)
    setBusyKey(key)
    setError(null)
    try {
      await apiPost('/production/qc/release', { variety: g.variety, day: g.day, moisturePct })
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setBusyKey(null)
    }
  }

  const hold = async (g: PendingGroup) => {
    const key = keyOf(g)
    const reason = (rows[key]?.reason ?? '').trim()
    if (!reason) return
    setBusyKey(key)
    setError(null)
    try {
      await apiPost('/production/qc/hold', { variety: g.variety, day: g.day, reason })
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setBusyKey(null)
    }
  }

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900 text-lg">Flour QC Queue</h1>
        {groups.length > 0 && <span className="text-sm text-red-600 font-medium">{groups.length} awaiting</span>}
      </div>
      <p className="text-xs text-gray-400 -mt-2">
        {day} — today's job-less flour, grouped by variety. One reading covers the whole group: pass &
        release makes it drawable, hold pulls it aside for disposition.
      </p>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}

      {groups.length === 0 ? (
        <div className="bg-white rounded-lg p-6 shadow-sm text-center">
          <p className="text-sm text-gray-500">Nothing pending. 🎉</p>
          <p className="text-[11px] text-gray-400 mt-1">New groups appear here as sievers record flour against today's plan.</p>
        </div>
      ) : (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
          {groups.map(g => {
            const key = keyOf(g)
            const row = rows[key] ?? EMPTY_ROW
            const busy = busyKey === key
            return (
              <div key={key} className="border-t first:border-t-0 pt-3 first:pt-0 space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium text-gray-900">{g.variety}</span>
                  <span className="text-xs text-gray-500">{g.lotCount} lot{g.lotCount === 1 ? '' : 's'} · {g.totalKg} kg</span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-[11px] text-gray-500 flex items-center gap-1">
                    Moisture
                    <input type="number" min={0} step="0.1" value={row.moisturePct}
                      onChange={e => patchRow(key, { moisturePct: e.target.value })}
                      className="w-20 border border-gray-200 rounded px-2 py-1 text-sm text-right tabular-nums" /> %
                  </label>
                  <button onClick={() => release(g)} disabled={busy}
                    className="bg-green-700 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                    {busy ? 'Saving…' : 'Pass & release'}
                  </button>
                  {!row.holding && (
                    <button onClick={() => patchRow(key, { holding: true })} disabled={busy}
                      className="bg-white border border-red-300 text-red-700 rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                      Hold
                    </button>
                  )}
                </div>

                {row.holding && (
                  <div className="flex flex-wrap items-center gap-2 pl-1">
                    <input type="text" placeholder="Reason for hold (required)" value={row.reason}
                      onChange={e => patchRow(key, { reason: e.target.value })}
                      className="flex-1 min-w-[10rem] border border-gray-200 rounded px-2 py-1.5 text-sm" />
                    <button onClick={() => hold(g)} disabled={busy || !row.reason.trim()}
                      className="bg-red-600 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                      {busy ? 'Saving…' : 'Confirm hold'}
                    </button>
                    <button onClick={() => patchRow(key, { holding: false, reason: '' })} disabled={busy}
                      className="border border-gray-300 text-gray-700 rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
