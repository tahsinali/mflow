import PackingMaterial from '../../models/PackingMaterial'
import MaterialLedger from '../../models/MaterialLedger'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function buildPlan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan> {
  const mat = await PackingMaterial.findOne({ _id: itemId, orgId }).select('name unit').lean() as
    { name?: string; unit?: string } | null
  const rows = await MaterialLedger.find({ orgId, materialId: itemId }).select('delta').lean()
  const book = rows.reduce((s, r) => s + Number(r.delta), 0)
  const gap = round3(book - physicalQty)
  return { category: 'packing', itemId, label: mat?.name ?? 'material', unit: mat?.unit ?? 'pcs',
    bookOnHand: round3(book), physicalQty: round3(physicalQty), gap, writeOffs: [], correction: round3(-gap),
    residual: 0, resultingOnHand: round3(physicalQty) }
}

export const packingAdapter: ReconcileAdapter = {
  category: 'packing',
  async plan(orgId, itemId, physicalQty) { return buildPlan(orgId, itemId, physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const plan = await buildPlan(orgId, itemId, physicalQty)
    if (plan.correction !== 0) {
      await MaterialLedger.create({ orgId, materialId: itemId, delta: plan.correction, reason: 'adjustment',
        note: `physical reconciliation ${new Date().toISOString().slice(0, 10)}`, createdBy: userId })
    }
    return plan
  },
}
