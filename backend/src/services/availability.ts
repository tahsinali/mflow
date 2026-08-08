// Single source of truth for on-hand-vs-required across raw grain, intermediate flour, and packing
// materials. Pure helpers (below) are unit-tested without a DB; the async orchestrators (Task 3)
// compose them with the existing on-hand derivations.

// Stock-shortage alarms (low_stock + task_blocked) notify the whole management chain.
export const STOCK_ALARM_AUDIENCE = ['inventory_manager', 'supervisor', 'ops_manager', 'plant_manager']

// Grain needed to yield `flourTargetKg`, markup form: add the loss fraction (1 − yield) as markup.
// 0.92 yield → ×1.08 → 1000 kg flour needs 1080 kg grain.
export function requiredGrainKg(flourTargetKg: number, yieldPct: number): number {
  const loss = 1 - yieldPct
  return flourTargetKg * (1 + loss)
}

// Flour (kg) a packing job consumes: units × packSize.
export function requiredFlourKg(targetUnits: number, packSizeGrams: number): number {
  return (targetUnits * packSizeGrams) / 1000
}

// Max whole units producible right now: floor(onHand / perUnit) per input, min across inputs.
// Empty input list or any zero-stock binding input → 0.
export function capacityUnits(reqs: { onHand: number; perUnit: number }[]): number {
  if (!reqs.length) return 0
  return Math.min(...reqs.map(r => (r.perUnit > 0 ? Math.floor(r.onHand / r.perUnit) : 0)))
}

// ── Async orchestrators ──────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose'
import { subLotKg } from './subLotKg'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import MaterialLedger from '../models/MaterialLedger'
import PackTally from '../models/PackTally'
import RawMaterial from '../models/RawMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import Organization from '../models/Organization'
import { computeOnHand, categoriesForTask, evaluateStatus, expandBomDemand } from './materials'
import { computeOnHandByMaterial } from './rawStock'
import { computeStock } from './stock'
import { resolveRawMaterialId, rawMaterialIdByVariety } from './rawIdentity'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'

export type Shortage = {
  kind: 'packing' | 'flour' | 'grain'
  refId: string; name: string; required: number; onHand: number; deficit: number
}
export interface TaskAvailability { maxUnits: number; remaining: number; shortages: Shortage[] }

export interface GatedJob {
  _id: unknown; clientSku?: string | null; targetUnits?: number | null
  grainVariety?: string | null; packSizeGrams?: number | null
  productionMode?: string | null
}

// Checkout: flour (kg) already committed to OTHER in-progress draws of this variety, so a new draw's
// available pool is on-hand minus this. Still-owed = (targetUnits − tallied) × packSize, per job.
// W4: the flour draw happens at the fill step for in-flight jobs, or — post-merge — at the terminal
// Pack card (packer_box_and_carton) for new-graph jobs (no fill task). A job that HAS a fill task
// draws at fill; its Pack card must NOT be double-counted (its flour is/was drawn at fill).
export async function committedFlourKg(orgId: string, variety: string, exceptJobId: string): Promise<number> {
  const [fills, packs] = await Promise.all([
    Task.find({ orgId, taskType: 'packer_fill_pouches', status: 'in_progress' }).select('jobId').lean(),
    Task.find({ orgId, taskType: 'packer_box_and_carton', status: 'in_progress' }).select('jobId').lean(),
  ])
  const fillJobIds = new Set(fills.map(f => String(f.jobId)))
  // Per job, the tally step where flour is drawn: fill if the job has a fill task, else the Pack card.
  const drawStep = new Map<string, 'packer_fill_pouches' | 'packer_box_and_carton'>()
  for (const f of fills) drawStep.set(String(f.jobId), 'packer_fill_pouches')
  for (const p of packs) { const id = String(p.jobId); if (!fillJobIds.has(id)) drawStep.set(id, 'packer_box_and_carton') }
  const jobIds = [...drawStep.keys()].filter(id => id !== exceptJobId)
  if (!jobIds.length) return 0
  // Only in-house jobs draw from the intermediate flour pool; repack/outsourced draws pull from raw
  // material (see evaluateTask's branch), so their commitments must NOT deflate flour availability.
  const jobs = await ProductionJob.find({
    _id: { $in: jobIds }, orgId, grainVariety: variety,
    productionMode: { $nin: ['repack', 'outsourced'] },
  }).select('_id targetUnits packSizeGrams').lean()
  let committed = 0
  for (const j of jobs) {
    const step = drawStep.get(String(j._id))!
    const tallies = await PackTally.find({ orgId, jobId: j._id, taskType: step }).select('count').lean()
    const tallied = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
    const owed = Math.max(0, (Number(j.targetUnits) || 0) - tallied)
    committed += (owed * (Number(j.packSizeGrams) || 0)) / 1000
  }
  return committed
}

