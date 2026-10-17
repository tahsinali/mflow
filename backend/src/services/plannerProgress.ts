import PlanCell from '../models/PlanCell'
import PlanTask from '../models/PlanTask'
import PlannerProduct from '../models/PlannerProduct'
import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { openDemand, windowOrders, mostCommon, tidyClientName, type SoDemand } from './plannerDemand'
import { plannerToday } from './plannerBoard'
import { shortNameMap } from './clientShortNames'
import { localDateKey } from './attendance'
import { shiftDate } from './attendanceCalendar'
import { ROLL_SUFFIX } from './plannerMath'

// Progress (Tahsin 2026-10-16: "how will I course correct if I don't know whether I am on track"): what was
// packed and dispatched over a few days, and whether each open order is on track. Packed = the filling counts
// entered on the week board; dispatched = challans. A past day with a plan but no count is reported as not
// counted — never guessed as done (hides a slip) or as zero (makes everything look late).

export interface FillCell { date: string; plannedUnits: number; doneUnits: number | null }
export type OrderStatus = 'ready' | 'unknown' | 'on_track' | 'short'
export interface OrderLine {
  key: string; due: string; remaining: number; dispatched: number
  packed: number; toPack: number; plannedAhead: number; status: OrderStatus; short: number; missing: string[]
}

/** Pure. One product's open orders (earliest due first) against its filling cells.
 *  - Packed so far = counted filling since the earliest order arrived, less what has already shipped on these
 *    orders (shipped units were packed first); it goes to the earliest-due orders first.
 *  - What is still to pack must be covered by filling planned from today (not yet counted) up to each due
 *    date, cumulatively.
 *  - Any past day with a plan and no count makes the orders still to pack unknowable. */
export function orderProgress(sos: Pick<SoDemand, 'key' | 'target' | 'remainingUnits' | 'dispatchedUnits' | 'receivedOn'>[], cells: FillCell[], today: string): OrderLine[] {
  const dated = sos.filter(s => !!s.target).sort((a, b) => a.target!.localeCompare(b.target!) || a.key.localeCompare(b.key))
  if (!dated.length) return []
  const since = dated.map(s => s.receivedOn).sort()[0]
  const counted = cells.filter(c => c.date >= since && c.date <= today && c.doneUnits != null).reduce((a, c) => a + c.doneUnits!, 0)
  const missing = [...new Set(cells.filter(c => c.date >= since && c.date < today && c.plannedUnits > 0 && c.doneUnits == null).map(c => c.date))].sort()
  let available = Math.max(0, counted - dated.reduce((a, s) => a + s.dispatchedUnits, 0))
  const ahead = cells.filter(c => c.date >= today && c.doneUnits == null)
  let cumToPack = 0
  return dated.map(s => {
    const packed = Math.min(s.remainingUnits, available)
    available -= packed
    const toPack = s.remainingUnits - packed
    cumToPack += toPack
    const plannedAhead = ahead.filter(c => c.date <= s.target!).reduce((a, c) => a + c.plannedUnits, 0)
    const short = Math.min(toPack, Math.max(0, cumToPack - plannedAhead))
    const status: OrderStatus = toPack === 0 ? 'ready' : missing.length ? 'unknown' : short > 0 ? 'short' : 'on_track'
    return { key: s.key, due: s.target!, remaining: s.remainingUnits, dispatched: s.dispatchedUnits, packed, toPack, plannedAhead, status, short, missing: toPack ? missing : [] }
  })
}

// dispatchPlanned: Dispatch cells planned over the range (past days and today), to set against challans = fill rate.
// plannedLater: filling planned on the window's days after today (nothing packed yet, so shown apart).
export interface ProgressProduct { ourSku: string; displayName: string; familyId: string | null; planned: number; packed: number; notCounted: number; plannedLater: number; dispatchPlanned: number; dispatched: { brand: string; units: number }[] }

// Orders due in the window, one per order run (a batch of POs with one due date — Moksh sends 5 a day), grouped
// on screen by channel. Shipped = all challans against the run's POs (not only this window's), so fill % is the
// order's real fill. state, worst first: late (open, past due) · closed_short (completed / expired, not all shipped)
// · short · unknown (a count missing) · on_track · ready (packed) · dispatched (all shipped).
export type RunState = 'late' | 'closed_short' | 'short' | 'unknown' | 'on_track' | 'ready' | 'dispatched'
export interface RunItem { ourSku: string; displayName: string; ordered: number; dispatched: number; toPack: number; short: number; status: OrderStatus | null }
export interface ProgressRun { key: string; channel: string; poNumbers: string[]; due: string; poStatus: string; state: RunState; ordered: number; dispatched: number; short: number; missing: string[]; items: RunItem[] }
export interface ProgressOrder extends OrderLine { ourSku: string; displayName: string; brand: string; poNumbers: string[] }
export interface ProgressResponse {
  from: string; to: string; today: string
  lines: { total: number; counted: number }
  products: ProgressProduct[]
  orders: ProgressOrder[]
  runs: ProgressRun[]
}

