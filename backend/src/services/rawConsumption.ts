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
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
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
  const mode = (job.productionMode as string) ?? 'in_house'
  if (mode !== 'in_house') return
  const milledTotalKg = Number(job.milledTotalKg)
  if (!Number.isFinite(milledTotalKg) || milledTotalKg <= 0) return

  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('rawMaterialId grainRecipe').lean()
  const mapping = resolveMapping(cfg as { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null, 'in_house')
  const declared = await declaredLotsForJob(orgId, jobId)

  let debits: Debit[] = []
  if (mapping.kind === 'single') {
    if (declared.length !== 1) {
      await flagDiscrepancy(orgId, jobId, userId, `In-house milling consumed ${milledTotalKg} kg but ${declared.length} lot(s) were declared at grain inspection — expected exactly 1. No stock was deducted.`)
      return
    }
    debits = [{ lotId: declared[0].lotId, rawMaterialId: declared[0].rawMaterialId, qty: milledTotalKg }]
  } else if (mapping.kind === 'blend') {
    const r = splitBlend(milledTotalKg, mapping.components, declared)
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
