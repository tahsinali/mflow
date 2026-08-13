import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import PSDTable from '../tasks/fields/PSDTable'
import { emptyPsdValues, evaluatePSD } from '../tasks/fields/psdFields'
import type { PsdSpec, PsdValues } from '../tasks/fields/psdFields'

// Plan-driven milling (Task 9/11): the QM's flour QC queue. Job-less production runs (siever's
// POST /production/runs, Task 6/7) land here `status:'pending'`, grouped by (variety,
// plannedForDay) — one QM reading covers the whole group, same pooled-check idiom used for grain/
// intermediate QC elsewhere (GrainInspectionQueuePage). "Pass & release" makes the group drawable
// into the shared flour pool; "Hold" pulls it aside for disposition (FlourHeld) and — like every
// food-safety hold in this app — REQUIRES a reason the backend rejects empty.
//
// Phase 3: PSD is a separate, optional reading per group, enterable any time up to the group's
// best-before — whether it's still pending or already released (back-fill). The queue therefore
// spans every non-expired day, not just today: "Awaiting release" (status pending) and
// "Released — PSD open" (status released, PSD can still be recorded). Expired groups never appear —
// the backend drops them outright once past `expiresAt`.

interface QcQueueGroup {
  variety: string
  day: string
  status: 'pending' | 'released'
  lotCount: number
  totalKg: number
  moisturePct?: number
  psd?: { psdResult: 'pass' | 'fail' | 'not_tested'; fractions?: Record<string, number>; totalRecovery?: number; reason?: string }
  expiresAt?: string
}

const keyOf = (g: { variety: string; day: string }) => `${g.variety}::${g.day}`

interface RowState { moisturePct: string; holding: boolean; reason: string }
const EMPTY_ROW: RowState = { moisturePct: '', holding: false, reason: '' }

interface PsdRowState { open: boolean; values: PsdValues; notTested: boolean; reason: string }
const emptyPsdRow = (): PsdRowState => ({ open: false, values: emptyPsdValues(), notTested: false, reason: '' })

const PSD_BADGE: Record<'pass' | 'fail' | 'not_tested', string> = {
  pass: 'bg-green-50 text-green-700 border-green-200',
  fail: 'bg-red-50 text-red-700 border-red-200',
  not_tested: 'bg-gray-100 text-gray-500 border-gray-200',
}