// Physical drawable flour (kg) for a job's fill/pack draw step, RIGHT NOW — the raw on-hand pool with
// NO forward per-job commitment reservation. This is the pack-tally negativity gate's input: it blocks
// a tally that would draw more flour than currently exists (driving intermediate goods negative), and
// nothing more. Deliberately point-in-time and reservation-free — flour keeps arriving from sieving
// through the day, so a blocked packer just retries once more is on hand, never blocked at the start.
// In-house draws the QC-passed intermediate pool; repack/outsourced draw the variety's raw material.
// Returns null when the job binds no flour (no variety / no pack size) → caller applies no gate.
export async function drawableFlourKg(
  orgId: string,
  job: { grainVariety?: string | null; packSizeGrams?: number | null; productionMode?: string | null },
): Promise<number | null> {
  if (!job.packSizeGrams) return null
  // Outsourced stock is received finished goods (units), gated separately via whiteLabelFgOnHand — not
  // a raw material or the flour pool. Returning null here means "no kg gate"; the FG gate handles it.
  if (job.productionMode === 'outsourced') return null
  if (!job.grainVariety) return null
  if (job.productionMode === 'repack') {
    const rawId = await resolveRawMaterialId(orgId, job.grainVariety)
    if (!rawId) return 0
    const deltas = await RawMaterialLedger.find({ orgId, rawMaterialId: rawId }).select('rawMaterialId delta').lean()
    return computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))[rawId] ?? 0
  }
  const stock = await computeStock(orgId)
  return Math.max(0, stock[job.grainVariety]?.qcPassedOnHand ?? 0)
}

// Bought-in "intermediate goods" flour on hand (kg) for a variety — the same-variety RawMaterial that
// is NOT raw grain (category ≠ 'grain' is the codebase's definition of intermediate goods, see
// intermediateMaterials.ts `findNonGrain`). On-hand is the RawMaterialLedger sum, which by
// construction counts ONLY QC-released stock: recordInwarding writes the receipt row only for an
// open/released lot, never for a quarantined one (rawInwarding.ts). So this is drawable, QC-safe stock.
// Raw grain (category 'grain') is milled, never packed as-is, and is deliberately never returned here.
// Returns 0 when no bought-in flour material exists for the variety.
export async function boughtInFlourOnHand(orgId: string, variety: string): Promise<number> {
  const raw = await RawMaterial.findOne({ orgId, varietyKey: variety, category: { $ne: 'grain' }, active: true })
    .select('_id').lean()
  if (!raw) return 0
  const deltas = await RawMaterialLedger.find({ orgId, rawMaterialId: raw._id }).select('rawMaterialId delta').lean()
  const onHand = computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))
  return Math.max(0, onHand[String(raw._id)] ?? 0)
}

// Received white-label finished-goods on hand (UNITS) for a SKU — an OUTSOURCED product is bought
// already packed and its stock lives in FinishedGoodsLot (source 'white_label'), keyed by clientSku,
// NOT as a raw material or the flour pool (see services/finishedGoods.ts). On-hand = Σ ledger delta
// (received − dispatched), floored at 0. This is the pack/carton gate's input for outsourced jobs.
export async function whiteLabelFgOnHand(orgId: string, clientSku: string): Promise<number> {
  const lots = await FinishedGoodsLot.find({ orgId, source: 'white_label', clientSku }).select('_id').lean()
  if (!lots.length) return 0
  const ids = lots.map(l => l._id)
  const rows = await FinishedGoodsLedger.find({ orgId, lotId: { $in: ids } }).select('delta').lean()
  return Math.max(0, rows.reduce((s, r) => s + (Number(r.delta) || 0), 0))
}

