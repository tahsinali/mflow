export type Mapping =
  | { kind: 'single' }
  | { kind: 'blend'; components: { rawMaterialId: string; fraction: number }[] }
  | { kind: 'direct'; rawMaterialId: string }
  | { kind: 'unconfigured' }

// Precedence: grainRecipe (blend) → rawMaterialId (direct) → in_house single-grain → unconfigured.
export function resolveMapping(
  cfg: { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null,
  mode: 'in_house' | 'outsourced' | 'repack',
): Mapping {
  const recipe = cfg?.grainRecipe
  if (recipe && recipe.length > 0) {
    return { kind: 'blend', components: recipe.map(c => ({ rawMaterialId: String(c.rawMaterialId), fraction: Number(c.fraction) })) }
  }
  if (cfg?.rawMaterialId) return { kind: 'direct', rawMaterialId: String(cfg.rawMaterialId) }
  if (mode === 'in_house') return { kind: 'single' }
  return { kind: 'unconfigured' }
}

export interface DeclaredLot { lotId: string; rawMaterialId: string }
export interface Debit { lotId: string; rawMaterialId: string; qty: number }

export function splitBlend(
  milledTotalKg: number,
  components: { rawMaterialId: string; fraction: number }[],
  declared: DeclaredLot[],
): { debits: Debit[]; missing: string[] } {
  const byMaterial = new Map(declared.map(d => [d.rawMaterialId, d.lotId]))
  const debits: Debit[] = []
  const missing: string[] = []
  for (const c of components) {
    const lotId = byMaterial.get(c.rawMaterialId)
    if (!lotId) { missing.push(c.rawMaterialId); continue }
    debits.push({ lotId, rawMaterialId: c.rawMaterialId, qty: milledTotalKg * c.fraction })
  }
  return { debits, missing }
}

import RawMaterialLedger from '../models/RawMaterialLedger'
import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import { emitFlag } from './flags'

export async function declaredLotsForJob(orgId: string, jobId: string): Promise<DeclaredLot[]> {
  const insp = await Task.findOne({ orgId, jobId, taskType: 'qm_grain_inspection' }).select('completionData').lean()
  const raw = (insp?.completionData as { declaredLots?: unknown })?.declaredLots
  if (!Array.isArray(raw)) return []
  return raw
    .map(d => ({ lotId: String((d as { lotId?: unknown }).lotId ?? ''), rawMaterialId: String((d as { rawMaterialId?: unknown }).rawMaterialId ?? '') }))
    .filter(d => d.lotId && d.rawMaterialId)
}

async function lotRemaining(orgId: string, lotId: string): Promise<number> {
  const rows = await RawMaterialLedger.find({ orgId, lotId }).select('delta').lean()
  return rows.reduce((sum, r) => sum + (r.delta as number), 0)
}

async function flagDiscrepancy(orgId: string, jobId: string, userId: string, message: string) {
  await emitFlag({
    orgId, type: 'stock_discrepancy', source: 'consumption', severity: 'warning',
    audience: ['inventory_manager'], message, payload: { jobId }, createdBy: userId,
  })
}

export async function consumeInHouseMilling(orgId: string, jobId: string, userId: string): Promise<void> {
  // Idempotency: one debit hook per in_house job.
  const already = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (already) return

  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('milledTotalKg grainVariety productionMode').lean()
  if (!job) return
  const mode = job.productionMode as string | undefined
  if (mode !== 'in_house') return
  const milledTotalKg = Number(job.milledTotalKg)
  if (!Number.isFinite(milledTotalKg) || milledTotalKg <= 0) return

  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('rawMaterialId grainRecipe').lean()
  const mapping = resolveMapping(cfg as { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null, 'in_house')
  const declared = await declaredLotsForJob(orgId, jobId)

  // Hardening (4b): validate each declared lot against the DB — it must exist, be in this org, and be
  // open. The trusted rawMaterialId is the lot doc's, NOT the client-sent completionData value (so a
  // bad grain-inspection payload can't debit the wrong material). Unknown/closed lots are flagged.
  const declaredLotIds = [...new Set(declared.map(d => d.lotId))]
  const lotDocs = declaredLotIds.length
    ? await GrainLot.find({ orgId, lotId: { $in: declaredLotIds } }).select('lotId rawMaterialId status').lean()
    : []
  const lotById = new Map(lotDocs.map(l => [l.lotId as string, l]))
  const validDeclared: DeclaredLot[] = []
  const badLots: string[] = []
  for (const d of declared) {
    const lot = lotById.get(d.lotId)
    if (!lot || lot.status !== 'open') { badLots.push(d.lotId); continue }
    validDeclared.push({ lotId: d.lotId, rawMaterialId: String(lot.rawMaterialId) })
  }
  if (badLots.length > 0) {
    await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${badLots.join(', ')} are unknown, not in this org, or not open — they were skipped (no deduction).`)
  }

  let debits: Debit[] = []
  if (mapping.kind === 'single') {
    if (validDeclared.length !== 1) {
      await flagDiscrepancy(orgId, jobId, userId, `In-house milling consumed ${milledTotalKg} kg but ${validDeclared.length} valid open lot(s) were declared at grain inspection — expected exactly 1. No stock was deducted.`)
      return
    }
    debits = [{ lotId: validDeclared[0].lotId, rawMaterialId: validDeclared[0].rawMaterialId, qty: milledTotalKg }]
  } else if (mapping.kind === 'blend') {
    // Flag declared lots whose material isn't in the recipe (splitBlend would silently ignore them).
    const recipeMatIds = new Set(mapping.components.map(c => c.rawMaterialId))
    const offRecipe = validDeclared.filter(d => !recipeMatIds.has(d.rawMaterialId)).map(d => d.lotId)
    if (offRecipe.length > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${offRecipe.join(', ')} are not in this product's recipe — they were not deducted.`)
    }
    const r = splitBlend(milledTotalKg, mapping.components, validDeclared)
    debits = r.debits
    if (r.missing.length > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Blend milling: no lot declared for material(s) ${r.missing.join(', ')} — those portions were not deducted.`)
    }
  } else {
    return // direct / unconfigured → Slice 4b
  }

  for (const d of debits) {
    await RawMaterialLedger.create({
      orgId, rawMaterialId: d.rawMaterialId, lotId: d.lotId, delta: -d.qty,
      reason: 'consumption', jobId, createdBy: userId,
    })
  }

  // Exhaust depleted lots; flag over-consumption.
  for (const lotId of [...new Set(debits.map(d => d.lotId))]) {
    const remaining = await lotRemaining(orgId, lotId)
    if (remaining <= 0) {
      await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    }
    if (remaining < 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Lot ${lotId} over-consumed by ${Math.abs(remaining)} kg — on-hand is negative. Verify declared lots / milled quantity.`)
    }
  }
}

