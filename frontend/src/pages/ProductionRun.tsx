import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'

// Plan-driven milling (Task 7): siever's per-grain-lot production card. Records ONE run per
// physical grain lot — grain in, flour + choker out — directly against the variety pool (Task 6's
// POST /production/runs), with no per-job task card for new flour (old in-flight `siever_sieve_run`
// task cards for legacy jobs are untouched — see TaskQueue/forms). Dead simple by design: no
// warnings, no proposals, just entry + a read-only mass-balance hint. Variety choice is driven by
// today's Mill Plan (Task 4/5, same /plan endpoint PlanBoard uses); grain lot choice defaults to the
// FEFO-suggested lot — the first item openGrainLotsForVariety returns.

interface PlanLine { variety: string; targetKg: number }
interface ProgressEntry { producedKg: number; toGoKg: number }
type Progress = Record<string, ProgressEntry>
interface Variety { key: string; name: string }
interface PlanResponse { day: string; lines: PlanLine[]; progress: Progress; varieties: Variety[] }

// Money/vendor-blind by construction server-side (services/production.ts) — no cost fields here.
interface GrainLot {
  _id: string
  lotId: string
  rawMaterialId: string
  receivedAt?: string
  qtyReceived: number
  status: string
  expiresAt?: string
  remaining: number
}

interface Condition { odourOk: boolean; visualOk: boolean; note: string }

// IST day key, matching the convention used elsewhere on the frontend (PlanBoard, AllTasksPage).
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

const EMPTY_ENTRY = { grainUsedKg: '', flourKg: '', drumCount: '', chokerKg: '' }
const DEFAULT_CONDITION: Condition = { odourOk: true, visualOk: true, note: '' }

