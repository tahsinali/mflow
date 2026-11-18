import type { PlannerResponse, PlannerRow } from './types'

// The Dispatch tab's numbers, worked out from the planner grid and every order due in the window. No React here.
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  channelKey: string; channel: string; brand: string
  ordered: number; shipped: number; owed: number
  // An open order due outside the loaded days: in the totals, in no day column.
  outside?: boolean
}
// name and familyId are the product's own setup (Setup → Families), sent with its orders — not borrowed from the grid.
export interface DispatchOrderRow { ourSku: string; label: string | null; name?: string | null; familyId?: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[] }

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
}

// A closed PO owes nothing, so it needs no plan. It still counts as ordered (demand is demand).
const stillOwed = (o: DispatchOrder) => o.owed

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
  const owedBy = (d: string) => orders.filter(o => o.target <= d).reduce((a, o) => a + stillOwed(o), 0)
  const planBy = (d: string) => dates.filter(x => x <= d).reduce((a, x) => a + ahead(x), 0)
  const shortOn = (d: string) => Math.max(0, owedBy(d) - planBy(d))
  const last = dates[dates.length - 1]
  const dueDays = dates.filter(d => d >= today && orders.some(o => o.target === d))
  // Orders due after the last loaded day still need covering: everything owed, less everything planned ahead.
  const owedAll = orders.reduce((a, o) => a + stillOwed(o), 0)
  const planAll = dates.reduce((a, x) => a + ahead(x), 0)
  const stillToPlan = Math.max(shortOn(last), ...dueDays.map(shortOn), owedAll - planAll, 0)

  const ordered = orders.reduce((a, o) => a + o.ordered, 0)
  const shipped = orders.reduce((a, o) => a + o.shipped, 0)
  const owed = orders.reduce((a, o) => a + stillOwed(o), 0)
  const planned = dates.reduce((a, d) => a + (cellOn(d)?.plannedUnits ?? 0), 0)

  return {
    ourSku: row?.ourSku ?? orderRow!.ourSku,
    name: row?.displayName ?? orderRow?.name ?? orderRow?.label ?? orderRow?.ourSku ?? '',
    packSizeGrams: row?.packSizeGrams ?? orderRow?.packSizeGrams ?? null,
    // The family is the product's setting. A product with orders carries it on its order row; one with only planned
    // dispatches (no order in the window) has a grid row, which carries the same setting.
    familyId: orderRow ? orderRow.familyId ?? null : row?.familyId ?? null,
    canPlan: row?.inCatalog ?? orderRow?.inCatalog ?? false,
    ordered, planned, shipped, stillToPlan, stillToDeliver: owed,
    pastDue: orders.filter(o => o.target < today).reduce((a, o) => a + stillOwed(o), 0),
    // None yet = nothing planned and nothing gone. Something already shipped is part way, whatever is planned ahead.
    plan: stillToPlan === 0 ? 'full' : planned === 0 && shipped === 0 ? 'none' : 'part',
    ship: ordered > 0 && shipped >= ordered ? 'allship' : shipped > 0 ? 'partship' : 'noship',
    missed: dates.some(d => {
      const c = cellOn(d)
      return d < today && !!c && c.plannedUnits > (c.shipped ? c.doneUnits ?? 0 : 0)
    }),
    orders,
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

// The summary row, for what the filters show. Orders are per channel and PO, so those totals follow a channel or PO filter.
// Plans are per product and can't be split that way, so Planned and Still to plan are null then, not a guess.
export interface DispatchSummary { ordered: number; shipped: number; stillToDeliver: number; pastDue: number; planned: number | null; stillToPlan: number | null; pctShipped: number | null }
export function dispatchSummary(rows: DispatchRow[], chosen: (o: DispatchOrder) => boolean, byOrder: boolean, today: string): DispatchSummary {
  const orders = rows.flatMap(r => r.orders).filter(chosen)
  const ordered = orders.reduce((a, o) => a + o.ordered, 0), shipped = orders.reduce((a, o) => a + o.shipped, 0)
  return {
    ordered, shipped, stillToDeliver: orders.reduce((a, o) => a + o.owed, 0),
    pastDue: orders.filter(o => o.target < today).reduce((a, o) => a + o.owed, 0),
    planned: byOrder ? null : rows.reduce((a, r) => a + r.planned, 0),
    stillToPlan: byOrder ? null : rows.reduce((a, r) => a + r.stillToPlan, 0),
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
