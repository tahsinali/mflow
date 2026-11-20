import type { PlannerResponse, PlannerRow } from './types'

// The Dispatch tab's numbers, worked out from the planner grid and every order due in the window. No React here.
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  channelKey: string; channel: string; brand: string
  ordered: number; shipped: number; owed: number
  // Local date of its latest dispatch (null/absent = nothing shipped yet), on the tag's hover.
  shippedOn?: string | null
  // An open order due outside the loaded days: in the totals, in no day column.
  outside?: boolean
  // Still an open PO. When the server says (the Dispatch tab), totals count open POs only — never what scrolling loaded.
  open?: boolean
}
// name and familyId are the product's own setup (Setup → Families), sent with its orders — not borrowed from the grid.
export interface DispatchOrderRow { ourSku: string; label: string | null; name?: string | null; familyId?: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[]
  // The product's whole dispatch plan from today on (today's less what already left today), whatever days are loaded.
  ahead?: { date: string; units: number }[]
  // The Work tab's totals: plan and done per step since the oldest open PO came in (with outside=1).
  workSince?: string | null; work?: Partial<Record<string, { planned: number; done: number }>> }

export type PlanState = 'none' | 'part' | 'full'
export type ShipState = 'noship' | 'partship' | 'allship'
export interface DueOrder extends DispatchOrder { short: number }
export interface DispatchDay { date: string; planned: number; shipped: number | null; dues: DueOrder[]; locked: boolean }
export interface DispatchRow {
  ourSku: string; name: string; packSizeGrams: number | null; familyId: string | null; canPlan: boolean
  ordered: number; planned: number; shipped: number; stillToPlan: number; stillToDeliver: number
  // Still owed on open orders due before today (any date, loaded or not).
  pastDue: number
  plan: PlanState; ship: ShipState; missed: boolean
  orders: DispatchOrder[]; days: DispatchDay[]
  // The plan from today on that totals use (the server's whole plan when sent, else the loaded days').
  ahead: { date: string; units: number }[]
}

// A tag's colour (Tahsin 2026-11-19), the PO aggregator's shipped scale, on the order's DUE day:
//   sent      blue    — shipped in full
//   part-*    orange  — part shipped (high ≥ 2/3, mid ≥ 1/3, low below; deeper = less shipped), not overdue
//   overdue   red     — due before today and still owes something
//   closed    grey    — PO closed with nothing shipped
//   open      purple  — not due yet, nothing shipped (a red outline when the plan up to its day does not cover it)
export type TagTone = 'sent' | 'part-high' | 'part-mid' | 'part-low' | 'overdue' | 'closed' | 'open'
export function tagTone(o: DispatchOrder, today: string): TagTone {
  if (o.ordered > 0 && o.shipped >= o.ordered) return 'sent'
  if (o.owed > 0 && o.target < today) return 'overdue'
  if (o.shipped > 0) { const f = o.shipped / o.ordered; return f >= 2 / 3 ? 'part-high' : f >= 1 / 3 ? 'part-mid' : 'part-low' }
  if (o.owed === 0) return 'closed'
  return 'open'
}

// A closed PO owes nothing, so it needs no plan.
const stillOwed = (o: DispatchOrder) => o.owed
// The totals' orders (Tahsin 2026-11-18): open POs only, so they never change with the scroll. An order the server did
// not mark (Work tab, older backend) counts.
export const inTotals = (o: DispatchOrder) => o.open !== false

