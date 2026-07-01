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
import { emitFlag } from './flags'

export async function declaredLotsForJob(orgId: string, jobId: string): Promise<DeclaredLot[]> {
  const insp = await Task.findOne({ orgId, jobId, taskType: { $in: ['qm_grain_inspection', 'qm_incoming_goods_check'] } }).select('completionData').lean()
  const raw = (insp?.completionData as { declaredLots?: unknown })?.declaredLots
  if (!Array.isArray(raw)) return []
  return raw
    .map(d => ({ lotId: String((d as { lotId?: unknown }).lotId ?? ''), rawMaterialId: String((d as { rawMaterialId?: unknown }).rawMaterialId ?? '') }))
    .filter(d => d.lotId && d.rawMaterialId)
}

export async function consumeDeclaredForRun(
  orgId: string, jobId: string, qtyKg: number, userId: string,
): Promise<{ lotId: string; kg: number }[]> {
  if (await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })) return []
  if (!(qtyKg > 0)) return []
  const declared = await declaredLotsForJob(orgId, jobId)
  if (!declared.length) { await flagDiscrepancy(orgId, jobId, userId, `No lot declared at inspection — ${qtyKg} kg not deducted.`); return [] }

  // The SKU's expected variety (same resolution the availability gate uses). Null when the repack
  // SKU has no grainVariety set — then we skip the cross-check (Task 2 surfaces that gap separately).
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('grainVariety').lean()
  const expectedVariety = job?.grainVariety as string | null | undefined

  // Trust the GrainLot doc's material, not the client-sent completionData rawMaterialId.
  const lotDocs = await GrainLot.find({ orgId, lotId: { $in: declared.map(d => d.lotId) } }).select('lotId rawMaterialId status').lean()
  const lotById = new Map(lotDocs.map(l => [l.lotId as string, l]))

  // Resolve each lot's material variety key so we can cross-check against the job's grainVariety string
  // directly — avoids needing a separate expectedId lookup that fails when no RawMaterial doc exists yet.
  const lotMaterialIds = [...new Set(lotDocs.map(l => String(l.rawMaterialId)))]
  const lotMaterials = lotMaterialIds.length
    ? await RawMaterial.find({ orgId, _id: { $in: lotMaterialIds } }).select('_id varietyKey').lean()
    : []
  const materialVarietyById = new Map(lotMaterials.map(m => [String(m._id), m.varietyKey as string]))

  const offMaterial: string[] = []
  const debits: { lotId: string; kg: number }[] = []
  let remaining = qtyKg
  for (let i = 0; i < declared.length && remaining > 0; i++) {
    const { lotId } = declared[i]
    const lot = lotById.get(lotId)
    if (!lot || lot.status !== 'open') {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lot ${lotId} is unknown, not in this org, or not open — skipped (no deduction).`)
      continue
    }
    const rawMaterialId = String(lot.rawMaterialId)
    const lotVarietyKey = materialVarietyById.get(rawMaterialId)
    if (expectedVariety && lotVarietyKey && lotVarietyKey !== expectedVariety) offMaterial.push(lotId)
    const avail = await lotRemaining(orgId, lotId)
    const isLast = i === declared.length - 1
    const take = isLast ? remaining : Math.min(avail, remaining)
    if (take <= 0) continue
    await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId })
    if (take >= avail) await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    if (isLast && take > avail) {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lots short by ${Math.round(take - avail)} kg — drawn anyway; replenish.`)
    }
    debits.push({ lotId, kg: take }); remaining -= take
  }
  if (offMaterial.length) {
    await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${offMaterial.join(', ')} are not the material configured for this SKU (${expectedVariety}) — deducted as declared; verify what was packed.`)
  }
  return debits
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
    ? await GrainLot.find({ orgId, lotId: { $in: declaredLotIds } }).select('lotId rawMaterialId status receivedAt createdAt').lean()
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
  if (mapping.kind === 'single' || mapping.kind === 'direct') {
    // 'single' = in_house grain, material inferred from the declared lot(s).
    // 'direct'  = in_house grain with an explicit 1:1 product→raw mapping (advisory cross-check below).
    // One OR MORE lots may be declared: when the order needs more than one lot's worth, the QM picks
    // several. We FIFO-allocate milledTotalKg across them — oldest receipt first, depleting each down
    // to its remaining before moving on; the last declared lot absorbs any overflow (→ negative +
    // over-consumption flag below) so a deliberate short-pick is surfaced, never silently swallowed.
    if (validDeclared.length === 0) {
      await flagDiscrepancy(orgId, jobId, userId, `In-house milling consumed ${milledTotalKg} kg but no valid open lot was declared at grain inspection. No stock was deducted.`)
      return
    }
    if (mapping.kind === 'direct') {
      const off = validDeclared.filter(d => d.rawMaterialId !== mapping.rawMaterialId).map(d => d.lotId)
      if (off.length) await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${off.join(', ')} are not the raw material configured for this product — deducted as declared; verify the grain milled.`)
    }
    const receivedAt = (lotId: string) => {
      const l = lotById.get(lotId) as { receivedAt?: Date; createdAt?: Date } | undefined
      return new Date((l?.receivedAt ?? l?.createdAt ?? 0) as Date).getTime()
    }
    const ordered = [...validDeclared].sort((a, b) => receivedAt(a.lotId) - receivedAt(b.lotId))
    let left = milledTotalKg
    for (let i = 0; i < ordered.length && left > 0; i++) {
      const d = ordered[i]
      const isLast = i === ordered.length - 1
      const rem = await lotRemaining(orgId, d.lotId)
      const take = isLast ? left : Math.max(0, Math.min(left, rem)) // last lot absorbs the overflow
      if (take > 0) { debits.push({ lotId: d.lotId, rawMaterialId: d.rawMaterialId, qty: take }); left -= take }
    }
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
    return // unconfigured → no mapping to debit against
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

// Defense-in-depth (2026-06-26): an in_house job that milled grain but reached dispatch with NO
// consumption ledger row means raw stock silently never moved — the failure mode that let the
// 'direct'-mapping bug hide. Flag it LOUDLY at dispatch rather than auto-consuming (a silent self-heal
// would just re-hide a broken milling-time consume). Only fires for in_house jobs that actually milled.
export async function reconcileInHouseConsumption(orgId: string, jobId: string, userId: string): Promise<void> {
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('milledTotalKg productionMode').lean()
  if (!job || (job.productionMode as string) !== 'in_house') return
  const milled = Number(job.milledTotalKg)
  if (!Number.isFinite(milled) || milled <= 0) return
  const consumed = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (consumed) return
  await flagDiscrepancy(orgId, String(jobId), userId, `In-house job milled ${milled} kg but dispatched with NO grain consumption recorded — raw stock was not deducted. Check the product→raw mapping + declared lot, then backfill.`)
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
