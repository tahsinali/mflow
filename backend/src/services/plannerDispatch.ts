import { openDemand, windowOrders } from './plannerDemand'
import { channelLabel } from './plannerDemandTrend'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

// Every order due in a 7-day window, shipped or not, for the Dispatch tab (Tahsin 2026-11-06). The planner grid only
// carries orders still open, so a PO shipped in full before its date would vanish from "Ordered".
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  channelKey: string; channel: string; brand: string
  ordered: number; shipped: number
  // What is still to go, by the same rules as the grid's open orders: 0 once the PO is closed or expired, or past its
  // date with its own expiry gone. A PO closed inside a batch counts too.
  owed: number
}
export interface DispatchOrderRow { ourSku: string; label: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[] }

export async function dispatchOrders(orgId: string, start: string, now: Date = new Date()): Promise<DispatchOrderRow[]> {
  const { tz } = await plannerToday(orgId, now)
  const [{ rows }, open] = await Promise.all([windowOrders(orgId, tz, start, shiftDate(start, 6)), openDemand(orgId, tz, now)])
  const owedOf = new Map(open.flatMap(r => r.sos.map(s => [`${r.ourSku}|${s.key}`, s.remainingUnits] as const)))
  return rows.map(r => ({
    ourSku: r.ourSku, label: r.labels[0] ?? null, packSizeGrams: r.packSizeGrams, inCatalog: r.inCatalog,
    orders: r.sos.map(s => ({
      key: s.key, soCode: s.soCode, poNumbers: s.poNumbers, target: s.target!,
      channelKey: (s.clientGstin ?? '').slice(2, 12) || s.brand, channel: channelLabel(s.brand), brand: s.brand,
      ordered: s.orderedUnits, shipped: s.dispatchedUnits, owed: owedOf.get(`${r.ourSku}|${s.key}`) ?? 0,
    })),
  }))
}