// ── Slice 4b: repack/outsourced flow-through consumption ──────────────────────────────────────────
// Spices/makhana are received per-job as cost-bearing RawMaterial lots (valuation reversal — NOT the
// quantity-only intermediate-goods StockAdjustment). The receipt auto-creates the lot and links it to
// the job (ProductionJob.receivedLotId); the whole lot is then consumed at the mode's trigger task.

// Find (or create) the cost-bearing RawMaterial that backs a repack/outsourced variety. Auto-created
// like ProductConfig — a spice/makhana that has never been inwarded gets a catalog entry on first
// receipt so its lots/cost surface in the raw-materials category. Category 'other' (not milled grain).
export async function findOrCreateRawMaterialForVariety(orgId: string, varietyKey: string, userId: string): Promise<string> {
  const existing = await RawMaterial.findOne({ orgId, varietyKey }).select('_id').lean()
  if (existing) return String(existing._id)
  const created = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, category: 'other', createdBy: userId })
  return String(created._id)
}

// Consume the lot auto-linked at receipt, whole. Flow-through: everything received for the job is
// consumed at the trigger task, so the lot is debited to zero and exhausted. Idempotent (one debit
// hook per job — repack fires at fill, its later dispatch call no-ops; outsourced fires at dispatch).
// No-op for in_house jobs (they have no receivedLotId; in_house draws via consumeInHouseMilling).
export async function consumeReceivedLot(orgId: string, jobId: string, userId: string): Promise<void> {
  const already = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (already) return

  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('productionMode receivedLotId').lean()
  if (!job) return
  const mode = job.productionMode as string | undefined
  if (mode !== 'repack' && mode !== 'outsourced') return
  const lotId = job.receivedLotId as string | undefined
  if (!lotId) return

  const lot = await GrainLot.findOne({ orgId, lotId }).select('rawMaterialId').lean()
  if (!lot) {
    await flagDiscrepancy(orgId, jobId, userId, `Received lot ${lotId} not found at consumption — no stock was deducted.`)
    return
  }
  const remaining = await lotRemaining(orgId, lotId)
  if (remaining <= 0) return // nothing left to draw (already written off / closed)

  await RawMaterialLedger.create({
    orgId, rawMaterialId: lot.rawMaterialId, lotId, delta: -remaining,
    reason: 'consumption', jobId, createdBy: userId,
  })
  await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
}