export function dispatchRow(row: PlannerRow | undefined, orderRow: DispatchOrderRow | undefined, dates: string[], today: string): DispatchRow {
  const orders = [...(orderRow?.orders ?? [])].sort((a, b) => a.target.localeCompare(b.target))
  const cells = row?.steps.find(s => s.step === 'dispatch')?.cells ?? []
  const cellOn = (d: string) => cells.find(c => c.date === d)
  // What can still cover an order: planned from today on, less what already left today.
  const ahead = (d: string) => {
    if (d < today) return 0
    const c = cellOn(d)
    if (!c) return 0
    return d === today ? Math.max(0, c.plannedUnits - (c.shipped ? c.doneUnits ?? 0 : 0)) : c.plannedUnits
  }
  // Each date's shortfall: everything still owed up to then, less the plan up to then.
  // The plan ahead: the server's whole plan from today on (Dispatch tab), else what the loaded days hold.
  // The loaded days come from the grid, so a plan typed in shows at once (Tahsin 2026-11-19: Still to plan only moved on a
  // reload); the server's plan fills in the days not loaded. A product with no grid row keeps the server's whole list.
  const local = dates.map(d => ({ date: d, units: ahead(d) })).filter(x => x.units > 0)
  const loaded = new Set(dates)
  const aheadList = !orderRow?.ahead ? local
    : !row ? orderRow.ahead
    : [...orderRow.ahead.filter(x => !loaded.has(x.date)), ...local].sort((a, b) => a.date.localeCompare(b.date))
  const owedBy = (d: string) => orders.filter(o => o.target <= d).reduce((a, o) => a + stillOwed(o), 0)
  const planBy = (d: string) => aheadList.filter(x => x.date <= d).reduce((a, x) => a + x.units, 0)
  const shortOn = (d: string) => Math.max(0, owedBy(d) - planBy(d))
  const last = dates[dates.length - 1]
  const dueDays = dates.filter(d => d >= today && orders.some(o => o.target === d))
  // Orders due after the last loaded day still need covering: everything owed, less everything planned ahead.
  const owedAll = orders.reduce((a, o) => a + stillOwed(o), 0)
  const planAll = aheadList.reduce((a, x) => a + x.units, 0)
  const stillToPlan = Math.max(shortOn(last), ...dueDays.map(shortOn), owedAll - planAll, 0)

  const counted = orders.filter(inTotals)
  const ordered = counted.reduce((a, o) => a + o.ordered, 0)
  const shipped = counted.reduce((a, o) => a + o.shipped, 0)
  const owed = counted.reduce((a, o) => a + stillOwed(o), 0)
  // Planned: with the server's plan, everything planned from today on; else the loaded days' plan (Work tab).
  const planned = orderRow?.ahead ? planAll : dates.reduce((a, d) => a + (cellOn(d)?.plannedUnits ?? 0), 0)

  return {
    ourSku: row?.ourSku ?? orderRow!.ourSku,
    name: row?.displayName ?? orderRow?.name ?? orderRow?.label ?? orderRow?.ourSku ?? '',
    packSizeGrams: row?.packSizeGrams ?? orderRow?.packSizeGrams ?? null,
    // The family is the product's setting. A product with orders carries it on its order row; one with only planned
    // dispatches (no order in the window) has a grid row, which carries the same setting.
    familyId: orderRow ? orderRow.familyId ?? null : row?.familyId ?? null,
    canPlan: row?.inCatalog ?? orderRow?.inCatalog ?? false,
    ordered, planned, shipped, stillToPlan, stillToDeliver: owed,
    pastDue: counted.filter(o => o.target < today).reduce((a, o) => a + stillOwed(o), 0),
    // None yet = nothing planned and nothing gone. Something already shipped is part way, whatever is planned ahead.
    plan: stillToPlan === 0 ? 'full' : planned === 0 && shipped === 0 ? 'none' : 'part',
    ship: ordered > 0 && shipped >= ordered ? 'allship' : shipped > 0 ? 'partship' : 'noship',
    missed: dates.some(d => {
      const c = cellOn(d)
      return d < today && !!c && c.plannedUnits > (c.shipped ? c.doneUnits ?? 0 : 0)
    }),
    orders, ahead: aheadList,
    days: dates.map(d => {
      const c = cellOn(d)
      return {
        date: d, locked: d < today, planned: c?.plannedUnits ?? 0, shipped: c?.shipped ? c.doneUnits ?? 0 : null,
        // A date gone by is short by what that order still owes; a date ahead by what the plan leaves uncovered.
        dues: orders.filter(o => o.target === d).map(o => ({ ...o, short: d < today ? stillOwed(o) : Math.min(stillOwed(o), shortOn(d)) })),
      }
    }),
  }
}

/** Every product with an order in the window or a dispatch planned in it, family by family. */
export function dispatchRows(data: PlannerResponse, orderRows: DispatchOrderRow[]): DispatchRow[] {
  const bySku = new Map(orderRows.map(r => [r.ourSku, r]))
  const rowOf = new Map(data.products.map(r => [r.ourSku, r]))
  const skus = new Set(orderRows.map(r => r.ourSku))
  for (const r of data.products) {
    if (r.steps.find(s => s.step === 'dispatch')?.cells.some(c => c.plannedUnits > 0 || c.shipped)) skus.add(r.ourSku)
  }
  return [...skus].map(s => dispatchRow(rowOf.get(s), bySku.get(s), data.dates, data.today))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.packSizeGrams ?? 0) - (b.packSizeGrams ?? 0))
}