export default function ProductionRun() {
  const [day] = useState(todayIST)
  const [lines, setLines] = useState<PlanLine[]>([])
  const [progress, setProgress] = useState<Progress>({})
  const [varieties, setVarieties] = useState<Variety[]>([])
  const [loadingPlan, setLoadingPlan] = useState(true)

  const [variety, setVariety] = useState('')
  const [lots, setLots] = useState<GrainLot[]>([])
  const [lotId, setLotId] = useState('')
  const [loadingLots, setLoadingLots] = useState(false)

  const [entry, setEntry] = useState(EMPTY_ENTRY)
  const [checkCondition, setCheckCondition] = useState(false)
  const [condition, setCondition] = useState<Condition>(DEFAULT_CONDITION)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)

  useEffect(() => {
    (async () => {
      setLoadingPlan(true)
      setError(null)
      try {
        const res = await apiGet<PlanResponse>(`/plan?day=${encodeURIComponent(day)}`)
        setLines(res.lines)
        setProgress(res.progress)
        setVarieties(res.varieties)
        // Default to the first variety on today's plan (the suggestion), else the first milled
        // variety — so the siever can ALWAYS record a run, even before the manager sets the plan
        // (the plan is advisory; a production run is a fact that doesn't depend on it).
        setVariety(prev => prev || res.lines[0]?.variety || res.varieties[0]?.key || '')
      } catch (e) {
        setError(apiErrorMessage(e))
      } finally {
        setLoadingPlan(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // FEFO list for the chosen variety — refetched whenever the variety changes, and again after a
  // save (the lot just drawn from has a new `remaining`) or an explicit "New grain lot".
  const loadLots = async (v: string) => {
    if (!v) { setLots([]); setLotId(''); return }
    setLoadingLots(true)
    setError(null)
    try {
      const res = await apiGet<GrainLot[]>(`/production/grain-lots?variety=${encodeURIComponent(v)}`)
      setLots(res)
      setLotId(res[0]?._id ?? '')
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoadingLots(false)
    }
  }
  useEffect(() => { loadLots(variety) }, [variety]) // eslint-disable-line react-hooks/exhaustive-deps

  // "New grain lot": clear the entry fields and re-pick the FEFO-suggested lot for the SAME
  // variety — for moving on to the next physical grain lot, not a different variety.
  const resetForNewLot = () => {
    setEntry(EMPTY_ENTRY)
    setCheckCondition(false)
    setCondition(DEFAULT_CONDITION)
    setSaved(null)
    loadLots(variety)
  }

  const save = async () => {
    setError(null)
    setSaved(null)
    const grainUsedKg = Number(entry.grainUsedKg)
    const flourKg = Number(entry.flourKg)
    const chokerKg = entry.chokerKg === '' ? 0 : Number(entry.chokerKg)
    const drumCount = entry.drumCount === '' ? undefined : Number(entry.drumCount)
    if (!variety) { setError('Pick a variety first.'); return }
    if (!lotId) { setError('Pick a grain lot first.'); return }
    if (!(grainUsedKg > 0)) { setError('Enter grain used (kg).'); return }
    if (!(flourKg > 0)) { setError('Enter flour out (kg).'); return }
    setSaving(true)
    try {
      await apiPost('/production/runs', {
        variety,
        grainLotId: lotId,
        grainUsedKg,
        flourKg,
        chokerKg,
        drumCount,
        plannedForDay: day,
        grainCondition: checkCondition
          ? { odourOk: condition.odourOk, visualOk: condition.visualOk, note: condition.note.trim() || undefined }
          : undefined,
      })
      setSaved(`Saved — ${grainUsedKg} kg grain → ${flourKg} kg flour + ${chokerKg} kg choker.`)
      setEntry(EMPTY_ENTRY)
      setCheckCondition(false)
      setCondition(DEFAULT_CONDITION)
      // Re-pull the plan (progress moved) and the lot list (remaining moved) for this variety.
      const planRes = await apiGet<PlanResponse>(`/plan?day=${encodeURIComponent(day)}`)
      setLines(planRes.lines)
      setProgress(planRes.progress)
      await loadLots(variety)
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const grainUsedKg = Number(entry.grainUsedKg) || 0
  const flourKg = Number(entry.flourKg) || 0
  const chokerKg = entry.chokerKg === '' ? 0 : (Number(entry.chokerKg) || 0)
  const outTotal = flourKg + chokerKg
  const diff = grainUsedKg - outTotal
  const haveBalanceInputs = grainUsedKg > 0 && (flourKg > 0 || chokerKg > 0)

  const selectedLot = lots.find(l => l._id === lotId)
  const line = lines.find(l => l.variety === variety)
  const p = progress[variety] ?? { producedKg: 0, toGoKg: line?.targetKg ?? 0 }

  if (loadingPlan) return <div className="p-6 text-gray-500">Loading…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div>
        <h1 className="font-semibold text-gray-900 text-lg">Milling Production</h1>
        <p className="text-xs text-gray-400 mt-0.5">{day} — record one run per grain lot: grain in, flour + choker out.</p>
      </div>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}
      {saved && <div className="bg-green-50 text-green-700 text-sm rounded-lg px-3 py-2">{saved}</div>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <label className="block text-xs font-medium text-gray-500">Variety</label>
        {varieties.length === 0 ? (
          <p className="text-sm text-gray-400">No milled products configured — add one in intermediate-goods configuration.</p>
        ) : (
          // All milled varieties are selectable — a run is a fact that doesn't depend on the plan.
          // Varieties on today's plan are marked "· on plan" as the suggestion; the plan doesn't gate.
          <select value={variety} onChange={e => setVariety(e.target.value)}
            className="w-full border border-gray-200 rounded px-2 py-2 text-sm">
            {varieties.map(v => {
              const planned = lines.some(l => l.variety === v.key)
              return <option key={v.key} value={v.key}>{v.name}{planned ? ' · on plan' : ''}</option>
            })}
          </select>
        )}
        <p className="text-xs text-gray-500 h-4">{variety ? `${p.producedKg} kg done · ${p.toGoKg} kg to go today` : ''}</p>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <div className="flex items-center justify-between">
          <label className="block text-xs font-medium text-gray-500">Grain lot (FEFO — oldest first)</label>
          <span className="text-xs text-gray-400 h-4">{loadingLots ? 'Loading…' : ''}</span>
        </div>
        {lots.length === 0 ? (
          <p className="text-sm text-gray-400">No open grain lots for this variety.</p>
        ) : (
          <select value={lotId} onChange={e => setLotId(e.target.value)}
            className="w-full border border-gray-200 rounded px-2 py-2 text-sm">
            {lots.map((l, i) => (
              <option key={l._id} value={l._id}>
                {l.lotId} — {l.remaining} kg remaining{i === 0 ? ' (suggested)' : ''}
              </option>
            ))}
          </select>
        )}
        <p className="text-xs text-gray-400 h-4">
          {selectedLot?.receivedAt ? `Received ${new Date(selectedLot.receivedAt).toLocaleDateString()}` : ''}
        </p>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-gray-500">
            Grain used (kg)
            <input type="number" min={0} step="0.1" value={entry.grainUsedKg}
              onChange={e => setEntry(prev => ({ ...prev, grainUsedKg: e.target.value }))}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm text-right tabular-nums" />
          </label>
          <label className="text-xs text-gray-500">
            Flour out (kg)
            <input type="number" min={0} step="0.1" value={entry.flourKg}
              onChange={e => setEntry(prev => ({ ...prev, flourKg: e.target.value }))}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm text-right tabular-nums" />
          </label>
          <label className="text-xs text-gray-500">
            Choker (kg)
            <input type="number" min={0} step="0.1" value={entry.chokerKg}
              onChange={e => setEntry(prev => ({ ...prev, chokerKg: e.target.value }))}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm text-right tabular-nums" />
          </label>
          <label className="text-xs text-gray-500">
            Drums (optional)
            <input type="number" min={0} step="1" value={entry.drumCount}
              onChange={e => setEntry(prev => ({ ...prev, drumCount: e.target.value }))}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm text-right tabular-nums" />
          </label>
        </div>

        {/* Live, read-only mass-balance hint — reassurance only, never a hard block on save.
            Fixed-height placeholder when empty keeps the card from resizing as the operator types. */}
        <p className="text-xs text-gray-400 h-4">
          {haveBalanceInputs
            ? `Mass balance: ${grainUsedKg} kg grain → ${flourKg} + ${chokerKg} = ${outTotal} kg out (${diff === 0 ? 'balanced' : `${diff > 0 ? '+' : ''}${diff.toFixed(1)} kg diff`})`
            : ''}
        </p>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={checkCondition} onChange={e => setCheckCondition(e.target.checked)} />
          Record grain condition
        </label>
        {checkCondition && (
          <div className="space-y-2 pl-6">
            <label className="flex items-center gap-2 text-sm text-gray-600">
              <input type="checkbox" checked={condition.odourOk}
                onChange={e => setCondition(prev => ({ ...prev, odourOk: e.target.checked }))} />
              Odour OK
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-600">
              <input type="checkbox" checked={condition.visualOk}
                onChange={e => setCondition(prev => ({ ...prev, visualOk: e.target.checked }))} />
              Visual OK
            </label>
            <input type="text" placeholder="Note (optional)" value={condition.note}
              onChange={e => setCondition(prev => ({ ...prev, note: e.target.value }))}
              className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm" />
          </div>
        )}
      </div>

      <div className="flex gap-2">
        <button onClick={save} disabled={saving || !variety || !lotId}
          className="flex-1 bg-gray-900 text-white rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Save this lot'}
        </button>
        <button onClick={resetForNewLot} disabled={!variety}
          className="bg-white border border-gray-300 text-gray-700 rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          New grain lot
        </button>
      </div>
    </div>
  )
}
