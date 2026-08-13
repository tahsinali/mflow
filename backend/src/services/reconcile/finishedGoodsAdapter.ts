import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function buildPlan(orgId: string, itemId: string): Promise<{ plan: (physicalQty: number) => ReconcilePlan; jobId: unknown }> {
  const lot = await FinishedGoodsLot.findOne({ _id: itemId, orgId }).select('productLabel clientSku batchCode jobId').lean() as
    { productLabel?: string; clientSku?: string; batchCode?: string; jobId?: unknown } | null
  const rows = await FinishedGoodsLedger.find({ orgId, lotId: itemId }).select('delta').lean()
  const book = rows.reduce((s, r) => s + Number(r.delta), 0)
  const label = lot ? `${lot.productLabel ?? lot.clientSku ?? 'FG'}${lot.batchCode ? ` · ${lot.batchCode}` : ''}` : 'FG lot'
  const plan = (physicalQty: number): ReconcilePlan => {
    const gap = round3(book - physicalQty)
    return { category: 'finished_goods', itemId, label, unit: 'units', bookOnHand: round3(book),
      physicalQty: round3(physicalQty), gap, writeOffs: [], correction: round3(-gap), residual: 0,
      resultingOnHand: round3(physicalQty) }
  }
  return { plan, jobId: lot?.jobId }
}

export const finishedGoodsAdapter: ReconcileAdapter = {
  category: 'finished_goods',
  async plan(orgId, itemId, physicalQty) { return (await buildPlan(orgId, itemId)).plan(physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const { plan: mk, jobId } = await buildPlan(orgId, itemId)
    const plan = mk(physicalQty)
    if (plan.correction !== 0) {
      const createData: any = { orgId, lotId: itemId, delta: plan.correction, reason: 'adjustment',
        adjustReason: `physical reconciliation ${new Date().toISOString().slice(0, 10)}`, createdBy: userId }
      if (jobId) createData.jobId = jobId
      await FinishedGoodsLedger.create(createData)
    }
    return plan
  },
}