export default function FlourQcQueue() {
  const [groups, setGroups] = useState<QcQueueGroup[]>([])
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const [psdRows, setPsdRows] = useState<Record<string, PsdRowState>>({})
  const [specs, setSpecs] = useState<Record<string, PsdSpec | null>>({})
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [psdBusyKey, setPsdBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async () => {
    setError(null)
    try {
      const res = await apiGet<QcQueueGroup[]>('/production/qc-queue')
      setGroups(res)
      // Seed row state for newly-seen groups only — never clobber an in-progress edit on a group
      // that's still on the list (e.g. after a failed action for a different row).
      setRows(prev => {
        const next = { ...prev }
        for (const g of res) { if (!next[keyOf(g)]) next[keyOf(g)] = { ...EMPTY_ROW } }
        return next
      })
      setPsdRows(prev => {
        const next = { ...prev }
        for (const g of res) { if (!next[keyOf(g)]) next[keyOf(g)] = emptyPsdRow() }
        return next
      })
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const patchRow = (key: string, patch: Partial<RowState>) =>
    setRows(prev => ({ ...prev, [key]: { ...(prev[key] ?? EMPTY_ROW), ...patch } }))
  const patchPsdRow = (key: string, patch: Partial<PsdRowState>) =>
    setPsdRows(prev => ({ ...prev, [key]: { ...(prev[key] ?? emptyPsdRow()), ...patch } }))

  const release = async (g: QcQueueGroup) => {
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

  const hold = async (g: QcQueueGroup) => {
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

  const toggleExpander = async (g: QcQueueGroup) => {
    const key = keyOf(g)
    const opening = !(psdRows[key]?.open ?? false)
    patchPsdRow(key, { open: opening })
    if (opening && specs[g.variety] === undefined) {
      try {
        const cfg = await apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${g.variety}`)
        setSpecs(prev => ({ ...prev, [g.variety]: cfg.psdSpec ?? null }))
      } catch {
        setSpecs(prev => ({ ...prev, [g.variety]: null }))
      }
    }
  }

  const savePsd = async (g: QcQueueGroup) => {
    const key = keyOf(g)
    const row = psdRows[key] ?? emptyPsdRow()
    const spec = specs[g.variety]
    setPsdBusyKey(key)
    setError(null)
    try {
      if (row.notTested) {
        await apiPost('/production/qc/psd', {
          variety: g.variety, day: g.day, psdResult: 'not_tested', reason: row.reason.trim() || undefined,
        })
      } else if (spec) {
        const e = evaluatePSD(spec, row.values)
        await apiPost('/production/qc/psd', {
          variety: g.variety, day: g.day, psdResult: e.psdResult, fractions: e.fractions, totalRecovery: e.totalRecovery,
        })
      } else {
        return
      }
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setPsdBusyKey(null)
    }
  }

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>

  const pending = groups.filter(g => g.status === 'pending')
  const released = groups.filter(g => g.status === 'released')

  const renderPsdExpander = (g: QcQueueGroup) => {
    const key = keyOf(g)
    const row = psdRows[key] ?? emptyPsdRow()
    const spec = specs[g.variety]
    const psdBusy = psdBusyKey === key
    const complete = row.notTested || (!!spec && evaluatePSD(spec, row.values).complete)

    return (
      <div className="pl-1">
        <button onClick={() => toggleExpander(g)}
          className="text-xs text-gray-500 flex items-center gap-1.5">
          <span>{row.open ? '▾' : '▸'}</span>
          PSD
          {g.psd && (
            <span className={`text-[10px] font-semibold border rounded px-1.5 py-0.5 ${PSD_BADGE[g.psd.psdResult]}`}>
              {g.psd.psdResult === 'not_tested' ? 'not tested' : g.psd.psdResult.toUpperCase()}
            </span>
          )}
        </button>

        {row.open && (
          <div className="mt-2 space-y-2 bg-gray-50 rounded-lg p-3">
            {spec === undefined ? (
              <p className="text-xs text-gray-400">Loading spec…</p>
            ) : row.notTested ? null : spec ? (
              <PSDTable spec={spec} values={row.values} onChange={v => patchPsdRow(key, { values: v })} />
            ) : (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                ⚠ PSD spec not configured for {g.variety}. Ask a manager to configure it, or proceed without test.
              </p>
            )}

            <label className="flex items-center gap-2 text-xs text-gray-600">
              <input type="checkbox" checked={row.notTested}
                onChange={e => patchPsdRow(key, { notTested: e.target.checked })} />
              Proceed without test
            </label>
            {row.notTested && (
              <input type="text" placeholder="Reason (optional)" value={row.reason}
                onChange={e => patchPsdRow(key, { reason: e.target.value })}
                className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm" />
            )}

            <button onClick={() => savePsd(g)} disabled={psdBusy || !complete}
              className="bg-gray-800 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
              {psdBusy ? 'Saving…' : 'Save PSD'}
            </button>
          </div>
        )}
      </div>
    )
  }

  const renderGroup = (g: QcQueueGroup) => {
    const key = keyOf(g)
    const row = rows[key] ?? EMPTY_ROW
    const busy = busyKey === key
    return (
      <div key={key} className="border-t first:border-t-0 pt-3 first:pt-0 space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-sm font-medium text-gray-900">{g.variety}</span>
          <span className="text-xs text-gray-500">{g.day} · {g.lotCount} lot{g.lotCount === 1 ? '' : 's'} · {g.totalKg} kg</span>
        </div>

        {g.status === 'pending' && (
          <>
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
          </>
        )}

        {renderPsdExpander(g)}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900 text-lg">Flour QC Queue</h1>
        {pending.length > 0 && <span className="text-sm text-red-600 font-medium">{pending.length} awaiting</span>}
      </div>
      <p className="text-xs text-gray-400 -mt-2">
        Job-less flour, grouped by variety + day. One reading covers the whole group: pass & release
        makes it drawable, hold pulls it aside for disposition. PSD is optional and can be entered any
        time up to the flour's best-before, even after release.
      </p>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}

      <div className="space-y-2">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Awaiting release</h2>
        {pending.length === 0 ? (
          <div className="bg-white rounded-lg p-6 shadow-sm text-center">
            <p className="text-sm text-gray-500">Nothing pending. 🎉</p>
            <p className="text-[11px] text-gray-400 mt-1">New groups appear here as sievers record flour against the plan.</p>
          </div>
        ) : (
          <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
            {pending.map(renderGroup)}
          </div>
        )}
      </div>

      {released.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Released — PSD open</h2>
          <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
            {released.map(renderGroup)}
          </div>
        </div>
      )}
    </div>
  )
}
