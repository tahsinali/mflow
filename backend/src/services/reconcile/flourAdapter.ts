import { planVarietyReconcile, commitVarietyReconcile, type ReconcilePlan as FlourPlan } from '../reconcileStock'
import { computeStock } from '../stock'
import type { ReconcileAdapter, ReconcileItem, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

function mapPlan(p: FlourPlan): ReconcilePlan {
  const overage = p.gap < 0 ? p.shortfall : 0
  return {
    category: 'flour', itemId: p.variety, label: p.variety, unit: 'kg',
    bookOnHand: p.onHand, physicalQty: p.physicalKg, gap: p.gap,
    writeOffs: p.writeOffs.map(w => ({
      lotId: String(w.subLotId), label: `…${String(w.subLotId).slice(-6)}`, qty: w.kg, expired: w.expired,
    })),
    correction: overage, residual: p.residual,
    resultingOnHand: p.gap < 0 ? p.physicalKg : p.resultingOnHand,
  }
}

// Reconcilable flour varieties + book on-hand (used by the frontend flour section to build its picker if needed).
export async function flourItems(orgId: string): Promise<ReconcileItem[]> {
  const stock = await computeStock(orgId)
  return Object.entries(stock).map(([variety, s]) => ({
    itemId: variety, label: variety, unit: 'kg', bookOnHand: round3((s as { onHand: number }).onHand),
  }))
}

export const flourAdapter: ReconcileAdapter = {
  category: 'flour',
  async plan(orgId, itemId, physicalQty) { return mapPlan(await planVarietyReconcile(orgId, itemId, physicalQty)) },
  async commit(orgId, itemId, physicalQty, userId) { return mapPlan(await commitVarietyReconcile(orgId, itemId, physicalQty, userId)) },
}