// Draw `required` kg of an ADDITIVE RawMaterial from its OPEN lots, oldest-first (FEFO). Writes one
// consumption ledger row per lot touched and exhausts depleted lots. Returns the unmet shortfall (0 if fully drawn).
async function drawAdditiveFefo(orgId: string, rawMaterialId: string, required: number, jobId: string, userId: string): Promise<number> {
  const lots = await GrainLot.find({ orgId, rawMaterialId, status: 'open' }).sort({ receivedAt: 1, createdAt: 1 }).select('lotId').lean()
  let need = required
  for (const lot of lots) {
    if (need <= 0) break
    const avail = await lotRemaining(orgId, lot.lotId as string)
    if (avail <= 0) continue
    const take = Math.min(avail, need)
    await RawMaterialLedger.create({
      orgId, rawMaterialId, lotId: lot.lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId,
    })
    need -= take
    if (avail - take <= 0) {
      await GrainLot.findOneAndUpdate({ orgId, lotId: lot.lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    }
  }
  return Math.max(0, need)
}

// Assembly-blend consumption — fires when a blender_blend_mix task completes. The blend OUTPUT (this
// job's sub-lots × kgPerDrum) drives how much of each component is drawn. INTERMEDIATE components are
// derived in computeStock (no ledger); here we only debit ADDITIVE components from raw stock, FEFO.
// Idempotent: one raw-ledger debit hook per job (matches consumeInHouseMilling / consumeReceivedLot).
export async function consumeBlend(orgId: string, jobId: string, userId: string): Promise<void> {
  const already = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (already) return

  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('grainVariety').lean()
  if (!job?.grainVariety) return
  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('productType blendRecipe kgPerDrum').lean() as
    { productType?: string; blendRecipe?: { kind: string; ref: string; fraction: number }[]; kgPerDrum?: number } | null
  if (!cfg || cfg.productType !== 'blend') return
  const recipe = cfg.blendRecipe ?? []
  const kgPerDrum = Number(cfg.kgPerDrum) || 0

  const subs = await SubLot.find({ orgId, jobId }).select('drumCount').lean()
  const outputKg = subs.reduce((s, sl) => s + (Number(sl.drumCount) || 0) * kgPerDrum, 0)
  if (outputKg <= 0) return

  for (const c of recipe) {
    if (c.kind !== 'additive') continue // intermediate draw is derived in computeStock
    const required = outputKg * c.fraction
    if (required <= 0) continue
    const shortfall = await drawAdditiveFefo(orgId, c.ref, required, jobId, userId)
    if (shortfall > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Blend additive ${c.ref}: short by ${shortfall.toFixed(2)} kg — open lots were insufficient.`)
    }
  }
}
