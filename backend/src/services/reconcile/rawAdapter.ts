import RawMaterial from '../../models/RawMaterial'
import GrainLot from '../../models/GrainLot'
import RawMaterialLedger from '../../models/RawMaterialLedger'
import { byFefoKey } from '../fefo'
import { isExpired } from '../expiry'
import { varietyCode, assignLotId } from '../shortId'
import { computeRemainingByLot } from '../rawStock'
import { allocateShrink, type FefoLot } from './allocate'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function bookOnHand(orgId: string, rawMaterialId: string): Promise<number> {
  const rows = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

// The material's lots with positive remaining, sorted FEFO (soonest-expiry / oldest first).
async function lotsFefo(orgId: string, rawMaterialId: string): Promise<FefoLot[]> {
  const lots = await GrainLot.find({ orgId, rawMaterialId }).select('lotId expiresAt createdAt').lean()
  const ledger = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('lotId delta').lean()
  const remaining = computeRemainingByLot(ledger.map(r => ({ lotId: String(r.lotId), delta: Number(r.delta) })))
  const now = new Date()
  return lots
    .map(l => ({ _id: String(l.lotId), lotId: String(l.lotId), expiresAt: (l.expiresAt as Date) ?? null,
      createdAt: l.createdAt as Date, remaining: remaining[String(l.lotId)] ?? 0 }))
    .filter(l => l.remaining > 0.0001)
    .sort(byFefoKey)
    .map(l => ({ lotId: l.lotId, label: l.lotId, remaining: l.remaining, expiresAt: l.expiresAt, expired: isExpired(l.expiresAt, now) }))
}

// Find or mint the material's seed adjustment lot (qtyReceived:0), mirroring POST /raw-materials/:id/adjust.
export async function ensureSeedLot(orgId: string, rawMaterialId: string, userId: string): Promise<string> {
  const existing = await GrainLot.findOne({ orgId, rawMaterialId, qtyReceived: 0 })
  if (existing) return existing.get('lotId') as string
  const mat = await RawMaterial.findOne({ _id: rawMaterialId, orgId }).select('varietyKey').lean() as { varietyKey?: string } | null
  const seedId = `GRN-${varietyCode(mat?.varietyKey)}-000`
  const clash = await GrainLot.findOne({ orgId, lotId: seedId }).lean()
  const newLotId = clash ? await assignLotId(orgId, mat?.varietyKey) : seedId
  const lot = await GrainLot.create({ orgId, rawMaterialId, lotId: newLotId, qtyReceived: 0, status: 'open',
    receivedBy: userId, receivedAt: new Date() })
  return lot.get('lotId') as string
}

async function buildPlan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan> {
  const mat = await RawMaterial.findOne({ _id: itemId, orgId }).select('name unit').lean() as { name?: string; unit?: string } | null
  const label = mat?.name ?? 'material'; const unit = mat?.unit ?? 'kg'
  const book = await bookOnHand(orgId, itemId)
  const gap = round3(book - physicalQty)
  if (gap > 0) {
    const { writeOffs, residual } = allocateShrink(gap, await lotsFefo(orgId, itemId))
    return { category: 'raw', itemId, label, unit, bookOnHand: round3(book), physicalQty: round3(physicalQty),
      gap, writeOffs, correction: residual > 0 ? -residual : 0, residual, resultingOnHand: round3(physicalQty) }
  }
  const overage = gap < 0 ? -gap : 0
  return { category: 'raw', itemId, label, unit, bookOnHand: round3(book), physicalQty: round3(physicalQty),
    gap, writeOffs: [], correction: round3(overage), residual: 0, resultingOnHand: round3(physicalQty) }
}

export const rawAdapter: ReconcileAdapter = {
  category: 'raw',
  async plan(orgId, itemId, physicalQty) { return buildPlan(orgId, itemId, physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const plan = await buildPlan(orgId, itemId, physicalQty)
    const note = `physical reconciliation ${new Date().toISOString().slice(0, 10)}`
    for (const w of plan.writeOffs) {
      await RawMaterialLedger.create({ orgId, rawMaterialId: itemId, lotId: w.lotId, delta: -w.qty,
        reason: 'adjustment', note, createdBy: userId })
    }
    if (plan.correction !== 0) {
      const lotId = await ensureSeedLot(orgId, itemId, userId)
      await RawMaterialLedger.create({ orgId, rawMaterialId: itemId, lotId, delta: plan.correction,
        reason: 'adjustment', note, createdBy: userId })
    }
    return plan
  },
}
