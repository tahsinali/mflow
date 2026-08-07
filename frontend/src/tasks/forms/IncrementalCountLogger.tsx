import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../../api/client'
import { useAuth } from '../../auth/AuthContext'

interface Tally { _id: string; count: number; loggedByName?: string; createdAt: string }

interface BomLine { materialId: string; qty: number; isDefault: boolean }
interface Material { _id: string; name: string; category: string; unit: string }
interface MaterialUsed { materialId: string; qtyPerUnit: number }

interface Props {
  jobId: string
  taskType: string
  target: number | null
  onTotalChange?: (total: number) => void
  productSku?: string
  categories?: string[]
  // When set, this step can't exceed the upstream step's produced total (seal≤filled, carton≤sealed).
  // The effective target becomes min(job target, upstream total) and is reported via onTargetChange.
  upstreamTaskType?: string
  onTargetChange?: (effTarget: number | null) => void
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

// The upstream step an exceeds_upstream 409 blocked on, phrased for the floor.
const STEP_NOUN: Record<string, string> = {
  packer_code_all_pouches: 'batch-coded',
  packer_apply_labels: 'labelled',
  packer_fill_pouches: 'filled',
  packer_seal_pouches: 'sealed',
}

// Poolable count logger: many workers add increments toward one shared target, each
// entry self-stamped by tapping their name (per-entry attribution). Entries persist to
// PackTally so progress survives reloads and the intermittent (hourly) logging cadence.
// When productSku is provided, pre-fills materialsUsed from the BOM default and lets the
// packer swap a picked item. Also exposes a "Waste labels" control (records misprint waste).
export default function IncrementalCountLogger({ jobId, taskType, target, onTotalChange, productSku, categories, upstreamTaskType, onTargetChange }: Props) {
  const { user } = useAuth()
  const [tallies, setTallies] = useState<Tally[]>([])
  const [count, setCount] = useState<number | ''>('')
  const [busy, setBusy] = useState(false)
  const [logMore, setLogMore] = useState(false) // reveal the count form after the target is met (over-runs/corrections)
  const [upstreamTotal, setUpstreamTotal] = useState<number | null>(null)
  const [err, setErr] = useState('')
  // Confirm-before-switch: set when the milled pool is short but same-variety bought-in flour can cover
  // the remainder. The packer must explicitly confirm the provenance switch before we draw bought-in.
  const [boughtInPrompt, setBoughtInPrompt] = useState<
    { name: string; count: number; variety?: string; shortfallKg: number; boughtInOnHandKg: number } | null
  >(null)
  // Soft over-target confirm: logging more than the ORDER needs isn't an impossible state (a few
  // re-labels/re-codes are legitimate), so it's a warn-and-proceed, not a hard block — it exists to
  // catch the accidental full re-entry (log 158 twice → 316) rather than to forbid genuine overage.
  const [overPrompt, setOverPrompt] = useState<{ name: string; count: number; useBoughtIn: boolean } | null>(null)

  // Material tracking state (only used when productSku is provided)
  const [materialsUsed, setMaterialsUsed] = useState<MaterialUsed[]>([])
  const [materialCatalog, setMaterialCatalog] = useState<Material[]>([])
  const [subbing, setSubbing] = useState<Set<number>>(new Set()) // BOM rows currently being substituted
  const [scrapMaterialId, setScrapMaterialId] = useState('')
  const [scrapQty, setScrapQty] = useState<number | ''>('')
  const [scrapBusy, setScrapBusy] = useState(false)
  const [wasteChanging, setWasteChanging] = useState(false) // waste material picker revealed

  const load = () => apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=${taskType}`).then(setTallies).catch(() => {})
  useEffect(() => {
    load()
    if (productSku) {
      Promise.all([
        apiGet<{ lines: BomLine[] }>(`/materials/bom/${encodeURIComponent(productSku)}`),
        apiGet<{ items: Material[] }>('/materials'),
      ]).then(([{ lines }, { items }]) => {
        setMaterialCatalog(items)
        const catById = new Map(items.map(m => [m._id, m.category]))
        const defaults = lines.filter(l => l.isDefault)
          .filter(l => !categories || categories.includes(catById.get(String(l.materialId)) ?? ''))
        setMaterialsUsed(defaults.map(l => ({ materialId: String(l.materialId), qtyPerUnit: l.qty })))
      }).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, taskType, productSku])

  const total = tallies.reduce((s, t) => s + t.count, 0)
  useEffect(() => { onTotalChange?.(total) }, [total]) // eslint-disable-line react-hooks/exhaustive-deps

  // Upstream cap (seal≤filled, carton≤sealed): fetch the upstream step's produced total.
  useEffect(() => {
    if (!upstreamTaskType) { setUpstreamTotal(null); return }
    apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=${upstreamTaskType}`)
      .then(rows => setUpstreamTotal(rows.reduce((s, r) => s + r.count, 0)))
      .catch(() => setUpstreamTotal(null))
  }, [jobId, upstreamTaskType])

  // Effective target = the smaller of the job target and what the previous step actually produced.
  const effTarget = (upstreamTaskType != null && upstreamTotal != null)
    ? Math.min(target ?? upstreamTotal, upstreamTotal)
    : target
  const cappedByUpstream = upstreamTotal != null && effTarget != null && (target == null || effTarget < target)
  useEffect(() => { onTargetChange?.(effTarget) }, [effTarget]) // eslint-disable-line react-hooks/exhaustive-deps

  // Default the waste target to this SKU's back label (then front label, then first BOM item).
  useEffect(() => {
    if (scrapMaterialId || materialsUsed.length === 0 || materialCatalog.length === 0) return
    const catOf = (id: string) => materialCatalog.find(m => m._id === id)?.category
    const pick = materialsUsed.find(mu => catOf(mu.materialId) === 'back_label')
      ?? materialsUsed.find(mu => catOf(mu.materialId) === 'front_label')
      ?? materialsUsed[0]
    if (pick) setScrapMaterialId(pick.materialId)
  }, [materialsUsed, materialCatalog]) // eslint-disable-line react-hooks/exhaustive-deps

  // explicitCount lets the one-tap "Log all remaining" path bypass the count input and log exactly
  // the to-target remainder in a single tap (the common "I packed the whole order" case).
  const add = async (name: string, explicitCount?: number, useBoughtIn = false, skipOverCheck = false) => {
    const n = explicitCount ?? (count === '' ? 0 : Number(count))
    if (!Number.isFinite(n) || n <= 0) return
    // Soft confirm when this entry would push the cumulative past the ORDER quantity. Thresholds on the
    // job target (not effTarget): upstream over-runs are hard-blocked server-side (exceeds_upstream) and
    // shouldn't double up with this warning. The "log all remaining" fast path lands exactly on target,
    // so it never trips this.
    if (!skipOverCheck && target != null && total + n > target) {
      setOverPrompt({ name, count: n, useBoughtIn })
      return
    }
    setBusy(true); setErr('')
    try {
      const body: Record<string, unknown> = { jobId, taskType, count: n, loggedByName: name }
      if (productSku && materialsUsed.length > 0) body.materialsUsed = materialsUsed
      if (useBoughtIn) body.useBoughtIn = true
      await apiPost('/pack-tally', body)
      setCount('')
      setBoughtInPrompt(null)
      setOverPrompt(null)
      await load()
    }
    catch (e) {
      // Surface the upstream-cap guard (can't log more than the previous step produced).
      let msg = 'Could not log — try again.'
      try {
        const j = JSON.parse((e as Error).message)
        // Confirm-before-switch: milled short but bought-in flour can cover — ask, don't just fail.
        if (j.error === 'bought_in_confirm_required') {
          setBoughtInPrompt({ name, count: n, variety: j.variety, shortfallKg: j.shortfallKg ?? 0, boughtInOnHandKg: j.boughtInOnHandKg ?? 0 })
          return
        }
        if (j.error === 'exceeds_upstream') msg = `Can't log ${n} — only ${j.cap} ${STEP_NOUN[j.upstreamTask] ?? 'produced upstream'} and ${j.done} already logged here (${Math.max(0, j.cap - j.done)} left).`
        else if (j.error === 'insufficient_flour') msg = `Not enough flour on hand — only ${j.maxUnits} unit${j.maxUnits === 1 ? '' : 's'} (${(j.availableKg ?? 0).toFixed(1)} kg) available right now. Log up to ${j.maxUnits}, or wait for more sieved flour.`
        else if (j.error === 'insufficient_finished_goods') msg = `Only ${j.availableUnits} unit${j.availableUnits === 1 ? '' : 's'} of received stock on hand${j.done ? ` and ${j.done} already logged` : ''} — log up to ${j.maxUnits} more, or receive more stock first.`
        else if (j.error === 'insufficient_material') msg = `Not enough ${j.name} — need ${j.requiredQty} but only ${j.availableQty} on hand (enough for ${j.maxUnits} unit${j.maxUnits === 1 ? '' : 's'}). Log up to ${j.maxUnits}, or restock first.`
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setBusy(false) }
  }
  const del = async (id: string) => {
    setBusy(true)
    try { await apiDelete(`/pack-tally/${id}`); await load() } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const scrap = async () => {
    if (!scrapMaterialId || scrapQty === '' || Number(scrapQty) <= 0) return
    setScrapBusy(true)
    try {
      await apiPost('/materials/scrap', { materialId: scrapMaterialId, qty: Number(scrapQty), jobId })
      setScrapQty('')
    } catch (e) { console.error(e) } finally { setScrapBusy(false) }
  }

  const over = effTarget != null && total > effTarget
  const targetMet = effTarget != null && total >= effTarget
  const remaining = effTarget != null ? Math.max(0, effTarget - total) : 0
  const barPct = effTarget && effTarget > 0 ? Math.min(100, (total / effTarget) * 100) : 0

  return (
    <div className="space-y-3">
      {effTarget != null ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Logged <b className="text-gray-900">{total.toLocaleString()}</b> of {effTarget.toLocaleString()} units</span>
            <span className={over ? 'text-amber-700 font-medium' : 'text-gray-500'}>
              {over ? `over by ${total - effTarget}` : `${effTarget - total} to go`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${over ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
          {cappedByUpstream && (
            <p className="text-[11px] text-amber-600 mt-1">Capped at {upstreamTotal!.toLocaleString()} — the previous step only produced that many.</p>
          )}
        </div>
      ) : (
        <p className="text-xs text-gray-400">No unit target set for this job.</p>
      )}
      {err && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{err}</p>}

      {boughtInPrompt && (
        <div className="text-xs bg-amber-50 border border-amber-300 rounded-lg px-3 py-2.5 space-y-2">
          <p className="text-amber-900">
            Freshly-milled {boughtInPrompt.variety ?? 'flour'} is short by{' '}
            <b>{boughtInPrompt.shortfallKg.toFixed(1)} kg</b> for this entry. Use{' '}
            <b>bought-in {boughtInPrompt.variety ?? ''} flour</b> for the remainder?{' '}
            ({boughtInPrompt.boughtInOnHandKg.toFixed(1)} kg on hand). This is recorded.
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => add(boughtInPrompt.name, boughtInPrompt.count, true, true)}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white disabled:opacity-40"
            >Use bought-in flour</button>
            <button
              onClick={() => setBoughtInPrompt(null)}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600 disabled:opacity-40"
            >Cancel</button>
          </div>
        </div>
      )}

      {overPrompt && (() => {
        const noun = STEP_NOUN[taskType] ?? 'logged'
        const projected = total + overPrompt.count
        const overBy = projected - (target ?? 0)
        return (
          <div className="text-xs bg-amber-50 border border-amber-300 rounded-lg px-3 py-2.5 space-y-2">
            <p className="text-amber-900">
              This logs <b>{overPrompt.count.toLocaleString()}</b>, making <b>{projected.toLocaleString()}</b> {noun} for
              an order of <b>{(target ?? 0).toLocaleString()}</b> — <b>{overBy.toLocaleString()} over target</b>.
              Log it anyway?
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => add(overPrompt.name, overPrompt.count, overPrompt.useBoughtIn, true)}
                disabled={busy}
                className="px-3 py-1.5 rounded-lg bg-amber-600 text-white disabled:opacity-40"
              >Log anyway</button>
              <button
                onClick={() => setOverPrompt(null)}
                disabled={busy}
                className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600 disabled:opacity-40"
              >Cancel</button>
            </div>
          </div>
        )
      })()}

      {tallies.length > 0 && (
        <div className="space-y-1">
          {tallies.map(t => (
            <div key={t._id} className="flex items-center justify-between text-xs bg-white/70 rounded-md px-3 py-1.5">
              <span className="text-gray-600">+{t.count} · {fmtTime(t.createdAt)}{t.loggedByName ? ' · ' : ''}<b className="text-gray-700">{t.loggedByName ?? ''}</b></span>
              <button onClick={() => del(t._id)} disabled={busy} className="text-red-500">×</button>
            </div>
          ))}
        </div>
      )}

      {targetMet && !logMore ? (
        // Target reached — hide the add form (showing it once everything's logged is confusing).
        // A small escape hatch remains for over-runs/corrections.
        <div className="bg-white rounded-lg p-3 shadow-sm flex items-center justify-between">
          <span className="text-sm font-medium text-green-700">✓ All {effTarget!.toLocaleString()} units logged</span>
          <button type="button" onClick={() => setLogMore(true)} className="text-xs text-blue-600 underline">Log more</button>
        </div>
      ) : (
      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        {/* One-tap fast path: log the whole remaining order at once. Falls back to the manual
            count entry below for partial rounds, over-runs, or per-worker incremental logging. */}
        {remaining > 0 && (
          <>
            <button type="button" onClick={() => add(user?.displayName || 'Unknown', remaining)}
              disabled={busy}
              className="w-full bg-green-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
              Log all {remaining.toLocaleString()} remaining
            </button>
            <p className="text-[11px] text-gray-400 text-center">— or log a partial amount —</p>
          </>
        )}
        <label className="block text-xs font-medium text-gray-600">Add count
          <input type="number" min="1" value={count} placeholder="new this round"
            onChange={e => setCount(e.target.value === '' ? '' : Number(e.target.value))}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>

        {productSku && materialsUsed.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-medium text-gray-500">Packaging used per unit</p>
            {materialsUsed.map((mu, i) => {
              const mat = materialCatalog.find(m => m._id === mu.materialId)
              const isSub = subbing.has(i)
              return (
                <div key={i} className="flex items-center gap-2">
                  {isSub ? (
                    <>
                      <select
                        value={mu.materialId}
                        onChange={e => setMaterialsUsed(prev => prev.map((m, j) => j === i ? { ...m, materialId: e.target.value } : m))}
                        className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-xs text-gray-700"
                      >
                        {mat && <option value={mat._id}>{mat.name}</option>}
                        {materialCatalog.filter(m => m._id !== mu.materialId).map(m => (
                          <option key={m._id} value={m._id}>{m.name}</option>
                        ))}
                      </select>
                      <button type="button"
                        onClick={() => setSubbing(prev => { const n = new Set(prev); n.delete(i); return n })}
                        className="text-[11px] text-gray-500 underline whitespace-nowrap">Done</button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 text-xs text-gray-700">
                        <b className="text-gray-900">{mu.qtyPerUnit}×</b> {mat?.name ?? 'Unknown material'}
                      </span>
                      <button type="button"
                        onClick={() => setSubbing(prev => new Set(prev).add(i))}
                        className="text-[11px] text-blue-600 underline whitespace-nowrap">Substitute</button>
                    </>
                  )}
                </div>
              )
            })}
            <p className="text-[11px] text-gray-400">From this SKU's bill of materials. Tap Substitute only if you used something else.</p>
          </div>
        )}

        <button type="button" onClick={() => add(user?.displayName || 'Unknown')}
          disabled={busy || count === ''}
          className="w-full bg-gray-800 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
          Add count
        </button>
      </div>
      )}

      {productSku && materialCatalog.length > 0 && (
        <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
          <p className="text-xs font-medium text-gray-600">Any packing material wasted? Add here</p>
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1">
              <label className="text-[11px] text-gray-500">Material</label>
              {wasteChanging ? (
                <select
                  value={scrapMaterialId}
                  onChange={e => { setScrapMaterialId(e.target.value); setWasteChanging(false) }}
                  className="w-full border border-gray-200 rounded-lg px-2 py-1.5 text-xs text-gray-700"
                >
                  {materialCatalog.map(m => (
                    <option key={m._id} value={m._id}>{m.name}</option>
                  ))}
                </select>
              ) : (
                <div className="flex items-center gap-2 py-1.5">
                  <span className="text-xs text-gray-700">
                    {materialCatalog.find(m => m._id === scrapMaterialId)?.name ?? 'Select material'}
                  </span>
                  <button type="button" onClick={() => setWasteChanging(true)}
                    className="text-[11px] text-blue-600 underline whitespace-nowrap">change</button>
                </div>
              )}
            </div>
            <div className="w-20 space-y-1">
              <label className="text-[11px] text-gray-500">Qty</label>
              <input
                type="number" min="1" value={scrapQty}
                onChange={e => setScrapQty(e.target.value === '' ? '' : Number(e.target.value))}
                className="w-full border border-gray-200 rounded-lg px-2 py-1.5 text-xs"
              />
            </div>
            <button
              type="button" onClick={scrap}
              disabled={scrapBusy || !scrapMaterialId || scrapQty === '' || Number(scrapQty) <= 0}
              className="px-3 py-1.5 text-xs border border-red-200 text-red-600 rounded-lg disabled:opacity-40"
            >
              {scrapBusy ? '…' : 'Waste'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
