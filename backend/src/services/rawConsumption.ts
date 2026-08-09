export type Mapping =
  | { kind: 'single' }
  | { kind: 'blend'; components: { rawMaterialId: string; fraction: number }[] }
  | { kind: 'direct'; rawMaterialId: string }
  | { kind: 'unconfigured' }

// Precedence: milledRecipe (blend) → rawMaterialId (direct) → in_house single-grain → unconfigured.
export function resolveMapping(
  cfg: { rawMaterialId?: unknown; milledRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null,
  mode: 'in_house' | 'outsourced' | 'repack',
): Mapping {
  const recipe = cfg?.milledRecipe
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
import { subLotKg } from './subLotKg'
import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import { emitFlag } from './flags'
import { drawIntermediateFefo } from './intermediateConsumption'
import { resolveRawMaterialId } from './rawIdentity'
import { notExpiredMatch, isExpired } from './expiry'

export async function declaredLotsForJob(orgId: string, jobId: string): Promise<DeclaredLot[]> {
  // Milled jobs declare lots at inspection; assembly-blend jobs declare their ADDITIVE lots on the
  // Blend & Mix task instead (a blend has no grain inspection). A job is one or the other, so the $in
  // resolves to exactly one source.
  const insp = await Task.findOne({ orgId, jobId, taskType: { $in: ['qm_grain_inspection', 'qm_incoming_goods_check', 'blender_blend_mix'] } }).select('completionData').lean()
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

  // The RawMaterial this SKU is configured to consume — resolved via ProductConfig.rawMaterialId (the
  // authoritative link), NOT by matching a lot's varietyKey against the job's grainVariety string. A
  // product's grainVariety is not reliably its material's varietyKey (e.g. Garam masala→garam-masala),
  // so the old string compare false-flagged correct lots for divergent products. Null when the SKU has
  // no configured material — then we skip the cross-check (that gap is surfaced separately).
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('grainVariety').lean()
  const expectedVariety = job?.grainVariety as string | null | undefined
  const expectedRawId = await resolveRawMaterialId(orgId, expectedVariety)

  // Trust the GrainLot doc's material, not the client-sent completionData rawMaterialId.
  const lotDocs = await GrainLot.find({ orgId, lotId: { $in: declared.map(d => d.lotId) } }).select('lotId rawMaterialId status expiresAt').lean()
  const lotById = new Map(lotDocs.map(l => [l.lotId as string, l]))
  const now = new Date()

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
    // Hard block: an expired lot is never consumed, even if declared and open.
    if (isExpired((lot as any).expiresAt, now)) {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lot ${lotId} is EXPIRED — skipped (no deduction). Replace with in-date stock.`)
      continue
    }
    const rawMaterialId = String(lot.rawMaterialId)
    if (expectedRawId && rawMaterialId !== expectedRawId) offMaterial.push(lotId)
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

// Exported (not just module-private) so other callers with their own overdraw guards — e.g.
// services/production.ts's job-less production runs — read the ledger the exact same way rather
// than growing a second copy of this sum.
export async function lotRemaining(orgId: string, lotId: string): Promise<number> {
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

  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('rawMaterialId milledRecipe').lean()
  const mapping = resolveMapping(cfg as { rawMaterialId?: unknown; milledRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null, 'in_house')
  const declared = await declaredLotsForJob(orgId, jobId)

  // Hardening (4b): validate each declared lot against the DB — it must exist, be in this org, and be
  // open. The trusted rawMaterialId is the lot doc's, NOT the client-sent completionData value (so a
  // bad grain-inspection payload can't debit the wrong material). Unknown/closed lots are flagged.
  const declaredLotIds = [...new Set(declared.map(d => d.lotId))]
  const lotDocs = declaredLotIds.length
    ? await GrainLot.find({ orgId, lotId: { $in: declaredLotIds } }).select('lotId rawMaterialId status receivedAt createdAt expiresAt').lean()
    : []
  const lotById = new Map(lotDocs.map(l => [l.lotId as string, l]))
  const validDeclared: DeclaredLot[] = []
  const badLots: string[] = []
  const expiredLots: string[] = []
  const now = new Date()
  for (const d of declared) {
    const lot = lotById.get(d.lotId)
    if (!lot || lot.status !== 'open') { badLots.push(d.lotId); continue }
    // Hard block: an expired lot is never consumed, even if declared and open. Skip + flag separately.
    if (isExpired((lot as any).expiresAt, now)) { expiredLots.push(d.lotId); continue }
    validDeclared.push({ lotId: d.lotId, rawMaterialId: String(lot.rawMaterialId) })
  }
  if (badLots.length > 0) {
    await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${badLots.join(', ')} are unknown, not in this org, or not open — they were skipped (no deduction).`)
  }
  if (expiredLots.length > 0) {
    await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${expiredLots.join(', ')} are EXPIRED — skipped (no deduction). Replace with in-date stock.`)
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

// Draw `required` kg of an ADDITIVE RawMaterial from its OPEN lots. Any operator-DECLARED lots (from the
// Blend & Mix form) are drawn first, in the order declared, for HACCP-accurate traceability; the rest is
// covered oldest-first (FEFO). Declared ids that don't belong to this material / aren't open are ignored
// (the caller flags them). Writes one consumption ledger row per lot touched, exhausts depleted lots, and
// returns the unmet shortfall (0 if fully drawn).
async function drawAdditiveFefo(orgId: string, rawMaterialId: string, required: number, jobId: string, userId: string, declaredLotIds: string[] = []): Promise<number> {
  // Expired lots are excluded from the draw pool (hard block) — a declared-but-expired lot won't be in
  // fefoIds either, so it's simply not drawn (surfaced downstream as a shortfall flag).
  const lots = await GrainLot.find({ orgId, rawMaterialId, status: 'open', ...notExpiredMatch(new Date()) }).sort({ receivedAt: 1, createdAt: 1 }).select('lotId').lean()
  const fefoIds = lots.map(l => String(l.lotId))
  const declaredValid = declaredLotIds.filter(id => fefoIds.includes(id))
  const ordered = [...declaredValid, ...fefoIds.filter(id => !declaredValid.includes(id))]
  let need = required
  for (const lotId of ordered) {
    if (need <= 0) break
    const avail = await lotRemaining(orgId, lotId)
    if (avail <= 0) continue
    const take = Math.min(avail, need)
    await RawMaterialLedger.create({
      orgId, rawMaterialId, lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId,
    })
    need -= take
    if (avail - take <= 0) {
      await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    }
  }
  return Math.max(0, need)
}

// Bought-in flour fallback (confirm-before-switch). When an in-house milled fill/pack draw can't be
// fully covered by the milled SubLot pool AND the operator explicitly confirmed the switch
// (PackTally.usedBoughtIn — enforced at the tally gate), draw the `shortfallKg` remainder from the
// variety's BOUGHT-IN (intermediate-goods) flour. Resolves the same-variety RawMaterial that is NOT
// raw grain (`category ≠ 'grain'` — the codebase's definition of intermediate goods); raw grain is
// milled, never packed, so it is never drawn here. Draws its open lots FEFO (RawMaterialLedger
// consumption, expiry-excluded, same machinery as additives) and records an audit flag for the
// provenance switch. Idempotent per (jobId, this bought-in material) — distinct from the grain
// consumption rows an in-house job already writes (different rawMaterialId) — so re-running completion
// effects never double-draws. Returns kg actually drawn from bought-in stock.
export async function drawBoughtInFlourFallback(
  orgId: string, variety: string, shortfallKg: number, jobId: string, userId: string,
): Promise<number> {
  if (!(shortfallKg > 0.0001) || !variety) return 0
  const mat = await RawMaterial.findOne({ orgId, varietyKey: variety, category: { $ne: 'grain' }, active: true })
    .select('_id').lean()
  if (!mat) return 0
  const materialId = String(mat._id)
  if (await RawMaterialLedger.exists({ orgId, jobId, rawMaterialId: materialId, reason: 'consumption' })) return 0
  const unmet = await drawAdditiveFefo(orgId, materialId, shortfallKg, jobId, userId)
  const drawn = shortfallKg - unmet
  if (drawn > 0.0001) {
    await emitFlag({
      orgId, type: 'bought_in_flour_used', source: 'packing', severity: 'info',
      audience: ['inventory_manager', 'ops_manager', 'plant_manager'],
      message: `Drew ${drawn.toFixed(1)} kg bought-in ${variety} flour (in-house milled flour was short) — provenance switch confirmed on the floor.`,
      payload: { jobId, variety, materialId, shortfallKg, drawnKg: drawn, unmetKg: unmet }, createdBy: userId,
    })
  }
  if (unmet > 0.0001) {
    await flagDiscrepancy(orgId, jobId, userId, `Bought-in ${variety} flour also short by ${unmet.toFixed(1)} kg — open lots insufficient.`)
  }
  return drawn
}

// Assembly-blend consumption — fires when a blender_blend_mix task completes. The blend OUTPUT (this
// job's sub-lots × kgPerDrum) drives how much of each component is drawn. ADDITIVE components are
// debited from raw stock, FEFO (RawMaterialLedger, idempotent per job below). INTERMEDIATE components
// are still derived in aggregate by computeStock — here we additionally record a lot-level FEFO trace
// (SubLotLedger, reason 'blend_intermediate') for which producing-variety SubLots were drawn; that draw
// has its own idempotency guard (drawIntermediateFefo), independent of the additive guard below.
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

  const subs = await SubLot.find({ orgId, jobId }).select('drumCount kg').lean()
  const outputKg = subs.reduce((s, sl) => s + subLotKg(sl.kg, sl.drumCount, kgPerDrum), 0)
  if (outputKg <= 0) return

  // Operator-declared additive lots (Blend & Mix form) → drawn before FEFO. Trust the GrainLot doc's
  // material, not the client-sent rawMaterialId. Group valid ones by material; a declared lot that is
  // unknown/closed or not an additive in this recipe is flagged and left to FEFO.
  const additiveMatIds = new Set(recipe.filter(c => c.kind === 'additive' || c.kind === 'repack').map(c => String(c.ref)))
  const declaredByMat = new Map<string, string[]>()
  const declared = await declaredLotsForJob(orgId, jobId)
  if (declared.length > 0) {
    const lotDocs = await GrainLot.find({ orgId, lotId: { $in: [...new Set(declared.map(d => d.lotId))] } }).select('lotId rawMaterialId status').lean()
    const byLot = new Map(lotDocs.map(l => [String(l.lotId), l]))
    const offRecipe: string[] = []
    for (const d of declared) {
      const lot = byLot.get(d.lotId)
      const mat = lot ? String(lot.rawMaterialId) : ''
      if (!lot || lot.status !== 'open' || !additiveMatIds.has(mat)) { offRecipe.push(d.lotId); continue }
      declaredByMat.set(mat, [...(declaredByMat.get(mat) ?? []), d.lotId])
    }
    if (offRecipe.length > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Declared blend lot(s) ${offRecipe.join(', ')} are unknown, not open, or not an additive in this recipe — ignored (drawn FEFO instead).`)
    }
  }

  for (const c of recipe) {
    if (c.fraction <= 0) continue
    const required = outputKg * c.fraction
    if (required <= 0) continue
    if (c.kind === 'additive' || c.kind === 'repack') {
      // Additives + repack items are both drawn FEFO from their own material lots at mix completion.
      const shortfall = await drawAdditiveFefo(orgId, c.ref, required, jobId, userId, declaredByMat.get(String(c.ref)) ?? [])
      if (shortfall > 0) {
        await flagDiscrepancy(orgId, jobId, userId, `Blend component ${c.ref}: short by ${shortfall.toFixed(2)} kg — open lots were insufficient.`)
      }
    } else if (c.kind === 'intermediate' || c.kind === 'grain') {
      // 'grain' (milled to order) and 'intermediate' are both drawn from the derived flour pool.
      // Lot-level traceability: record which producing-variety SubLots this blend's component drew.
      // (computeStock still derives the aggregate pool consumption; this is the trace layer.)
      // Isolated try/catch: this is a NON-critical trace draw — a fault here must never abort the loop
      // and skip a later component's real-stock additive draw (which is inventory-accounting-critical).
      try {
        await drawIntermediateFefo(orgId, c.ref, required, jobId, 'blend_intermediate', userId)
      } catch (err) { console.error('[blend intermediate trace draw] non-fatal:', err) }
    }
  }
}