// A product's numbers for some of its orders (a channel or PO filter, Tahsin 2026-11-18). Ordered, Shipped, Still to
// deliver and Past due are the chosen orders' own. Plans are per product, so the plan ahead (today on, less what already
// left today) is shared out to the open orders earliest-due first: a day's plan covers an order due that day or later,
// and an order already past due takes any day's plan (it goes late, but it goes). Planned = the plan covering it;
// Still to plan = what it still owes that no plan covers.
export interface Totals { ordered: number; planned: number; shipped: number; stillToPlan: number; stillToDeliver: number; pastDue: number }
export function scopedTotals(r: DispatchRow, chosen: (o: DispatchOrder) => boolean, today: string): Totals {
  const pool = r.ahead.map(x => ({ date: x.date, left: x.units }))
  const covered = new Map<string, number>()
  for (const o of [...r.orders].filter(o => o.owed > 0).sort((a, b) => a.target.localeCompare(b.target) || a.key.localeCompare(b.key))) {
    let need = o.owed
    for (const p of pool) {
      if (!need) break
      if (o.target >= today && p.date > o.target) break
      const take = Math.min(need, p.left)
      p.left -= take; need -= take
    }
    covered.set(o.key, o.owed - need)
  }
  const mine = r.orders.filter(o => chosen(o) && inTotals(o))
  const add = (f: (o: DispatchOrder) => number) => mine.reduce((a, o) => a + f(o), 0)
  const shipped = add(o => o.shipped), cover = add(o => covered.get(o.key) ?? 0), owed = add(o => o.owed)
  return {
    ordered: add(o => o.ordered), shipped, planned: cover, stillToPlan: owed - cover, stillToDeliver: owed,
    pastDue: add(o => (o.target < today ? o.owed : 0)),
  }
}

// The summary row, for what the filters show: the whole products, or (a channel or PO filter) just the chosen orders.
export interface DispatchSummary extends Totals { pctShipped: number | null }
export function dispatchSummary(rows: DispatchRow[], chosen: (o: DispatchOrder) => boolean, byOrder: boolean, today: string): DispatchSummary {
  const ts: Totals[] = byOrder ? rows.map(r => scopedTotals(r, chosen, today)) : rows
  const add = (k: keyof Totals) => ts.reduce((a, t) => a + t[k], 0)
  const ordered = add('ordered'), shipped = add('shipped')
  return {
    ordered, shipped, planned: add('planned'), stillToPlan: add('stillToPlan'), stillToDeliver: add('stillToDeliver'), pastDue: add('pastDue'),
    pctShipped: ordered > 0 ? Math.round((shipped / ordered) * 100) : null,
  }
}

export const STATUS_OPTIONS: { group: string; items: { key: string; label: string; hit: (r: DispatchRow) => boolean }[] }[] = [
  { group: 'Planning', items: [
    { key: 'none', label: 'None yet', hit: r => r.plan === 'none' },
    { key: 'part', label: 'Part planned', hit: r => r.plan === 'part' },
    { key: 'full', label: 'Fully planned', hit: r => r.plan === 'full' },
  ] },
  { group: 'Shipping', items: [
    { key: 'noship', label: 'Not shipped', hit: r => r.ship === 'noship' },
    { key: 'partship', label: 'Part shipped', hit: r => r.ship === 'partship' },
    { key: 'allship', label: 'All shipped', hit: r => r.ship === 'allship' },
    { key: 'missed', label: 'Missed', hit: r => r.missed },
  ] },
]
export const statusItem = (key: string) => STATUS_OPTIONS.flatMap(g => g.items).find(i => i.key === key) ?? null

export type SortKey = 'ordered' | 'planned' | 'shipped' | 'stillToPlan' | 'stillToDeliver' | 'pastDue'
export type SortDir = 'desc' | 'asc'
/** Biggest first, then smallest first, then back to normal. */
export const nextSort = (cur: { key: SortKey; dir: SortDir } | null, key: SortKey): { key: SortKey; dir: SortDir } | null =>
  !cur || cur.key !== key ? { key, dir: 'desc' } : cur.dir === 'desc' ? { key, dir: 'asc' } : null
