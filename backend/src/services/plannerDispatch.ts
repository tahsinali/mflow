import { windowOrders, windowOwed, openOwedOutside } from './plannerDemand'
import { channelLabel } from './plannerDemandTrend'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'
import PlannerProduct from '../models/PlannerProduct'
import PlannerFamily from '../models/PlannerFamily'
import PlanCell from '../models/PlanCell'
import { shippedLines } from './plannerShipped'

// The Channel filter's group (Tahsin 2026-11-19): channel group × city, as the PO aggregator's rows — Blinkit, Hyperpure
// and Zomato are one group; FirstClub Bangalore and Hyderabad are separate. Keep in step with frontend planner/channelGroup.ts.
const GROUP_OF: [RegExp, string][] = [[/^(blinkit|hyperpure|zomato)/i, 'Zomato · Blinkit, Hyperpure']]
const CITY_OF: Record<string, string> = { '29': 'Bangalore', '36': 'Hyderabad', '33': 'Chennai', '27': 'Mumbai', '07': 'Delhi' }
const CITY_WORDS = /\s+(bangalore|bengaluru|hyderabad|chennai|mumbai|delhi)$/i
export function channelGroupOf(brand: string, clientGstin?: string | null): string {
  const group = GROUP_OF.find(([re]) => re.test(brand))?.[1] ?? brand.replace(CITY_WORDS, '')
  const city = clientGstin ? CITY_OF[clientGstin.slice(0, 2)] ?? `State ${clientGstin.slice(0, 2)}` : ''
  return city ? `${group} — ${city}` : group
}

// Every order due in a window (7 days, or `days`), shipped or not, for the Dispatch tab (Tahsin 2026-11-06). The planner grid only
// carries orders still open, so a PO shipped in full before its date would vanish from "Ordered".
export interface DispatchOrder {
  key: string; soCode: string; poNumbers: string[]; target: string
  // Local date of its latest dispatch (null = nothing shipped yet), shown on the tag's hover.
  shippedOn: string | null
  channelKey: string; channel: string; brand: string
  // Shipped + still owed: a closed PO counts only what shipped against it.
  ordered: number; shipped: number
  // What is still to go: until it ships or a person closes the PO, whatever its dates say. 0 once closed, including a PO
  // closed inside a batch.
  owed: number
  // Due outside the requested days (sent only with `outside`): an open order still owed, counted in the totals but in no
  // day column.
  outside?: boolean
  // Still an open PO (its run open, the PO not closed). The Dispatch tab's totals count open POs only (Tahsin
  // 2026-11-18): they must not change as the days scroll. A closed or fully shipped one still shows on its day.
  open?: boolean
}
// familyId and name come from the product's own setup (Setup → Families), never from whether the planner grid happens
// to carry the product this week: a product whose only order has shipped in full still belongs to its family.
export interface DispatchOrderRow { ourSku: string; label: string | null; name: string | null; familyId: string | null; packSizeGrams: number | null; inCatalog: boolean; orders: DispatchOrder[]
  // With `outside`: the product's whole dispatch plan from today on, whatever days are loaded — today's less what already
  // left today — so Planned and Still to plan never depend on the scroll.
  ahead?: { date: string; units: number }[]
  // With `outside` (Tahsin 2026-11-20, the Work tab's totals, which must not change with the scroll): every plan and
  // done count per step since the oldest open PO for the product came in (`workSince`). Dispatch is left out.
  workSince?: string | null
  work?: Partial<Record<string, { planned: number; done: number }>>
}

