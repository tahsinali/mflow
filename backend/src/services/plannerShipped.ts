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
export interface ShippedLine { key: string; date: string; brand: string; units: number; label: string | null; gstin: string; packSizeGrams: number | null }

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
    ClientSkuMapping.find({ orgId, clientSku: { $in: [...new Set(pairs.map(p => p.sku))] } }).select('clientGstin clientSku ourSku onRolls productLabel packSizeGrams').lean() as Promise<any[]>,
    shortNameMap(orgId),
  ])
  const mapOf = new Map(maps.map(m => [`${m.clientGstin}|${m.clientSku}`, m]))
  return pairs.map(p => {
    const m = mapOf.get(`${p.gstin}|${p.sku}`)
    return {
      key: m?.ourSku ? `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}` : `unmapped:${p.gstin}:${p.sku}`,
      date: p.date, brand: shortNames.get(p.gstin) || tidyClientName(p.gstin), units: p.units, label: m?.productLabel ?? null,
      gstin: p.gstin, packSizeGrams: m?.packSizeGrams ?? null,
    }
  })
}

/**
 * Match what shipped to the planned Dispatch cells (Tahsin 2026-10-17: a dispatch planned for Thursday that went
 * on Friday still happened — and the plan should then show it on Friday, where it really went).
 * A shipment first meets a plan on its own day; what is left fills the earliest planned cell with room; what is
 * left after every plan is full has no plan (from: null). Each move says which plan day it came from, so the grid
 * can carry that plan to the day it shipped.
 */
export interface ShipMove { from: string | null; to: string; units: number }
export function allocateShipped(planned: { date: string; plannedUnits: number }[], ships: { date: string; units: number }[]): ShipMove[] {
  const cells = planned.filter(c => c.plannedUnits > 0).sort((a, b) => a.date.localeCompare(b.date)).map(c => ({ ...c, got: 0 }))
  const left = [...ships].sort((a, b) => a.date.localeCompare(b.date)).map(s => ({ ...s }))
  const moves: ShipMove[] = []
  const take = (c: typeof cells[number], s: typeof left[number]) => {
    const n = Math.min(s.units, c.plannedUnits - c.got)
    if (n <= 0) return
    c.got += n; s.units -= n
    const m = moves.find(x => x.from === c.date && x.to === s.date)
    if (m) m.units += n; else moves.push({ from: c.date, to: s.date, units: n })
  }
  for (const s of left) for (const c of cells) if (c.date === s.date) take(c, s)
  for (const s of left) for (const c of cells) { if (s.units <= 0) break; take(c, s) }
  for (const s of left) if (s.units > 0) moves.push({ from: null, to: s.date, units: s.units })
  return moves
}