export async function buildProgress(orgId: string, from: string, to: string, now: Date = new Date()): Promise<ProgressResponse> {
  const { tz, today } = await plannerToday(orgId, now)
  const [demand, cells, tasks, challans, products, shortNames, inWindow] = await Promise.all([
    openDemand(orgId, tz, now),
    // No upper bound: an order's on-track check needs the filling planned up to its due date, however far ahead.
    PlanCell.find({ orgId, date: { $gte: shiftDate([from, today].sort()[0], -60) } }).lean() as Promise<any[]>,
    PlanTask.find({ orgId, date: { $gte: from, $lte: to } }).lean() as Promise<any[]>,
    // A day early on both sides so no time zone cuts a dispatch off; filtered to local dates below.
    Challan.find({ orgId, status: { $in: [...DISPATCHED_STATUSES] }, dispatchedAt: { $gte: new Date(`${shiftDate(from, -1)}T00:00:00Z`), $lte: new Date(`${shiftDate(to, 1)}T23:59:59Z`) } })
      .select('clientGstin dispatchedAt lines.clientSku lines.dispatchedUnits').lean() as Promise<any[]>,
    PlannerProduct.find({ orgId }).select('ourSku displayName familyId').lean() as Promise<any[]>,
    shortNameMap(orgId),
    windowOrders(orgId, tz, from, to),
  ])
  const prod = new Map(products.map(p => [p.ourSku as string, p]))
  const inRange = (d: string) => d >= from && d <= to

  // Lines counted: every planned product cell and every task with someone on it, on past days and today.
  const lineCells = cells.filter(c => inRange(c.date) && c.date <= today && (c.plannedUnits ?? 0) > 0)
  const lineTasks = tasks.filter(t => t.date <= today && (t.assignees ?? []).length)
  const lines = { total: lineCells.length + lineTasks.length, counted: lineCells.filter(c => c.doneUnits != null).length + lineTasks.filter(t => t.done).length }

  // Dispatched per catalog row and client. A client SKU packed from rolls lands on the '~roll' row.
  const shipped = challans.filter(c => c.dispatchedAt && inRange(localDateKey(new Date(c.dispatchedAt), tz)))
  const pairs = shipped.flatMap(c => (c.lines ?? []).map((l: any) => ({ gstin: String(c.clientGstin), sku: String(l.clientSku ?? ''), units: Number(l.dispatchedUnits) || 0 })))
  const maps = pairs.length ? await ClientSkuMapping.find({ orgId, clientSku: { $in: [...new Set(pairs.map(p => p.sku))] } }).select('clientGstin clientSku ourSku onRolls productLabel').lean() as any[] : []
  const mapOf = new Map(maps.map(m => [`${m.clientGstin}|${m.clientSku}`, m]))
  const dispatched = new Map<string, Map<string, number>>()
  const labelOf = new Map<string, string[]>()
  for (const p of pairs) {
    const m = mapOf.get(`${p.gstin}|${p.sku}`)
    const key = m?.ourSku ? `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}` : `unmapped:${p.gstin}:${p.sku}`
    const brand = shortNames.get(p.gstin) || tidyClientName(p.gstin)
    const row = dispatched.get(key) ?? new Map<string, number>()
    row.set(brand, (row.get(brand) ?? 0) + p.units)
    dispatched.set(key, row)
    if (m?.productLabel) labelOf.set(key, [...(labelOf.get(key) ?? []), m.productLabel])
  }

  // Packed vs planned (filling) per product over the range, past days and today; later days only as planned.
  const fill = cells.filter(c => c.step === 'filling_casing' && inRange(c.date) && c.date <= today && (c.plannedUnits ?? 0) > 0)
  const later = cells.filter(c => c.step === 'filling_casing' && inRange(c.date) && c.date > today && (c.plannedUnits ?? 0) > 0)
  const disp = cells.filter(c => c.step === 'dispatch' && inRange(c.date) && c.date <= today && (c.plannedUnits ?? 0) > 0)
  const skus = [...new Set([...fill.map(c => c.ourSku as string), ...later.map(c => c.ourSku as string), ...disp.map(c => c.ourSku as string), ...dispatched.keys()])]
  const out: ProgressProduct[] = skus.map(s => {
    const mine = fill.filter(c => c.ourSku === s)
    return {
      ourSku: s, displayName: prod.get(s)?.displayName ?? mostCommon(labelOf.get(s) ?? []) ?? s, familyId: prod.get(s)?.familyId ?? null,
      planned: mine.reduce((a, c) => a + c.plannedUnits, 0),
      packed: mine.reduce((a, c) => a + (c.doneUnits ?? 0), 0),
      // Today included: until a count comes in, today's plan is 'not counted yet', not a shortfall.
      notCounted: mine.filter(c => c.doneUnits == null && c.date <= today).reduce((a, c) => a + c.plannedUnits, 0),
      dispatchPlanned: disp.filter(c => c.ourSku === s).reduce((a, c) => a + c.plannedUnits, 0),
      plannedLater: later.filter(c => c.ourSku === s).reduce((a, c) => a + c.plannedUnits, 0),
      dispatched: [...(dispatched.get(s) ?? new Map())].map(([brand, units]) => ({ brand, units })).sort((a, b) => b.units - a.units),
    }
  }).sort((a, b) => a.displayName.localeCompare(b.displayName))

  // Open orders on track, per catalog row.
  const orders: ProgressOrder[] = []
  for (const r of demand.filter(x => x.inCatalog)) {
    const fc = cells.filter(c => c.ourSku === r.ourSku && c.step === 'filling_casing').map(c => ({ date: c.date, plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null }))
    const so = new Map(r.sos.map(s => [s.key, s]))
    for (const o of orderProgress(r.sos, fc, today)) {
      const s = so.get(o.key)!
      orders.push({ ...o, ourSku: r.ourSku, displayName: prod.get(r.ourSku)?.displayName ?? mostCommon(r.labels) ?? r.ourSku, brand: s.brand, poNumbers: s.poNumbers })
    }
  }
  const rank: Record<OrderStatus, number> = { short: 0, unknown: 1, on_track: 2, ready: 3 }
  orders.sort((a, b) => rank[a.status] - rank[b.status] || a.due.localeCompare(b.due) || a.displayName.localeCompare(b.displayName))

  // Order runs due in the window, with each open line's on-track status from above.
  const lineOf = new Map(orders.map(o => [`${o.key}|${o.ourSku}`, o]))
  const runs = new Map<string, ProgressRun>()
  for (const r of inWindow.rows) {
    const name = prod.get(r.ourSku)?.displayName ?? mostCommon(r.labels) ?? r.ourSku
    for (const s of r.sos) {
      const run = runs.get(s.key) ?? { key: s.key, channel: s.brand, poNumbers: [], due: s.target!, poStatus: inWindow.statusOf.get(s.key) ?? 'review', state: 'on_track' as RunState, ordered: 0, dispatched: 0, short: 0, missing: [], items: [] }
      runs.set(s.key, run)
      for (const po of s.poNumbers) if (!run.poNumbers.includes(po)) run.poNumbers.push(po)
      const line = lineOf.get(`${s.key}|${r.ourSku}`)
      run.items.push({ ourSku: r.ourSku, displayName: name, ordered: s.orderedUnits, dispatched: s.dispatchedUnits, toPack: line?.toPack ?? 0, short: line?.short ?? 0, status: line?.status ?? null })
      run.ordered += s.orderedUnits
      run.dispatched += s.dispatchedUnits
      if (line?.status === 'short') run.short += line.short   // a "can't tell" line's shortfall is not known yet
      for (const m of line?.missing ?? []) if (!run.missing.includes(m)) run.missing.push(m)
    }
  }
  for (const run of runs.values()) {
    run.items.sort((a, b) => a.displayName.localeCompare(b.displayName))
    const open = (OPEN as readonly string[]).includes(run.poStatus)
    const all = run.dispatched >= run.ordered
    const has = (st: OrderStatus) => run.items.some(i => i.status === st)
    run.state = all ? 'dispatched' : !open ? 'closed_short' : run.due < today ? 'late'
      : has('short') ? 'short' : has('unknown') ? 'unknown' : run.items.every(i => i.status === 'ready' || i.ordered <= i.dispatched) ? 'ready' : 'on_track'
  }
  const runList = [...runs.values()].sort((a, b) => a.channel.localeCompare(b.channel) || a.due.localeCompare(b.due) || a.poNumbers.join().localeCompare(b.poNumbers.join()))
  return { from, to, today, lines, products: out, orders, runs: runList }
}
const OPEN = ['review', 'created'] as const
