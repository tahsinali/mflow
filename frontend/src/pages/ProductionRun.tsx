import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiErrorMessage, apiErrorDetail } from '../api/client'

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

interface RunItem {
  _id: string
  variety: string
  lotCode?: string
  grainUsedKg: number
  flourKg: number
  chokerKg: number
  quality: string
  status: string
  plannedForDay: string
  createdBy: string
  createdAt: string
  reversedAt?: string
  reversedBy?: string
  correctionOf?: string
}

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

  // Mid-run shortage: the picked lot can't cover grainUsedKg. The run already physically happened, so
  // this never just refuses it — the miller either tops up from another lot they're shown (still
  // registered, not new stock — self-service), or notifies the Supervisor and waits (restocking is
  // purchasing's call, not something to self-serve here).
  const [shortage, setShortage] = useState<{ remainingKg: number; neededKg: number; coveredKg: number } | null>(null)
  const [extraLots, setExtraLots] = useState<{ grainLotId: string; kg: string }[]>([])
  const [notifying, setNotifying] = useState(false)
  const [notified, setNotified] = useState(false)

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

  const save = async (extras?: { grainLotId: string; kg: number }[]) => {
    setError(null)
    setSaved(null)
    if (!extras?.length) { setShortage(null); setExtraLots([]); setNotified(false) }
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
        extraGrainLots: extras?.length ? extras : undefined,
      })
      setSaved(`Saved — ${grainUsedKg} kg grain → ${flourKg} kg flour + ${chokerKg} kg choker.`)
      setEntry(EMPTY_ENTRY)
      setCheckCondition(false)
      setCondition(DEFAULT_CONDITION)
      setShortage(null)
      setExtraLots([])
      setNotified(false)
      // Re-pull the plan (progress moved) and the lot list (remaining moved) for this variety.
      const planRes = await apiGet<PlanResponse>(`/plan?day=${encodeURIComponent(day)}`)
      setLines(planRes.lines)
      setProgress(planRes.progress)
      await loadLots(variety)
    } catch (e) {
      const detail = apiErrorDetail(e)
      if (detail.error === 'grain_insufficient') {
        const remainingKg = Number(detail.remainingKg) || 0
        const neededKg = Number(detail.neededKg) || 0
        const coveredKg = Number(detail.coveredKg) || 0
        setShortage({ remainingKg, neededKg, coveredKg })
        // Suggest the first other open lot for the shortfall, pre-filled — editable.
        const stillNeeded = neededKg - coveredKg
        const other = lots.find(l => l._id !== lotId)
        setExtraLots(other ? [{ grainLotId: other._id, kg: String(Math.min(stillNeeded, other.remaining)) }] : [])
      } else {
        setError(apiErrorMessage(e))
      }
    } finally {
      setSaving(false)
    }
  }

  const saveWithExtras = () => {
    const extras = extraLots
      .map(x => ({ grainLotId: x.grainLotId, kg: Number(x.kg) }))
      .filter(x => x.grainLotId && x.kg > 0)
    save(extras)
  }

  const notifySupervisor = async () => {
    if (!shortage) return
    setNotifying(true)
    try {
      await apiPost('/production/notify-shortage', {
        variety, neededKg: shortage.neededKg, shortfallKg: shortage.neededKg - shortage.coveredKg,
      })
      setNotified(true)
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setNotifying(false)
    }
  }

  // --- Correct an earlier entry ---
  // Independent of the entry form above: a bad entry may be discovered on a different day than it was
  // made, so this has its own date picker rather than reusing `day`. Shows everyone's entries (not just
  // the logged-in user's) — RECORD_ROLES is role-gated, not user-gated, matching the backend, so a
  // supervisor can fix a miller's mistake without the original person present.
  const [historyDay, setHistoryDay] = useState(day)
  const [runs, setRuns] = useState<RunItem[]>([])
  const [loadingRuns, setLoadingRuns] = useState(false)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [correctingId, setCorrectingId] = useState<string | null>(null)
  const [correctionEntry, setCorrectionEntry] = useState({ grainUsedKg: '', flourKg: '', chokerKg: '' })
  const [correctionSaving, setCorrectionSaving] = useState(false)
  const [correctionError, setCorrectionError] = useState<string | null>(null)

  const loadRuns = async (d: string) => {
    setLoadingRuns(true)
    setRunsError(null)
    try {
      setRuns(await apiGet<RunItem[]>(`/production/runs?day=${encodeURIComponent(d)}`))
    } catch (e) {
      setRunsError(apiErrorMessage(e))
    } finally {
      setLoadingRuns(false)
    }
  }
  useEffect(() => { loadRuns(historyDay) }, [historyDay])

  const startCorrection = (run: RunItem) => {
    setCorrectingId(run._id)
    setCorrectionEntry({ grainUsedKg: String(run.grainUsedKg), flourKg: String(run.flourKg), chokerKg: String(run.chokerKg) })
    setCorrectionError(null)
  }
  const cancelCorrection = () => { setCorrectingId(null); setCorrectionError(null) }

  const submitCorrection = async () => {
    if (!correctingId) return
    const grainUsedKg = Number(correctionEntry.grainUsedKg)
    const flourKg = Number(correctionEntry.flourKg)
    const chokerKg = correctionEntry.chokerKg === '' ? 0 : Number(correctionEntry.chokerKg)
    if (!(grainUsedKg > 0)) { setCorrectionError('Enter grain used (kg).'); return }
    if (!(flourKg > 0)) { setCorrectionError('Enter flour out (kg).'); return }
    setCorrectionSaving(true)
    setCorrectionError(null)
    try {
      await apiPost(`/production/runs/${correctingId}/correct`, { grainUsedKg, flourKg, chokerKg })
      setCorrectingId(null)
      await loadRuns(historyDay)
      // The correction may have changed today's numbers (progress, remaining lot kg) — refresh both
      // if the corrected entry was for today; a past day's correction doesn't touch either.
      if (historyDay === day) {
        const planRes = await apiGet<PlanResponse>(`/plan?day=${encodeURIComponent(day)}`)
        setLines(planRes.lines)
        setProgress(planRes.progress)
        await loadLots(variety)
      }
    } catch (e) {
      const detail = apiErrorDetail(e)
      if (detail.error === 'correction_collision') {
        setCorrectionError(`Packing has already drawn ${detail.drawnKg}kg from this run — you can only correct flour output to ${detail.drawnKg}kg or more (you entered ${detail.requested}kg).`)
      } else {
        setCorrectionError(apiErrorMessage(e))
      }
    } finally {
      setCorrectionSaving(false)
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
        <button onClick={() => save()} disabled={saving || !variety || !lotId}
          className="flex-1 bg-gray-900 text-white rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Save this lot'}
        </button>
        <button onClick={resetForNewLot} disabled={!variety}
          className="bg-white border border-gray-300 text-gray-700 rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          New grain lot
        </button>
      </div>

      {shortage && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 space-y-3">
          <p className="text-sm font-semibold text-amber-900">
            ⚠ {selectedLot?.lotId ?? 'This lot'} only has {shortage.remainingKg} kg left — you're reporting {shortage.neededKg} kg used.
          </p>
          {lots.filter(l => l._id !== lotId).length > 0 ? (
            <>
              <p className="text-xs text-amber-800">Cover the other {(shortage.neededKg - shortage.coveredKg).toFixed(1)} kg from another lot already on hand — that's not new stock, just a different pile.</p>
              {extraLots.map((row, i) => (
                <div key={i} className="flex gap-2 items-center">
                  <select value={row.grainLotId}
                    onChange={e => setExtraLots(prev => prev.map((r, j) => j === i ? { ...r, grainLotId: e.target.value } : r))}
                    className="flex-1 border border-amber-300 rounded px-2 py-1.5 text-sm bg-white">
                    {lots.filter(l => l._id !== lotId).map(l => (
                      <option key={l._id} value={l._id}>{l.lotId} — {l.remaining} kg remaining</option>
                    ))}
                  </select>
                  <input type="number" min={0} step="0.1" value={row.kg}
                    onChange={e => setExtraLots(prev => prev.map((r, j) => j === i ? { ...r, kg: e.target.value } : r))}
                    className="w-24 border border-amber-300 rounded px-2 py-1.5 text-sm text-right tabular-nums bg-white" />
                  <span className="text-xs text-amber-700">kg</span>
                </div>
              ))}
              <div className="flex gap-2">
                <button onClick={saveWithExtras} disabled={saving}
                  className="flex-1 bg-amber-700 text-white rounded px-3 py-2 text-sm font-semibold disabled:opacity-40">
                  {saving ? 'Saving…' : 'Save run with top-up'}
                </button>
              </div>
            </>
          ) : (
            <p className="text-xs text-amber-800">No other open {variety} lots on hand to top up from.</p>
          )}
          <div className="pt-2 border-t border-amber-200">
            {notified ? (
              <p className="text-xs text-green-700 font-medium">✓ Supervisor notified — waiting for more {variety} grain to arrive.</p>
            ) : (
              <button onClick={notifySupervisor} disabled={notifying}
                className="w-full bg-white border border-amber-400 text-amber-900 rounded px-3 py-2 text-sm font-semibold disabled:opacity-40">
                {notifying ? 'Notifying…' : `Notify Supervisor — wait for more ${variety || 'grain'} to arrive`}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-gray-800">Correct an earlier entry</h2>
          <input type="date" value={historyDay} onChange={e => setHistoryDay(e.target.value)}
            className="border border-gray-200 rounded px-2 py-1.5 text-sm" />
        </div>

        {runsError && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{runsError}</div>}
        {loadingRuns && <p className="text-sm text-gray-400">Loading…</p>}
        {!loadingRuns && !runsError && runs.length === 0 && (
          <p className="text-sm text-gray-400">No entries for this day.</p>
        )}

        <div className="divide-y divide-gray-100">
          {runs.map(r => {
            const isReversed = Boolean(r.reversedAt)
            const isCorrecting = correctingId === r._id
            return (
              <div key={r._id} className={`py-2.5 ${isReversed ? 'opacity-50' : ''}`}>
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="text-sm">
                    <span className={`font-medium text-gray-800 ${isReversed ? 'line-through' : ''}`}>{r.variety}</span>
                    {r.lotCode && <span className="text-gray-400"> · {r.lotCode}</span>}
                    <span className={`ml-2 text-gray-600 tabular-nums ${isReversed ? 'line-through' : ''}`}>
                      {r.grainUsedKg} kg grain → {r.flourKg} kg flour + {r.chokerKg} kg choker
                    </span>
                    {isReversed && <span className="ml-2 text-[11px] text-amber-600 font-medium">corrected → see below</span>}
                    {r.correctionOf && <span className="ml-2 text-[11px] text-indigo-600 font-medium">correction</span>}
                  </div>
                  {!isReversed && !isCorrecting && (
                    <button onClick={() => startCorrection(r)}
                      className="text-xs text-indigo-600 font-semibold border border-indigo-200 rounded px-2 py-1">
                      Correct
                    </button>
                  )}
                </div>

                {isCorrecting && (
                  <div className="mt-2 bg-gray-50 rounded-lg p-3 space-y-2">
                    <div className="grid grid-cols-3 gap-2">
                      <label className="text-xs text-gray-500">
                        Grain used (kg)
                        <input type="number" min={0} step="0.1" value={correctionEntry.grainUsedKg}
                          onChange={e => setCorrectionEntry(prev => ({ ...prev, grainUsedKg: e.target.value }))}
                          className="mt-1 w-full border border-gray-200 rounded px-2 py-1.5 text-sm text-right tabular-nums" />
                      </label>
                      <label className="text-xs text-gray-500">
                        Flour out (kg)
                        <input type="number" min={0} step="0.1" value={correctionEntry.flourKg}
                          onChange={e => setCorrectionEntry(prev => ({ ...prev, flourKg: e.target.value }))}
                          className="mt-1 w-full border border-gray-200 rounded px-2 py-1.5 text-sm text-right tabular-nums" />
                      </label>
                      <label className="text-xs text-gray-500">
                        Choker (kg)
                        <input type="number" min={0} step="0.1" value={correctionEntry.chokerKg}
                          onChange={e => setCorrectionEntry(prev => ({ ...prev, chokerKg: e.target.value }))}
                          className="mt-1 w-full border border-gray-200 rounded px-2 py-1.5 text-sm text-right tabular-nums" />
                      </label>
                    </div>
                    {correctionError && <div className="bg-red-50 text-red-700 text-xs rounded-lg px-3 py-2">{correctionError}</div>}
                    <div className="flex gap-2">
                      <button onClick={submitCorrection} disabled={correctionSaving}
                        className="bg-gray-900 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                        {correctionSaving ? 'Saving…' : 'Save correction'}
                      </button>
                      <button onClick={cancelCorrection} disabled={correctionSaving}
                        className="bg-white border border-gray-300 text-gray-700 rounded px-3 py-1.5 text-xs font-semibold">
                        Cancel
                      </button>
                    </div>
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
