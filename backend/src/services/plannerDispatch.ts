import { windowOrders, windowOwed } from './plannerDemand'
import { channelLabel } from './plannerDemandTrend'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'
import PlannerProduct from '../models/PlannerProduct'
import PlannerFamily from '../models/PlannerFamily'

// Every order due in a window (7 days, or `days`), shipped or not, for the Dispatch tab (Tahsin 2026-11-06). The planner grid only
// carries orders still open, so a PO shipped in full before its date would vanish from "Ordered".
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  channelKey: string; channel: string; brand: string
  ordered: number; shipped: number
  // What is still to go: until it ships or a person closes the PO, whatever its dates say. 0 once closed, including a PO
  // closed inside a batch.
  owed: number
}
// familyId and name come from the product's own setup (Setup → Families), never from whether the planner grid happens
// to carry the product this week: a product whose only order has shipped in full still belongs to its family.
export interface DispatchOrderRow { ourSku: string; label: string | null; name: string | null; familyId: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[] }

export async function dispatchOrders(orgId: string, start: string, now: Date = new Date(), days = 7): Promise<DispatchOrderRow[]> {
  const { tz } = await plannerToday(orgId, now)
  const end = shiftDate(start, days - 1)
  const [{ rows }, owedOf] = await Promise.all([windowOrders(orgId, tz, start, end), windowOwed(orgId, tz, start, end)])
  const skus = rows.filter(r => r.inCatalog).map(r => r.ourSku)
  const [products, families] = await Promise.all([
    skus.length ? PlannerProduct.find({ orgId, ourSku: { $in: skus } }).select('ourSku displayName familyId').lean() : Promise.resolve([] as any[]),
    PlannerFamily.find({ orgId }).select('_id').lean(),
  ])
  const famIds = new Set((families as any[]).map(f => String(f._id)))
  const productOf = new Map((products as any[]).map(p => [p.ourSku as string, p]))
  return rows.map(r => {
    const p = productOf.get(r.ourSku)
    const fam = p?.familyId ? String(p.familyId) : null
    return {
    ourSku: r.ourSku, label: r.labels[0] ?? null, name: p?.displayName ?? null, familyId: fam && famIds.has(fam) ? fam : null,
    packSizeGrams: r.packSizeGrams, inCatalog: r.inCatalog,
    orders: r.sos.map(s => ({
      key: s.key, soCode: s.soCode, poNumbers: s.poNumbers, target: s.target!,
      channelKey: (s.clientGstin ?? '').slice(2, 12) || s.brand, channel: channelLabel(s.brand), brand: s.brand,
      ordered: s.orderedUnits, shipped: s.dispatchedUnits, owed: owedOf.get(`${r.ourSku}|${s.key}`) ?? 0,
    })),
  }
  })
}
