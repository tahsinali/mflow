import PlanCell from '../models/PlanCell'
import PoCloseout from '../models/PoCloseout'
import GrnReceipt from '../models/GrnReceipt'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { ROLL_SUFFIX } from './plannerMath'
import PlanTask from '../models/PlanTask'
import PlannerProduct from '../models/PlannerProduct'
import { shippedLines } from './plannerShipped'
import { openDemand, windowOrders, mostCommon, type SoDemand } from './plannerDemand'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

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
// order's real fill. state, worst first: late (open, past due) · expired (lapsed, still to be closed or extended)
// · short · unknown (a count missing) · on_track · ready (packed) · dispatched (all shipped)
// · closed_short (closed by a person, not all shipped — grey, never at risk; closeNote says why, Tahsin 2026-11-04).
export type RunState = 'late' | 'expired' | 'closed_short' | 'short' | 'unknown' | 'on_track' | 'ready' | 'dispatched'
// familyId: the product's planner family (category), so a week's orders group by it even for products not on the plan.
// orderedValue / unpriced: ₹ at the PO line price (ex-GST) and units with no price — plant manager only (the route strips them).
export interface RunItem { ourSku: string; displayName: string; familyId: string | null; ordered: number; dispatched: number; toPack: number; short: number; status: OrderStatus | null; grned: number | null; orderedValue?: number; unpriced?: number }
// clientGstin + poNumbers: what the Close / Reopen action sends. closeNote: why it was closed (its POs' reasons, joined).
export interface ProgressRun { key: string; channel: string; clientGstin: string; poNumbers: string[]; due: string; poStatus: string; state: RunState; closeNote: string | null; ordered: number; dispatched: number; short: number; missing: string[]; items: RunItem[]; grned: number | null }
export interface ProgressOrder extends OrderLine { ourSku: string; displayName: string; brand: string; poNumbers: string[] }
export interface ProgressResponse {
  from: string; to: string; today: string
  lines: { total: number; counted: number }
  products: ProgressProduct[]
  orders: ProgressOrder[]
  runs: ProgressRun[]
}

