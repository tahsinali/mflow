import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { shortNameMap } from './clientShortNames'
import { tidyClientName } from './plannerDemand'
import { localDateKey } from './attendance'
import { shiftDate } from './attendanceCalendar'
import { ROLL_SUFFIX } from './plannerMath'

// What actually shipped, from recorded dispatches (challans), per planner row and local day. A client SKU packed
// from rolls lands on the '~roll' row; one with no SKU mapping on 'unmapped:<gstin>:<sku>'. Shared by Progress
// (dispatched per client) and the plan grid (a Dispatch cell's actual — Tahsin 2026-10-17: NOICE shipped and its
// PO closed, but the grid still waited for someone to type the dispatch count).
export interface ShippedLine { key: string; date: string; brand: string; units: number; label: string | null }

export async function shippedLines(orgId: string, tz: string, from: string, to: string): Promise<ShippedLine[]> {
  if (from > to) return []
  // A day early on both sides so no time zone cuts a dispatch off; filtered to local dates below.
  const challans = await Challan.find({ orgId, status: { $in: [...DISPATCHED_STATUSES] }, dispatchedAt: { $gte: new Date(`${shiftDate(from, -1)}T00:00:00Z`), $lte: new Date(`${shiftDate(to, 1)}T23:59:59Z`) } })
    .select('clientGstin dispatchedAt lines.clientSku lines.dispatchedUnits').lean() as any[]
  const pairs = challans.flatMap(c => {
    if (!c.dispatchedAt) return []
    const date = localDateKey(new Date(c.dispatchedAt), tz)
    if (date < from || date > to) return []
    return (c.lines ?? []).map((l: any) => ({ gstin: String(c.clientGstin), sku: String(l.clientSku ?? ''), units: Number(l.dispatchedUnits) || 0, date }))
  })
  if (!pairs.length) return []
  const [maps, shortNames] = await Promise.all([
    ClientSkuMapping.find({ orgId, clientSku: { $in: [...new Set(pairs.map(p => p.sku))] } }).select('clientGstin clientSku ourSku onRolls productLabel').lean() as Promise<any[]>,
    shortNameMap(orgId),
  ])
  const mapOf = new Map(maps.map(m => [`${m.clientGstin}|${m.clientSku}`, m]))
  return pairs.map(p => {
    const m = mapOf.get(`${p.gstin}|${p.sku}`)
    return {
      key: m?.ourSku ? `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}` : `unmapped:${p.gstin}:${p.sku}`,
      date: p.date, brand: shortNames.get(p.gstin) || tidyClientName(p.gstin), units: p.units, label: m?.productLabel ?? null,
    }
  })
}

/**
 * Credit what shipped to the planned Dispatch cells, whatever day it actually went (Tahsin 2026-10-17: a dispatch
 * planned for Wednesday that went on Thursday still happened — count it on Wednesday's plan, never leave it 0).
 * Shipments in date order fill the earliest planned cell with room first; what is left over after every plan is
 * full counts on the day it shipped. Returns units per day (only days that get some).
 */
export function allocateShipped(planned: { date: string; plannedUnits: number }[], ships: { date: string; units: number }[]): Map<string, number> {
  const cells = planned.filter(c => c.plannedUnits > 0).sort((a, b) => a.date.localeCompare(b.date)).map(c => ({ ...c, got: 0 }))
  const out = new Map<string, number>()
  const add = (d: string, n: number) => out.set(d, (out.get(d) ?? 0) + n)
  for (const s of [...ships].sort((a, b) => a.date.localeCompare(b.date))) {
    let units = s.units
    for (const c of cells) {
      if (units <= 0) break
      const take = Math.min(units, c.plannedUnits - c.got)
      if (take <= 0) continue
      c.got += take; units -= take; add(c.date, take)
    }
    if (units > 0) add(s.date, units)
  }
  return out
}
