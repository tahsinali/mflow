import { useState, useEffect, useRef } from 'react'
import type { TaskFormProps } from '../types'
import SpecField from '../fields/SpecField'
import { useQualitySpecs } from '../fields/useQualitySpecs'
import { priorBag, priorNum, priorEnum } from './prior'
import { getLots, getRawStock } from '../../rawmaterials/api'
import type { GrainLot } from '../../rawmaterials/api'
import { apiGet } from '../../api/client'
import { useAuth } from '../../auth/AuthContext'
import { ReadingPhotoButton, InspectionPhotoGallery } from '../../photos/InspectionPhotos'
import { uploadInspectionPhoto, type InspectionPhoto } from '../../photos/inspectionTags'

type Num = number | ''
// The job-start grain check is deliberately light — odour, a visual scan, and moisture — plus the lot
// assignment that drives FIFO consumption. The detailed 16-reading inspection happens once at receipt
// (rawmaterials/LotInspection.tsx), not again on every job.
const NUM_KEYS = ['moisture'] as const

// Qualitative visual checks (present vs none).
const VISUAL: [string, string][] = [
  ['colour', 'Colour off'], ['appearance', 'Abnormal appearance'],
  ['liveInsects', 'Live insects seen'], ['mould', 'Mould'], ['webbing', 'Webbing'],
]

// A lot row. For a multi-grain BLEND, rows are bound to a recipe ingredient (rawMaterialId +
// ingredientName) so each grain gets its own row + ingredient-scoped lot dropdown, auto-seeded so the
// QM never has to remember all N ingredients. For a single-grain product rows are freeform (no binding).
interface LotRow { id: string; lotId: string; rawMaterialId?: string; ingredientName?: string }
type RecipeItem = { rawMaterialId: string; fraction: number }

const uuid = () => crypto.randomUUID()
const receivedMs = (l: GrainLot) => new Date(l.receivedAt ?? 0).getTime()
const fifoSort = (a: GrainLot, b: GrainLot) => receivedMs(a) - receivedMs(b)

function restoreLotRows(prior: Record<string, unknown>): LotRow[] {
  const raw = prior.declaredLots
  if (!Array.isArray(raw) || raw.length === 0) return [{ id: uuid(), lotId: '' }]
  const rows = (raw as { lotId?: unknown }[])
    .map(d => ({ id: uuid(), lotId: String(d.lotId ?? '') }))
    .filter(r => r.lotId)
  return rows.length > 0 ? rows : [{ id: uuid(), lotId: '' }]
}

// Blend (milledRecipe) → one row per ingredient, in recipe order. Restore a prior declaration if there is
// one (keyed by rawMaterialId, keeping every prior lot of that grain); otherwise pre-select the FIFO lot
// for that grain, or leave the row OPEN (empty) when no lot is in stock — so the QM still sees the grain.
function buildBlendRows(
  recipe: RecipeItem[], lots: GrainLot[], rawNames: Map<string, string>, prior: Record<string, unknown>,
): LotRow[] {
  const priorLots = Array.isArray(prior.declaredLots) ? prior.declaredLots as { lotId?: unknown; rawMaterialId?: unknown }[] : []
  const priorByRm = new Map<string, string[]>()
  for (const d of priorLots) {
    const rm = String(d.rawMaterialId ?? ''); const lid = String(d.lotId ?? '')
    if (!rm || !lid) continue
    priorByRm.set(rm, [...(priorByRm.get(rm) ?? []), lid])
  }
  const fifoFor = (rmId: string) => lots.filter(l => String(l.rawMaterialId) === rmId && l.remaining > 0).sort(fifoSort)[0]
  const rows: LotRow[] = []
  for (const ing of recipe) {
    const rmId = String(ing.rawMaterialId)
    const name = rawNames.get(rmId) ?? lots.find(l => String(l.rawMaterialId) === rmId)?.materialName ?? 'grain'
    const priors = priorByRm.get(rmId)
    if (priors && priors.length) {
      for (const lid of priors) rows.push({ id: uuid(), lotId: lid, rawMaterialId: rmId, ingredientName: name })
    } else {
      const f = fifoFor(rmId)
      rows.push({ id: uuid(), lotId: f ? f.lotId : '', rawMaterialId: rmId, ingredientName: name })
    }
  }
  return rows.length ? rows : [{ id: uuid(), lotId: '' }]
}