// withValue: ₹ per order line (plant manager only — the route decides; without it no ₹ is ever counted).
export async function buildProgress(orgId: string, from: string, to: string, now: Date = new Date(), withValue = false): Promise<ProgressResponse> {
  const { tz, today } = await plannerToday(orgId, now)
  const [demand, cells, tasks, shipped, products, inWindow] = await Promise.all([
    openDemand(orgId, tz, now),
    // No upper bound: an order's on-track check needs the filling planned up to its due date, however far ahead.
    PlanCell.find({ orgId, date: { $gte: shiftDate([from, today].sort()[0], -60) } }).lean() as Promise<any[]>,
    PlanTask.find({ orgId, date: { $gte: from, $lte: to } }).lean() as Promise<any[]>,
    shippedLines(orgId, tz, from, to),
    PlannerProduct.find({ orgId }).select('ourSku displayName familyId').lean() as Promise<any[]>,
    windowOrders(orgId, tz, from, to, withValue),
  ])
  const prod = new Map(products.map(p => [p.ourSku as string, p]))
  const inRange = (d: string) => d >= from && d <= to

  // Lines counted: every planned product cell and every task with someone on it, on past days and today.
  const lineCells = cells.filter(c => inRange(c.date) && c.date <= today && (c.plannedUnits ?? 0) > 0)
  const lineTasks = tasks.filter(t => t.date <= today && (t.assignees ?? []).length)
  const lines = { total: lineCells.length + lineTasks.length, counted: lineCells.filter(c => c.doneUnits != null).length + lineTasks.filter(t => t.done).length }

  // Dispatched per catalog row and client. A client SKU packed from rolls lands on the '~roll' row.
  const dispatched = new Map<string, Map<string, number>>()
  const labelOf = new Map<string, string[]>()
  for (const p of shipped) {
    const row = dispatched.get(p.key) ?? new Map<string, number>()
    row.set(p.brand, (row.get(p.brand) ?? 0) + p.units)
    dispatched.set(p.key, row)
    if (p.label) labelOf.set(p.key, [...(labelOf.get(p.key) ?? []), p.label])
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
      const run = runs.get(s.key) ?? { key: s.key, channel: s.brand, clientGstin: s.clientGstin, closeNote: null as string | null, poNumbers: [], due: s.target!, poStatus: inWindow.statusOf.get(s.key) ?? 'review', state: 'on_track' as RunState, ordered: 0, dispatched: 0, short: 0, missing: [], items: [], grned: null as number | null }
      runs.set(s.key, run)
      for (const po of s.poNumbers) if (!run.poNumbers.includes(po)) run.poNumbers.push(po)
      const line = lineOf.get(`${s.key}|${r.ourSku}`)
      run.items.push({ ourSku: r.ourSku, displayName: name, familyId: prod.get(r.ourSku)?.familyId ?? null, ordered: s.orderedUnits, dispatched: s.dispatchedUnits, toPack: line?.toPack ?? 0, short: line?.short ?? 0, status: line?.status ?? null, grned: null, ...(withValue ? { orderedValue: Math.round(s.orderedValue ?? 0), unpriced: s.unpricedUnits ?? 0 } : {}) })
      run.ordered += s.orderedUnits
      run.dispatched += s.dispatchedUnits
      if (line?.status === 'short') run.short += line.short   // a "can't tell" line's shortfall is not known yet
      for (const m of line?.missing ?? []) if (!run.missing.includes(m)) run.missing.push(m)
    }
  }
  const closedRuns = [...runs.values()].filter(r => r.poStatus === 'completed')
  if (closedRuns.length) {
    const notes = await PoCloseout.find({ orgId, poNumber: { $in: closedRuns.flatMap(r => r.poNumbers) } }).select('poNumber clientGstin closeNote').lean() as any[]
    for (const r of closedRuns) {
      const mine = [...new Set(notes.filter(c => r.poNumbers.includes(c.poNumber) && c.clientGstin === r.clientGstin && c.closeNote).map(c => String(c.closeNote)))]
      r.closeNote = mine.length ? mine.join(' · ') : null
    }
  }
  await addGrned([...runs.values()], orgId)
  for (const run of runs.values()) {
    run.items.sort((a, b) => a.displayName.localeCompare(b.displayName))
    const open = (OPEN as readonly string[]).includes(run.poStatus)
    const all = run.dispatched >= run.ordered
    const has = (st: OrderStatus) => run.items.some(i => i.status === st)
    run.state = all ? 'dispatched' : run.poStatus === 'expired' ? 'expired' : !open ? 'closed_short' : run.due < today ? 'late'
      : has('short') ? 'short' : has('unknown') ? 'unknown' : run.items.every(i => i.status === 'ready' || i.ordered <= i.dispatched) ? 'ready' : 'on_track'
  }
  const runList = [...runs.values()].sort((a, b) => a.channel.localeCompare(b.channel) || a.due.localeCompare(b.due) || a.poNumbers.join().localeCompare(b.poNumbers.join()))
  return { from, to, today, lines, products: out, orders, runs: runList }
}
const OPEN = ['review', 'created'] as const

// Units the client's GRNs accepted, per run and per item (Shobhit 2026-12-08, Incoming demand's "GRNed" column):
// Σ receivedQty over every GRN filed against the run's PO numbers for that client — same convention as
// demandDashboard's "accepted". null = no GRN filed yet (not the same as a GRN that accepted 0). A GRN line whose
// client SKU has no catalog mapping counts in the run total but not under any item.
async function addGrned(runs: ProgressRun[], orgId: string) {
  const poNumbers = [...new Set(runs.flatMap(r => r.poNumbers))]
  if (!poNumbers.length) return
  const receipts = await GrnReceipt.find({ orgId, poNumber: { $in: poNumbers } }).select('poNumber clientGstin grns.parsedLines').lean() as any[]
  if (!receipts.length) return
  const skus = [...new Set(receipts.flatMap(r => (r.grns ?? []).flatMap((g: any) => (g.parsedLines ?? []).map((l: any) => String(l.clientSku)))))]
  const maps = await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientGstin clientSku ourSku onRolls').lean() as any[]
  // Same key as plannerDemand: a roll-packed mapping plans under '<ourSku>~roll'.
  const ourOf = new Map(maps.filter(m => m.ourSku).map(m => [`${m.clientGstin}|${m.clientSku}`, `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}`]))
  for (const run of runs) {
    const mine = receipts.filter(r => run.poNumbers.includes(r.poNumber) && r.clientGstin === run.clientGstin)
    if (!mine.some(r => (r.grns ?? []).length)) continue
    const bySku = new Map<string, number>()
    let total = 0
    for (const r of mine) for (const g of r.grns ?? []) for (const l of g.parsedLines ?? []) {
      const q = Number(l.receivedQty) || 0
      total += q
      const our = ourOf.get(`${r.clientGstin}|${l.clientSku}`)
      if (our) bySku.set(our, (bySku.get(our) ?? 0) + q)
    }
    run.grned = total
    for (const i of run.items) i.grned = bySku.get(i.ourSku) ?? 0
  }
}
