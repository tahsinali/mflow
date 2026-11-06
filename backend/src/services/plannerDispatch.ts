import { windowOrders, windowOwed } from './plannerDemand'
import { channelLabel } from './plannerDemandTrend'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

// Every order due in a 7-day window, shipped or not, for the Dispatch tab (Tahsin 2026-11-06). The planner grid only
// carries orders still open, so a PO shipped in full before its date would vanish from "Ordered".
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  channelKey: string; channel: string; brand: string
  ordered: number; shipped: number
  // What is still to go: until it ships or a person closes the PO, whatever its dates say. 0 once closed, including a PO
  // closed inside a batch.
  owed: number
}
export interface DispatchOrderRow { ourSku: string; label: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[] }

export async function dispatchOrders(orgId: string, start: string, now: Date = new Date()): Promise<DispatchOrderRow[]> {
  const { tz } = await plannerToday(orgId, now)
  const end = shiftDate(start, 6)
  const [{ rows }, owedOf] = await Promise.all([windowOrders(orgId, tz, start, end), windowOwed(orgId, tz, start, end)])
  return rows.map(r => ({
    ourSku: r.ourSku, label: r.labels[0] ?? null, packSizeGrams: r.packSizeGrams, inCatalog: r.inCatalog,
    orders: r.sos.map(s => ({
      key: s.key, soCode: s.soCode, poNumbers: s.poNumbers, target: s.target!,
      channelKey: (s.clientGstin ?? '').slice(2, 12) || s.brand, channel: channelLabel(s.brand), brand: s.brand,
      ordered: s.orderedUnits, shipped: s.dispatchedUnits, owed: owedOf.get(`${r.ourSku}|${s.key}`) ?? 0,
    })),
  }))
}