export default function GrainInspectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [v, setV] = useState<Record<string, Num>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, priorNum(prior, k)])) as Record<string, Num>)
  // Sensory/odour default to the clean/nominal case so the QM taps only the exceptions; the overall
  // Pass/Reject result below stays unset (an explicit gate decision is still required to submit).
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(priorEnum(prior, 'odour', ['normal', 'musty'] as const) ?? 'normal')
  const priorVisual = (prior.visual ?? {}) as Record<string, unknown>
  const [visual, setVisual] = useState<Record<string, boolean | null>>(() =>
    Object.fromEntries(VISUAL.map(([k]) => [k, typeof priorVisual[k] === 'boolean' ? priorVisual[k] as boolean : false])))
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  // Tagged evidence photos. Uploaded as they're taken, so this holds settled Storage URLs; a reopened
  // task restores what was already captured rather than making the QM shoot it all again.
  const [photos, setPhotos] = useState<InspectionPhoto[]>(() => {
    const raw = prior.inspectionPhotos
    return Array.isArray(raw)
      ? (raw as any[]).map(p => ({ url: String(p?.url ?? ''), tag: String(p?.tag ?? 'other') })).filter(p => p.url)
      : []
  })
  // Justification for releasing grain whose readings are outside the recorded limits. Kept with the
  // batch and surfaced on the Quality dashboard; the server rejects a pass-with-out-of-spec without it.
  const [overrideNote, setOverrideNote] = useState<string>('')
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))
  const setVis = (k: string, val: boolean) => setVisual(prev => ({ ...prev, [k]: val }))

  // Lot declaration state
  const [openLots, setOpenLots] = useState<GrainLot[]>([])
  const [lotsStatus, setLotsStatus] = useState<'loading' | 'ok' | 'error'>('loading')
  const [lotRows, setLotRows] = useState<LotRow[]>(() => restoreLotRows(prior))
  const jobVariety = (task.jobId as any)?.grainVariety as string | undefined
  // The RawMaterial this product actually draws from — authoritative variety scoping for the lot picker.
  // From the enriched job (resolved server-side via ProductConfig) or the config we fetch below; a
  // product's grainVariety is NOT its material's varietyKey for e.g. besan→chana-dal, so filtering lots
  // by varietyKey === grainVariety would wrongly empty the list and fall back to ALL grain lots.
  const [configRawId, setConfigRawId] = useState<string | undefined>()
  const resolvedRawId = ((task.jobId as any)?.resolvedRawMaterialId as string | undefined) ?? configRawId
  const fetchedRef = useRef(false)
  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true
    // Load open lots (always), plus — so a blend can seed its ingredient rows — the product's grain
    // recipe and raw-material names. Config 404s / stock 403s are non-fatal (fall back to freeform).
    const cfgP = jobVariety
      ? apiGet<{ milledRecipe?: RecipeItem[]; rawMaterialId?: string }>(`/product-config/${encodeURIComponent(jobVariety)}`).catch(() => null)
      : Promise.resolve(null)
    const rawP = getRawStock().then(r => r.items).catch(() => [] as { _id: string; name: string }[])
    Promise.all([getLots('open'), cfgP, rawP])
      .then(([lotsRes, cfg, rawItems]) => {
        setOpenLots(lotsRes.items); setLotsStatus('ok')
        if (cfg?.rawMaterialId) setConfigRawId(String(cfg.rawMaterialId))
        const recipe = (cfg?.milledRecipe ?? []).filter(r => r?.rawMaterialId)
        if (recipe.length > 0) {
          const names = new Map(rawItems.map(i => [String(i._id), i.name]))
          setLotRows(buildBlendRows(recipe, lotsRes.items, names, prior))
        }
      })
      .catch(() => setLotsStatus('error'))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const fields: [string, string][] = [['moisture', 'Grain moisture %']]

  const addLotRow = () => setLotRows(prev => [...prev, { id: uuid(), lotId: '' }])
  const removeLotRow = (id: string) => setLotRows(prev => prev.length > 1 ? prev.filter(r => r.id !== id) : prev)
  const setLotRowValue = (id: string, lotId: string) => setLotRows(prev => prev.map(r => r.id === id ? { ...r, lotId } : r))

  // Acceptance limits apply only when every declared lot is the SAME raw material: a blend records
  // one reading set across several grains, so no single material's limits honestly govern it. Mirrors
  // specSubjectForTask() on the backend.
  const declaredMaterials = [...new Set(
    lotRows.map(r => openLots.find(l => l.lotId === r.lotId)?.rawMaterialId).filter(Boolean).map(String))]
  const specSubject = declaredMaterials.length === 1 ? declaredMaterials[0] : null
  const qspec = useQualitySpecs('grain_inspection', specSubject)
  const outOfSpec = qspec.outOfSpec(v)

  const hasLot = lotRows.some(r => r.lotId)
  // A blend seeds ingredient-bound rows; presence of any binding switches on per-ingredient dropdowns.
  const isBlend = lotRows.some(r => !!r.rawMaterialId)
  // Outsourced (bought-in / white-label) products have NO raw grain lot to declare — their incoming
  // goods check is a receiving QC only; the finished stock comes from the white-label receipt and is
  // drawn at dispatch. So the lot requirement (and selector) applies to in-house milling + repack only.
  const isOutsourced = (task.jobId as any)?.productionMode === 'outsourced'
  // Photo evidence is mandatory on every grain inspection, pass or reject (re-checked server-side).
  // Passing with a reading out of spec is allowed but never silent — the server rejects it without a
  // justification, so require the note here too.
  const needsOverrideNote = result === 'pass' && outOfSpec.length > 0
  // Photo evidence is mandatory when the grain is actually tested (pass/reject), but NOT when the QM
  // chooses "Proceed w/o test" (not_tested) — there's no reading to evidence, so don't force a photo.
  const photosRequired = result !== 'not_tested'
  const ready = !!result && (isOutsourced || hasLot) && (!photosRequired || photos.length > 0)
    && (!needsOverrideNote || overrideNote.trim().length > 0)

  // Scope the lots to THIS job's grain variety so a Sharbati inspection only offers Sharbati lots
  // (not sugar/leaven/etc.). If the variety has no lots of its own, fall back to all so we never block.
  // In-house MILLING (qm_grain_inspection) draws RAW GRAIN only — never an intermediate good that merely
  // shares the variety (e.g. bought-in "Sharbati wheat IG" flour, category:'other'), which once leaked in
  // here and got milled. The repack/incoming-goods check (qm_incoming_goods_check) is the opposite — it
  // declares intermediate lots — so it stays unrestricted.
  const grainOnly = task.taskType !== 'qm_incoming_goods_check'
  const candidateLots = grainOnly ? openLots.filter(l => l.category === 'grain') : openLots
  // Scope strictly by the product's actual RawMaterial id (resolved via ProductConfig). NO varietyKey
  // fallback — a product's grainVariety is NOT its material's varietyKey (besan→chana-dal), so guessing
  // by varietyKey silently mis-scopes. When the material IS resolved we scope to it exactly, even if that
  // leaves the list empty (the worker declares/adds the correct lot; we never widen to let a wrong grain
  // through). Only when unresolved — blends carry per-ingredient materials, and qm_incoming_goods_check is
  // deliberately unrestricted — do we show all candidate lots.
  const scopedLots = resolvedRawId
    ? candidateLots.filter(l => String(l.rawMaterialId) === resolvedRawId)
    : candidateLots
  // FIFO for freeform (single-grain) rows: open lots oldest-receipt-first, exhausted (remaining<=0) hidden.
  const fifoLots = [...scopedLots].filter(l => l.remaining > 0).sort(fifoSort)
  // Options for a given row: an ingredient-bound row lists only that grain's open lots; a freeform row
  // lists the variety-scoped FIFO pool.
  const rowLots = (row: LotRow): GrainLot[] =>
    row.rawMaterialId
      ? openLots.filter(l => String(l.rawMaterialId) === row.rawMaterialId && l.remaining > 0).sort(fifoSort)
      : fifoLots
  const estGrainKg = Number(task.jobId?.qty) || 0
  const remainingFor = (lotId: string): number | null => openLots.find(l => l.lotId === lotId)?.remaining ?? null
  // Single-grain shortfall nudge: if the selected lots can't cover the job, prompt for another (FIFO
  // draws them in order). Skipped for blends — each grain needs only its fraction, so a whole-job total
  // is meaningless there.
  const selectedRemaining = [...new Set(lotRows.map(r => r.lotId).filter(Boolean))]
    .reduce((s, id) => s + (remainingFor(id) ?? 0), 0)
  const shortKg = !isBlend && hasLot && estGrainKg > 0 ? Math.max(0, estGrainKg - selectedRemaining) : 0

  const submit = () => {
    if (!ready) return
    const nums = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val === '' ? null : val]))
    const lotMap = new Map(openLots.map(l => [l.lotId, l]))
    const declaredLots = lotRows
      .filter(r => r.lotId)
      .map(r => {
        const lot = lotMap.get(r.lotId)
        return lot ? { lotId: lot.lotId, rawMaterialId: String(lot.rawMaterialId) } : null
      })
      .filter((d): d is { lotId: string; rawMaterialId: string } => d !== null)
    const method = task.taskType === 'qm_incoming_goods_check' ? 'incoming_goods_check_form' : 'grain_inspection_form'
    const needsOverride = result === 'pass' && outOfSpec.length > 0
    onSubmit({
      ...nums, odour, visual, result, method, declaredLots, inspectionPhotos: photos,
      outOfSpec, overrideNote: needsOverride ? overrideNote.trim() : '',
    })
  }

  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white' : 'bg-green-600 text-white') : ''}`

  return (
    <div className="space-y-3 mt-2">
      <div>
        <p className="text-xs text-gray-600 mb-1">Visual inspection</p>
        <div className="space-y-1.5">
          {VISUAL.map(([k, label]) => (
            <div key={k} className="flex items-center justify-between gap-2">
              <span className="text-sm text-gray-700">{label}</span>
              <div className="grid grid-cols-2 gap-1 w-36 shrink-0">
                <button type="button" onClick={() => setVis(k, false)}
                  className={`border rounded-lg py-1 text-xs ${visual[k] === false ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>None</button>
                <button type="button" onClick={() => setVis(k, true)}
                  className={`border rounded-lg py-1 text-xs ${visual[k] === true ? 'bg-red-600 text-white border-red-600' : 'border-gray-200'}`}>Present</button>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <span className="text-[11px] text-gray-500">Photo of what you observed</span>
          <ReadingPhotoButton tag="visual" photos={photos} onChange={setPhotos} disabled={loading}
            upload={f => uploadInspectionPhoto(f, orgId)} />
        </div>
      </div>
      {outOfSpec.length > 0 && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-2 text-xs text-red-700">
          <b>{outOfSpec.length === 1 ? '1 reading is' : `${outOfSpec.length} readings are`} out of spec</b> for
          this grain. Rejecting is the normal outcome; passing anyway needs a reason below.
        </div>
      )}
      <div>
        {fields.map(([k, label]) => (
          <div key={k} className="max-w-[10rem]">
            <SpecField param={k} label={label} value={v[k]} onChange={set(k)} spec={qspec} />
            <div className="mt-1">
              <ReadingPhotoButton tag={k} photos={photos} onChange={setPhotos} disabled={loading}
                upload={f => uploadInspectionPhoto(f, orgId)} />
            </div>
          </div>
        ))}
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Odour</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOdour('normal')} className={seg(odour === 'normal')}>Normal</button>
          <button type="button" onClick={() => setOdour('musty')} className={seg(odour === 'musty', true)}>Musty</button>
        </div>
      </div>
      <div className="rounded-lg border border-gray-200 bg-gray-50 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-gray-600">Photo evidence {photosRequired ? '(required)' : '(optional)'}</p>
          <ReadingPhotoButton tag="sample" photos={photos} onChange={setPhotos} disabled={loading}
            upload={f => uploadInspectionPhoto(f, orgId)} />
        </div>
        <p className="mt-0.5 text-[11px] text-gray-500">
          Use the 📷 next to a reading to tag the photo to that test, or the button above for a general sample shot.
        </p>
        <div className="mt-2">
          <InspectionPhotoGallery photos={photos} onChange={setPhotos} disabled={loading} />
        </div>
        {photosRequired && !photos.length && (
          <p className="mt-1 text-[11px] text-amber-700">At least one photo is required to submit this inspection.</p>
        )}
      </div>
      {needsOverrideNote && (
        <label className="block text-xs text-amber-800">
          Reason for accepting this grain despite readings out of spec (required)
          <textarea value={overrideNote} onChange={ev => setOverrideNote(ev.target.value)} rows={2}
            className="mt-1 w-full border border-amber-300 rounded-lg px-3 py-2 text-sm bg-amber-50" />
        </label>
      )}

      <div>
        <p className="text-xs text-gray-600 mb-1">Overall result</p>
        <div className="grid grid-cols-3 gap-2">
          <button type="button" onClick={() => setResult('pass')} className={seg(result === 'pass')}>✓ Pass</button>
          <button type="button" onClick={() => setResult('fail')} className={seg(result === 'fail', true)}>✕ Reject</button>
          <button type="button" onClick={() => setResult('not_tested')} className={seg(result === 'not_tested')}>Proceed w/o test</button>
        </div>
      </div>
      {isOutsourced ? (
        <p className="text-[11px] text-gray-500 bg-gray-50 border border-gray-200 rounded-lg px-2 py-1.5">Outsourced product — no grain lot to declare. This is a receiving QC check; finished stock is booked from the white-label receipt and drawn at dispatch.</p>
      ) : (
      <div>
        <p className="text-xs text-gray-600 mb-1">{task.taskType === 'qm_incoming_goods_check' ? 'Lots received' : 'Lots milled'}</p>
        {isBlend && (
          <p className="text-[11px] text-gray-500 mb-1.5">This blend uses {lotRows.filter(r => r.rawMaterialId).length} grains — a row for each is filled in below. Confirm or change each lot; a grain with no open stock is left blank.</p>
        )}
        {lotsStatus === 'error' && (
          <p className="text-xs text-red-500 mb-1">Couldn't load open lots — try refreshing.</p>
        )}
        {lotsStatus === 'ok' && !isBlend && fifoLots.length === 0 && (
          <p className="text-xs text-amber-600 mb-1">No open lots with stock available.</p>
        )}
        <div className="space-y-1.5">
          {lotRows.map((row, idx) => {
            const opts = rowLots(row)
            const noStock = !!row.rawMaterialId && opts.length === 0
            return (
              <div key={row.id}>
                {row.ingredientName && (
                  <div className="flex items-center justify-between mb-0.5">
                    <span className="text-[11px] font-semibold text-gray-600 capitalize">{row.ingredientName}</span>
                    {noStock && <span className="text-[11px] text-amber-600">no open lot — receive stock</span>}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <select
                    value={row.lotId}
                    onChange={e => setLotRowValue(row.id, e.target.value)}
                    className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white"
                  >
                    <option value="">{noStock ? '— no lot in stock —' : '— select lot (oldest first) —'}</option>
                    {opts.map((l, i) => (
                      <option key={l._id} value={l.lotId}>
                        {i === 0 ? '▶ ' : ''}{l.lotId} · {l.remaining.toLocaleString()} kg{l.materialName && l.materialName !== '—' && !row.ingredientName ? ` · ${l.materialName}` : ''}{l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                      </option>
                    ))}
                  </select>
                  {lotRows.length > 1 && (
                    <button type="button" onClick={() => removeLotRow(row.id)}
                      className="text-gray-400 hover:text-red-500 text-lg leading-none shrink-0">×</button>
                  )}
                  {idx === lotRows.length - 1 && (
                    <button type="button" onClick={addLotRow}
                      className="text-green-600 hover:text-green-700 text-lg leading-none shrink-0">+</button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        {shortKg > 0 && (
          <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5 mt-1">
            ⚠ Selected lots total <b>{selectedRemaining.toLocaleString()} kg</b> — this job needs ~<b>{estGrainKg.toLocaleString()} kg</b> ({shortKg.toLocaleString()} kg short). Add another lot with the <b>+</b>.
          </p>
        )}
        <p className="text-xs text-gray-400 mt-1">Lots are oldest-first (FIFO) with available kg; ▶ marks the FIFO lot. {isBlend ? 'Each grain of the blend has its own row; use + for a second lot of a grain.' : 'Add more than one lot (+) if the order needs it — consumption draws them oldest-first.'}</p>
      </div>
      )}
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold) and halt the chain.</p>}
      {!isOutsourced && !!result && !hasLot && <p className="text-xs text-amber-600">Select at least one lot before submitting.</p>}
      <button onClick={submit} disabled={loading || !ready}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Inspection'}
      </button>
    </div>
  )
}
