import SubLot from '../models/SubLot'
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import StockAdjustment from '../models/StockAdjustment'
import { subLotKg } from './subLotKg'
import { walkLotRemaining, type LotInput } from './lotRemaining'
import { computeStock } from './stock'
import { nonMilledVarietySet } from './milledVarieties'

export interface WriteOffLine { subLotId: string; kg: number; expiresAt: Date | null; expired: boolean }
export interface ReconcilePlan {
  variety: string; onHand: number; physicalKg: number; gap: number
  writeOffs: WriteOffLine[]; residual: number; resultingOnHand: number; shortfall: number
}

const round3 = (n: number) => Math.round(n * 1000) / 1000

// Build the per-lot write-down plan to bring book on-hand down to a physical count. Allocates the gap
// against per-lot REMAINING (post recorded-consumption) in FEFO order — oldest/expired first — so a
// write-down never drives an already-drawn lot negative. Dry-run: performs no writes.
export async function planVarietyReconcile(orgId: string, variety: string, physicalKg: number): Promise<ReconcilePlan> {
  // A repack/outsourced variety's stock lives in the raw-material ledger, not the milled-flour pool —
  // reconciling it here would book a phantom StockAdjustment the pack-gate never reads. Same deny-by-default
  // guard as POST /stock/adjustments; re-checked here since both legacy and generic reconcile routes call
  // straight into this function.
  const nonMilled = await nonMilledVarietySet(orgId)
  if (nonMilled.has(variety)) throw new Error('variety_not_milled')
  const stock = await computeStock(orgId)
  const onHand = stock[variety]?.onHand ?? 0
  const consumed = stock[variety]?.consumed ?? 0
  const gap = onHand - physicalKg

  const lots = await lotInputsFor(orgId, variety)
  const remaining = walkLotRemaining(lots, consumed, new Date())   // FEFO order, per-lot remaining

  const writeOffs: WriteOffLine[] = []
  let need = Math.max(0, gap)
  for (const r of remaining) {
    if (need <= 0.0001) break
    const take = Math.min(r.remaining, need)
    if (take <= 0.0001) continue
    writeOffs.push({ subLotId: String(r._id), kg: round3(take), expiresAt: r.expiresAt, expired: r.expired })
    need -= take
  }
  const applied = writeOffs.reduce((s, w) => s + w.kg, 0)
  return {
    variety, onHand: round3(onHand), physicalKg: round3(physicalKg), gap: round3(gap),
    writeOffs, residual: round3(Math.max(0, need)), resultingOnHand: round3(onHand - applied),
    shortfall: round3(gap < 0 ? -gap : 0),
  }
}

// Apply the plan: $inc writeOffKg per lot (atomic per lot), stamped with reason/by/at. When the
// physical count exceeds book on-hand (overage), book a positive found-stock StockAdjustment instead —
// computeStock sums StockAdjustment deltas into onHand, so this brings book up to match the count.
export async function commitVarietyReconcile(orgId: string, variety: string, physicalKg: number, userId: string): Promise<ReconcilePlan> {
  const plan = await planVarietyReconcile(orgId, variety, physicalKg)
  const reason = `physical reconciliation ${new Date().toISOString().slice(0, 10)}`
  if (plan.gap > 0) {
    for (const w of plan.writeOffs) {
      await SubLot.findOneAndUpdate(
        { _id: w.subLotId, orgId },
        { $inc: { writeOffKg: w.kg }, $set: { writeOffReason: reason, writeOffBy: userId, writeOffAt: new Date() } },
      )
    }
  } else if (plan.shortfall > 0) {
    // Overage: physical exceeds book → book a positive found-stock adjustment (computeStock sums StockAdjustment).
    await StockAdjustment.create({
      orgId, grainVariety: variety, deltaKg: plan.shortfall, reason: 'found_stock', source: 'reconcile', createdBy: userId,
    })
  }
  return plan
}

// The variety's non-reversed lots as LotInput, using the SAME effectiveKg formula as computeStock so the
// FEFO remaining we allocate against matches the stock page. Attribution mirrors computeStock: a lot's
// own `variety`, else its producing job's grainVariety.
async function lotInputsFor(orgId: string, variety: string): Promise<LotInput[]> {
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('kgPerDrum').lean() as { kgPerDrum?: number } | null
  const perDrum = Number(cfg?.kgPerDrum) || 0
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id').lean()
  const jobIds = jobs.map(j => j._id)
  const subs = await SubLot.find({ orgId, reversedAt: { $exists: false }, $or: [{ variety }, { jobId: { $in: jobIds } }] })
    .select('_id expiresAt createdAt qcPassed kg drumCount writeOffKg').lean()
  return subs.map(s => {
    const gross = subLotKg(s.kg as number, s.drumCount as number, perDrum)
    return {
      _id: s._id, expiresAt: (s.expiresAt as Date) ?? null, createdAt: s.createdAt as Date,
      qcPassed: s.qcPassed as boolean, effectiveKg: Math.max(0, gross - (Number(s.writeOffKg) || 0)),
    }
  })
}