// outside: also every open order due before or after the window that still owes something (the Dispatch tab's totals).
export async function dispatchOrders(orgId: string, start: string, now: Date = new Date(), days = 7, outside = false): Promise<DispatchOrderRow[]> {
  const { tz, today } = await plannerToday(orgId, now)
  const end = shiftDate(start, days - 1)
  const [{ rows: inWindow }, windowOwedOf, beyondAll] = await Promise.all([
    windowOrders(orgId, tz, start, end), windowOwed(orgId, tz, start, end), outside ? openOwedOutside(orgId, tz, start, end) : Promise.resolve({ rows: [], owedOf: new Map<string, number>() }),
  ])
  const beyond = beyondAll.rows
  // What each order still owes — and, by being there, that its PO is open: the window's and the outside ones' alike.
  const owedOf = new Map([...windowOwedOf, ...beyondAll.owedOf])
  // One row per product: the window's orders, then its open orders outside the window (flagged).
  const rowOf = new Map(inWindow.map(r => [r.ourSku, { ...r, sos: r.sos.map(s => ({ ...s, outside: false })) }]))
  for (const b of beyond) {
    const row = rowOf.get(b.ourSku) ?? { ...b, sos: [] }
    row.sos.push(...b.sos.map(s => ({ ...s, outside: true })))
    rowOf.set(b.ourSku, row)
  }
  const rows = [...rowOf.values()]
  const skus = rows.filter(r => r.inCatalog).map(r => r.ourSku)
  const [products, families] = await Promise.all([
    skus.length ? PlannerProduct.find({ orgId, ourSku: { $in: skus } }).select('ourSku displayName familyId').lean() : Promise.resolve([] as any[]),
    PlannerFamily.find({ orgId }).select('_id').lean(),
  ])
  const famIds = new Set((families as any[]).map(f => String(f._id)))
  // The plan from today on, per product (only for the Dispatch tab's totals).
  const aheadOf = new Map<string, { date: string; units: number }[]>()
  if (outside && skus.length) {
    const [cells, shippedToday] = await Promise.all([
      PlanCell.find({ orgId, step: 'dispatch', ourSku: { $in: skus }, date: { $gte: today } }).select('ourSku date plannedUnits').lean() as Promise<any[]>,
      shippedLines(orgId, tz, today, today),
    ])
    const wentToday = new Map<string, number>()
    for (const l of shippedToday) wentToday.set(l.key, (wentToday.get(l.key) ?? 0) + l.units)
    for (const c of cells) {
      const units = c.date === today ? Math.max(0, (c.plannedUnits ?? 0) - (wentToday.get(c.ourSku) ?? 0)) : c.plannedUnits ?? 0
      if (units > 0) aheadOf.set(c.ourSku, [...(aheadOf.get(c.ourSku) ?? []), { date: c.date, units }])
    }
    for (const list of aheadOf.values()) list.sort((a, b) => a.date.localeCompare(b.date))
  }
  // Work totals since the oldest open order came in, per product and step.
  const sinceOf = new Map<string, string>()
  if (outside) for (const r of rows) for (const s of r.sos) {
    if (!r.inCatalog || !owedOf.has(`${r.ourSku}|${s.key}`) || !s.receivedOn) continue
    const cur = sinceOf.get(r.ourSku)
    if (!cur || s.receivedOn < cur) sinceOf.set(r.ourSku, s.receivedOn)
  }
  const workOf = new Map<string, Record<string, { planned: number; done: number }>>()
  if (sinceOf.size) {
    const earliest = [...sinceOf.values()].sort()[0]
    const cells = await PlanCell.find({ orgId, ourSku: { $in: [...sinceOf.keys()] }, step: { $ne: 'dispatch' }, date: { $gte: earliest } })
      .select('ourSku step date plannedUnits doneUnits').lean() as any[]
    for (const c of cells) {
      if (c.date < sinceOf.get(c.ourSku)!) continue
      const w = workOf.get(c.ourSku) ?? {}
      const t = w[c.step] ?? { planned: 0, done: 0 }
      t.planned += c.plannedUnits ?? 0; t.done += c.doneUnits ?? 0
      w[c.step] = t; workOf.set(c.ourSku, w)
    }
  }
  const productOf = new Map((products as any[]).map(p => [p.ourSku as string, p]))
  return rows.map(r => {
    const p = productOf.get(r.ourSku)
    const fam = p?.familyId ? String(p.familyId) : null
    return {
    ourSku: r.ourSku, label: r.labels[0] ?? null, name: p?.displayName ?? null, familyId: fam && famIds.has(fam) ? fam : null,
    packSizeGrams: r.packSizeGrams, inCatalog: r.inCatalog,
    ...(outside ? { ahead: aheadOf.get(r.ourSku) ?? [], workSince: sinceOf.get(r.ourSku) ?? null, work: workOf.get(r.ourSku) ?? {} } : {}),
    // A closed PO counts only what shipped against it (Tahsin 2026-11-18, replacing "demand is demand" of 11-06 for this
    // tab): Ordered = shipped + still owed. An open order is unchanged (ordered = shipped + owed); a closed one is just
    // what went; a batch with some POs closed loses only their unshipped part. One that comes to nothing is left out.
    orders: r.sos.map(s => {
      const owedKey = `${r.ourSku}|${s.key}`
      const owed = owedOf.get(owedKey) ?? 0
      const open = owedOf.has(owedKey)
      return {
        key: s.key, soCode: s.soCode, poNumbers: s.poNumbers, target: s.target!, shippedOn: s.shippedOn ?? null,
        channelKey: channelGroupOf(s.brand, s.clientGstin), channel: channelLabel(s.brand), brand: s.brand,
        ordered: s.dispatchedUnits + owed, shipped: s.dispatchedUnits, owed,
        ...(s.outside ? { outside: true } : {}), open,
      }
    }).filter(o => o.ordered > 0),
  }
  }).filter(r => r.orders.length > 0)
}