// Live availability for one gated packing task: how many units can be made now (maxUnits), how many
// are still owed (remaining = targetUnits − already-tallied), and which inputs are short for the
// remainder. Inputs = the BOM materials this step physically consumes (categoriesForTask), plus the
// intermediate flour bound at the fill step.
export async function evaluateTask(orgId: string, job: GatedJob, taskType: string): Promise<TaskAvailability> {
  const categories = categoriesForTask(taskType)
  const targetUnits = Number(job.targetUnits) || 0
  const sku = job.clientSku ?? undefined

  const inputs: { kind: 'packing' | 'flour'; refId: string; name: string; perUnit: number; onHand: number }[] = []

  if (sku && categories.length) {
    const [bom, packMats, packDeltas] = await Promise.all([
      MaterialBom.findOne({ orgId, productSku: sku }).lean(),
      PackingMaterial.find({ orgId }).select('name category').lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const matMeta = new Map(packMats.map(m => [String(m._id), { name: m.name as string, category: m.category as string }]))
    const onHandByMat = computeOnHand(packDeltas.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
    const lines = (bom?.lines as Array<{ materialId: unknown; qty: number }> | undefined) ?? []
    for (const line of lines) {
      const id = String(line.materialId)
      const meta = matMeta.get(id)
      if (!meta || !categories.includes(meta.category)) continue
      inputs.push({ kind: 'packing', refId: id, name: meta.name, perUnit: Number(line.qty) || 0, onHand: onHandByMat[id] ?? 0 })
    }
  }

  // The flour draw consumes the variety's material: intermediate flour for in-house, but the RAW
  // material drawn from shared lots for repack/outsourced (which produce no intermediate flour). W4:
  // the draw step is fill for in-flight jobs, or the terminal Pack card (packer_box_and_carton) for
  // new-graph jobs. Only gate the Pack card on flour when the job has NO fill task — otherwise fill
  // already drew, and re-adding the flour input would spuriously block the Pack card.
  const isFlourDrawStep = taskType === 'packer_fill_pouches' ||
    (taskType === 'packer_box_and_carton' && !(await Task.exists({ orgId, jobId: job._id as any, taskType: 'packer_fill_pouches' })))
  if (isFlourDrawStep && job.productionMode === 'outsourced' && sku) {
    // Outsourced = bought already packed; its stock is received white-label finished goods (units),
    // keyed by clientSku — gate the carton step on that on-hand, not a raw material / the flour pool.
    inputs.push({ kind: 'flour', refId: sku, name: 'received stock', perUnit: 1, onHand: await whiteLabelFgOnHand(orgId, sku) })
  } else if (isFlourDrawStep && job.grainVariety && job.packSizeGrams) {
    const perUnit = Number(job.packSizeGrams) / 1000
    let onHand = 0
    if (job.productionMode === 'repack') {
      const rawId = await resolveRawMaterialId(orgId, job.grainVariety)
      if (rawId) {
        const deltas = await RawMaterialLedger.find({ orgId, rawMaterialId: rawId }).select('rawMaterialId delta').lean()
        onHand = computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))[rawId] ?? 0
      }
    } else {
      // W2: in-house fill can only draw QC-passed intermediate flour, so the availability gate uses
      // qcPassedOnHand. When a variety has produce that hasn't cleared the moisture gate yet, this is
      // below onHand → the card soft-blocks ("waiting on QC-passed flour") until QC clears it.
      const stock = await computeStock(orgId)
      const gross = stock[job.grainVariety]?.qcPassedOnHand ?? 0
      const committed = await committedFlourKg(orgId, job.grainVariety, String(job._id))
      onHand = gross - committed
    }
    inputs.push({ kind: 'flour', refId: job.grainVariety, name: job.grainVariety, perUnit, onHand })
  }

  const tallies = await PackTally.find({ orgId, jobId: job._id as mongoose.Types.ObjectId, taskType }).select('count').lean()
  const packedSoFar = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
  const remaining = Math.max(0, targetUnits - packedSoFar)

  // No tracked inputs at all (e.g. the SKU has no BOM and this step binds no flour) means there's
  // nothing to gate on — the step is unconstrained, not zero-capacity. Returning 0 here would falsely
  // drop the card into "Waiting on materials" and hard-block completion. Treat it as able to make the
  // full remainder so the gate only ever fires on a *known* shortage.
  const maxUnits = inputs.length
    ? capacityUnits(inputs.map(i => ({ onHand: i.onHand, perUnit: i.perUnit })))
    : remaining
  const shortages: Shortage[] = []
  for (const i of inputs) {
    const required = remaining * i.perUnit
    if (i.onHand < required) {
      shortages.push({ kind: i.kind, refId: i.refId, name: i.name, required, onHand: i.onHand, deficit: required - i.onHand })
    }
  }
  return { maxUnits, remaining, shortages }
}

export type InventoryKind = 'packing' | 'raw' | 'intermediate'
export interface ItemStatus {
  kind: InventoryKind; refId: string; name: string
  onHand: number; reactiveShort: boolean; projectedShort: boolean
}

// Portfolio-level shortage scan for the procurement sweep. Per material/variety: reactiveShort =
// on-hand at/below its reorder threshold (packing/raw) or safety floor (intermediate); projectedShort
// = committed upcoming-job demand within the horizon exceeds on-hand. Read-only; no persistence here.
export async function scanInventory(orgId: string): Promise<ItemStatus[]> {
  const org = await Organization.findOne({ slug: orgId }).lean()
  const horizonDays = ((org?.settings as { stockHorizonDays?: number } | undefined)?.stockHorizonDays) ?? 3
  const until = new Date(); until.setDate(until.getDate() + horizonDays)

  const upcoming = await ProductionJob.find({
    orgId,
    deliveryDeadline: { $lte: until },
    status: { $nin: ['completed', 'dispatched', 'cancelled', 'expired', 'superseded'] },
  }).select('clientSku targetUnits grainVariety packSizeGrams').lean()

  const out: ItemStatus[] = []

  // ── Packing materials ──
  const [packMats, packDeltas, boms] = await Promise.all([
    PackingMaterial.find({ orgId, active: true }).select('name amberThreshold redThreshold').lean(),
    MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    MaterialBom.find({ orgId }).select('productSku lines').lean(),
  ])
  const packOnHand = computeOnHand(packDeltas.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
  const packDemand = expandBomDemand(
    boms.map(b => ({ sku: b.productSku as string, lines: (b.lines as Array<{ materialId: unknown; qty: number; isDefault: boolean }>).map(l => ({ materialId: String(l.materialId), qty: l.qty, isDefault: l.isDefault })) })),
    upcoming.filter(j => j.clientSku).map(j => ({ sku: String(j.clientSku), units: Number(j.targetUnits) || 0 })),
  )
  for (const m of packMats) {
    const onHand = packOnHand[String(m._id)] ?? 0
    out.push({
      kind: 'packing', refId: String(m._id), name: m.name as string, onHand,
      reactiveShort: evaluateStatus(onHand, m.amberThreshold as number, m.redThreshold as number) !== 'ok',
      projectedShort: (packDemand[String(m._id)] ?? 0) > onHand,
    })
  }

  // ── Raw materials (grain), reorder thresholds + grain demand by varietyKey ──
  const [rawMats, rawDeltas] = await Promise.all([
    RawMaterial.find({ orgId, active: true }).select('name varietyKey amberThreshold redThreshold').lean(),
    RawMaterialLedger.find({ orgId }).select('rawMaterialId delta').lean(),
  ])
  const rawOnHand = computeOnHandByMaterial(rawDeltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))
  // Grain (kg) demanded per variety = Σ requiredGrainKg(job flour target, yield) over upcoming jobs.
  const cfgs = await ProductConfig.find({ orgId }).select('productKey yieldPct minStockKg milledRecipe blendRecipe').lean()
  const yieldByVariety = new Map(cfgs.map(c => [String(c.productKey), (c.yieldPct as number) ?? 0.92]))
  const cfgByKey = new Map(cfgs.map(c => [String(c.productKey), c as {
    milledRecipe?: { rawMaterialId: unknown; fraction: number }[]
    blendRecipe?: { kind: string; ref: string; fraction: number }[]
  }]))
  // Attribute each upcoming job's grain demand to the RawMaterial its product actually draws from —
  // resolved via ProductConfig.rawMaterialId, NOT by assuming varietyKey === grainVariety (which fails
  // for products whose product key differs from their material's varietyKey, e.g. besan→chana-dal).
  const rawIdByVariety = await rawMaterialIdByVariety(orgId, upcoming.map(j => j.grainVariety as string | undefined))
  const grainDemandByRawId: Record<string, number> = {}
  const addDemand = (rawId: string, kg: number) => { grainDemandByRawId[rawId] = (grainDemandByRawId[rawId] ?? 0) + kg }
  for (const j of upcoming) {
    const v = j.grainVariety as string | undefined
    if (!v) continue
    const flourKg = requiredFlourKg(Number(j.targetUnits) || 0, Number(j.packSizeGrams) || 0)
    const yieldPct = yieldByVariety.get(v) ?? 0.92
    const rawId = rawIdByVariety.get(v)
    if (rawId) { addDemand(rawId, requiredGrainKg(flourKg, yieldPct)); continue }   // single-material milled/repack
    // Multi-component product: no single FK. Charge component demand from the recipe.
    const cfg = cfgByKey.get(v)
    if (!cfg) continue   // unconfigured — nothing to charge
    if (cfg.milledRecipe?.length) {
      // Multi-grain milled grist: split the grossed-up grain demand across components by fraction.
      const grist = requiredGrainKg(flourKg, yieldPct)
      for (const c of cfg.milledRecipe) addDemand(String(c.rawMaterialId), grist * Number(c.fraction))
    } else if (cfg.blendRecipe?.length) {
      // Assembly blend: grain/intermediate components are milled to order (their raw demand is charged
      // via the milling sub-jobs provisionBlendComponents spawns, sized to the pool shortfall — counting
      // them here too would double-count). ADDITIVE/repack are drawn straight from raw lots, so their
      // demand (= output kg × fraction, no yield gross-up) must be charged here or it is invisible.
      for (const c of cfg.blendRecipe) {
        if (c.kind === 'additive' || c.kind === 'repack') addDemand(String(c.ref), flourKg * Number(c.fraction))
      }
    }
  }
  for (const m of rawMats) {
    const onHand = rawOnHand[String(m._id)] ?? 0
    out.push({
      kind: 'raw', refId: String(m._id), name: m.name as string, onHand,
      reactiveShort: evaluateStatus(onHand, m.amberThreshold as number, m.redThreshold as number) !== 'ok',
      projectedShort: (grainDemandByRawId[String(m._id)] ?? 0) > onHand,
    })
  }

  // ── Intermediate goods (flour) per variety: safety floor (minStockKg) ──
  const stock = await computeStock(orgId)
  const minByVariety = new Map(cfgs.map(c => [String(c.productKey), (c.minStockKg as number) ?? 0]))
  for (const [variety, s] of Object.entries(stock)) {
    const onHand = s.onHand
    const floor = minByVariety.get(variety) ?? 0
    out.push({
      kind: 'intermediate', refId: variety, name: variety, onHand,
      reactiveShort: onHand <= floor && floor > 0,
      projectedShort: false, // projected flour shortfall is surfaced by the existing /stock/alerts banner
    })
  }

  return out
}

export interface BlendAvailability {
  maxKg: number
  remaining: number
  shortages: { kind: 'intermediate' | 'additive'; refId: string; name: string; required: number; onHand: number; deficit: number }[]
}

// Capacity for a blend (assembly) step in KG. To make 1 kg of blend you need `fraction` kg of each
// component, so maxKg = min over components of floor(onHand / fraction). Intermediate components read
// the derived flour pool (computeStock); additive components read raw on-hand (Σ ledger delta).
export async function evaluateBlend(
  orgId: string, job: { _id: mongoose.Types.ObjectId | string; grainVariety?: string | null; qty?: number | null },
): Promise<BlendAvailability> {
  const variety = job.grainVariety ?? undefined
  if (!variety) return { maxKg: 0, remaining: 0, shortages: [] }
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('blendRecipe kgPerDrum').lean() as
    { blendRecipe?: { kind: string; ref: string; fraction: number }[]; kgPerDrum?: number } | null
  const recipe = cfg?.blendRecipe ?? []
  const kgPerDrum = Number(cfg?.kgPerDrum) || 0

  // remaining = target kg − this job's already-produced output (its sub-lots' kg)
  const subs = await SubLot.find({ orgId, jobId: job._id }).select('drumCount kg').lean()
  const producedKg = subs.reduce((s, sl) => s + subLotKg(sl.kg, sl.drumCount, kgPerDrum), 0)
  const remaining = Math.max(0, (Number(job.qty) || 0) - producedKg)

  if (!recipe.length) return { maxKg: remaining, remaining, shortages: [] }

  const stock = await computeStock(orgId)
  // Additive components reference a RawMaterial by _id — resolve those ids to names so the shortage
  // card shows "Turmeric" rather than a raw ObjectId. Intermediate/grain refs are variety keys, which
  // are already human-readable.
  const additiveRefs = recipe.filter(c => c.kind !== 'intermediate' && c.kind !== 'grain').map(c => c.ref)
  const addName = new Map<string, string>()
  if (additiveRefs.length) {
    const mats = await RawMaterial.find({ orgId, _id: { $in: additiveRefs } }).select('name').lean()
    for (const m of mats as { _id: mongoose.Types.ObjectId; name?: string }[]) addName.set(String(m._id), m.name ?? String(m._id))
  }
  const inputs: { kind: 'intermediate' | 'additive'; ref: string; name: string; perKg: number; onHand: number }[] = []
  for (const c of recipe) {
    if (c.kind === 'intermediate' || c.kind === 'grain') {
      // 'grain' (milled to order) and 'intermediate' both draw the QC-passed flour pool.
      inputs.push({ kind: 'intermediate', ref: c.ref, name: c.ref, perKg: c.fraction, onHand: stock[c.ref]?.qcPassedOnHand ?? 0 })   // W2: blend draws QC-passed flour too
    } else {
      const rows = await RawMaterialLedger.find({ orgId, rawMaterialId: c.ref }).select('delta').lean()
      const onHand = rows.reduce((s, r) => s + (r.delta as number), 0)
      inputs.push({ kind: 'additive', ref: c.ref, name: addName.get(String(c.ref)) ?? c.ref, perKg: c.fraction, onHand })
    }
  }

  const maxKg = inputs.length
    ? Math.min(...inputs.map(i => (i.perKg > 0 ? Math.floor(i.onHand / i.perKg) : 0)))
    : remaining
  const shortages: BlendAvailability['shortages'] = []
  for (const i of inputs) {
    const required = remaining * i.perKg
    const deficit = required - i.onHand
    // Flag a shortage only when the job still needs input (required>0) AND the shortfall is a real,
    // whole unit. A deficit that rounds to 0 is floating-point/rounding noise, not a shortage — it
    // was surfacing as an alarming but meaningless "(−0)" on the card.
    if (required > 0 && Math.round(deficit) >= 1) {
      shortages.push({ kind: i.kind, refId: i.ref, name: i.name, required, onHand: i.onHand, deficit })
    }
  }
  return { maxKg, remaining, shortages }
}
