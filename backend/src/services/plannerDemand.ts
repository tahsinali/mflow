import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import ClientSkuMapping from '../models/ClientSkuMapping'
import PlannerProduct from '../models/PlannerProduct'
import { ROLL_SUFFIX, baseSku, isRollKey } from './plannerMath'
import { dispatchedByPo, poKey } from './dispatchOps'
import { memberPosFromDraft } from './poCloseout'
import { orderedLinesForPo } from './poDispatchDetail'
import { localDateKey } from './attendance'
import { soCode } from './productionProgress'
import { shortNameMap } from './clientShortNames'
import { loadSkips, skipKey } from './poLineSkip'

// What the Task Planner has to plan for: every open Sales Order line, grouped by our catalog code.
// Open = review|created (same as the Demand Dashboard). NOT only 'created' — "Create" just builds
// production jobs, which the planner ignores, and most orders stay in review. 'buffering' is a 60-min
// inbound hold, excluded until it settles.
// Only orders with a dispatch date count (Tahsin, 2026-10-15: "we only need to show items with clear due
// dates"). An undated order is one still waiting in review — e.g. an emailed PO whose expiry date could not
// be read — and is left out of demand, coverage and copy-last-week until someone sets its date.
// Likewise only orders due TODAY OR LATER count (Tahsin, 2026-10-15). An order past its date is not
// planned: in prod on 2026-10-15, 120 of 144 open orders were over a week late (92k of 138k units —
// mostly never closed out after shipping) and swamped the grid. They stay in Sales Orders, where they
// are closed or extended; an extended date brings an order back into the plan.
export const OPEN_SO_STATUSES = ['review', 'created'] as const

export interface SoDemand {
  key: string            // PoDraft _id — one chip per Sales Order (run), however many member POs it has
  brand: string
  clientGstin: string   // the run's client GSTIN (its PAN, chars 3–12, is the company across cities)
  soCode: string
  poNumbers: string[]    // the client PO numbers behind this line (a run can hold several)
  target: string | null  // local YYYY-MM-DD of dispatchTargetDate; null = undated
  receivedOn: string     // local date the SO was created — start of the past-work credit window
  expiresOn: string | null  // the PO's own expiry (local date): an open PO past its target stays planned until then
  movedFrom?: string | null // its target was moved by hand in the PO aggregator; the date the rules had set
  closed?: boolean          // the run is completed (every PO closed): grey on its day when not all shipped
  expired?: boolean         // the run's status is expired (the PO lapsed): its closed flag is dark red
  orderedUnits: number
  dispatchedUnits: number
  remainingUnits: number
  // ₹ at the PO line's price (ex-GST), for Incoming demand's Rupees view (plant manager only). Present ONLY when the caller
  // asked for it (withValue: the demand trend, and Progress for a plant manager) — every other screen's orders never
  // carry ₹, so no response can leak it by passing an order through. unpricedUnits: ordered units with no line price.
  orderedValue?: number
  dispatchedValue?: number
  unpricedUnits?: number
  // Local date of this order's latest dispatch of the product (null = nothing shipped): the Dispatch tab's tag hover
  // (Tahsin 2026-11-19).
  shippedOn?: string | null
}
export interface ProductDemand {
  ourSku: string         // catalog code ('<code>~roll' when the client's SKU is packed from rolls), or 'unmapped:<gstin>:<clientSku>'
  inCatalog: boolean
  labels: string[]
  packSizeGrams: number | null
  sos: SoDemand[]
}

// Only what demandOf reads (memberPosFromDraft + orderedLinesForPo). A whole draft is ~12 KB and the M0 cluster
// sends ~100 KB/s, so the full documents made every planner load ~1 s slower (Tahsin 2026-10-18: slow moves).
const DEMAND_FIELDS = 'targetMoved poNumber clientGstin clientName dispatchTargetDate poExpiryDate createdAt status sourcePos.poNumber sourcePos.clientGstin ' +
  'sourcePos.lines.clientSku sourcePos.lines.qty sourcePos.lines.unitPrice sourcePos.lines.gstRate sourcePos.lines.hsn sourcePos.lines.description ' +
  'lines.clientSku lines.qty lines.unitPrice lines.gstRate lines.hsn lines.description lines.productLabel lines.packSizeGrams'

const dayKeyBefore = (key: string) => dayBefore(key).toISOString().slice(0, 10)
const dayBefore = (key: string) => new Date(Date.parse(`${key}T00:00:00Z`) - 24 * 60 * 60 * 1000)

export async function openDemand(orgId: string, tz: string, now: Date = new Date()): Promise<ProductDemand[]> {
  const today = localDateKey(now, tz)
  // An order stays to be planned until its target date — and past it, while the PO itself has not expired (its own
  // expiry date, from the PO): our target is an internal rule, the client may still take it (Tahsin 2026-10-18).
  // Closed POs never count. Leaving older ones out of the query skips loading them and their challans. The bound is a
  // day early so no time zone can cut today off.
  const drafts = await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES] }, dispatchTargetDate: { $ne: null },
    $or: [{ dispatchTargetDate: { $gte: dayBefore(today) } }, { poExpiryDate: { $gte: dayBefore(today) } }] }).select(DEMAND_FIELDS)
  return (await demandOf(orgId, tz, drafts, true))
    .map(r => ({ ...r, sos: r.sos.filter(s => s.remainingUnits > 0 && !!s.target && (s.target >= today || (!!s.expiresOn && s.expiresOn >= today))) }))
    .filter(r => r.sos.length > 0)
}

// Orders whose date fell in [from, today): no longer planned, but the grid still shows them as grey
// "closed" flags on their day, so a past day of the week does not lose its orders (Tahsin, 2026-10-17).
// Open, completed or expired alike — shipped or not, the date has passed. Discarded runs never were orders.
// `to` is the window's last day: the query never reaches past the 7 days on screen, however far back `from` is.
// Today too, once an order due today is completed or expired: it is no longer open (no red flag), but its day
// still shows it (Tahsin 2026-10-17: a Moksh batch due today, completed at 14:20, vanished from today).
export async function closedDemand(orgId: string, tz: string, from: string, to: string, today: string): Promise<ProductDemand[]> {
  const end = to < today ? to : dayKeyBefore(today)
  if (from > to) return []
  const drafts = await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES, 'completed', 'expired'] },
    dispatchTargetDate: { $gte: dayBefore(from), $lt: new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 24 * 60 * 60 * 1000) } }).select(DEMAND_FIELDS)
  // Due today or later: only the ones already closed (an open one is a red flag, not a grey one). A PO closed ahead of
  // its date (client cancelled, will not fulfill) shows on its day, grey (Tahsin 2026-11-04).
  const closedRun = new Set(drafts.filter(d => !(OPEN_SO_STATUSES as readonly string[]).includes(String(d.get('status')))).map(d => String(d._id)))
  return (await demandOf(orgId, tz, drafts))
    .map(r => ({ ...r, sos: r.sos.filter(s => !!s.target && s.target >= from && s.target <= to && (s.target <= end || closedRun.has(s.key))) }))
    .filter(r => r.sos.length > 0)
}

// Every order due in [from, to] — open, completed or expired (discarded runs never were orders) — for Progress:
// what was ordered and what has shipped, per order run (batch). statusOf: each run's PoDraft status.
// withValue: also count ₹ per order (see SoDemand.orderedValue) — only for callers that gate it to a plant manager.
export async function windowOrders(orgId: string, tz: string, from: string, to: string, withValue = false): Promise<{ rows: ProductDemand[]; statusOf: Map<string, string> }> {
  const drafts = await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES, 'completed', 'expired'] },
    dispatchTargetDate: { $gte: dayBefore(from), $lt: new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 24 * 60 * 60 * 1000) } }).select(DEMAND_FIELDS)
  const statusOf = new Map(drafts.map(d => [String(d._id), String(d.get('status'))]))
  const rows = (await demandOf(orgId, tz, drafts, false, withValue))
    .map(r => ({ ...r, sos: r.sos.filter(s => !!s.target && s.target >= from && s.target <= to) }))
    .filter(r => r.sos.length > 0)
  return { rows, statusOf }
}

// Open orders (open runs) due OUTSIDE [from, to], any date (Tahsin 2026-11-18): the Dispatch tab's totals are
// everything on open POs — past, present and future — not only the days loaded, so they are the same wherever the days
// are scrolled. Built exactly as the window's orders are: rows from every PO in the run (a closed PO in an open batch
// still has what it shipped), owedOf from its open POs only (a PO a person closed owes nothing).
export async function openOwedOutside(orgId: string, tz: string, from: string, to: string): Promise<{ rows: ProductDemand[]; owedOf: Map<string, number> }> {
  const drafts = await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES] }, dispatchTargetDate: { $ne: null } }).select(DEMAND_FIELDS)
  const outside = (r: ProductDemand) => ({ ...r, sos: r.sos.filter(s => !!s.target && (s.target < from || s.target > to)) })
  const [all, open] = await Promise.all([demandOf(orgId, tz, drafts), demandOf(orgId, tz, drafts, true)])
  return {
    rows: all.map(outside).filter(r => r.sos.length > 0),
    owedOf: new Map(open.map(outside).flatMap(r => r.sos.map(s => [`${r.ourSku}|${s.key}`, Math.max(0, s.remainingUnits)] as const))),
  }
}

// What each order due in [from, to] still owes, keyed `${ourSku}|${run}`, for the Dispatch tab. Dates never stop an order
// counting here (Tahsin 2026-11-06): past its expiry it still owes until it ships or a person closes the PO.
export async function windowOwed(orgId: string, tz: string, from: string, to: string): Promise<Map<string, number>> {
  const drafts = await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES] },
    dispatchTargetDate: { $gte: dayBefore(from), $lt: new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 24 * 60 * 60 * 1000) } }).select(DEMAND_FIELDS)
  const rows = await demandOf(orgId, tz, drafts, true)
  return new Map(rows.flatMap(r => r.sos.map(s => [`${r.ourSku}|${s.key}`, Math.max(0, s.remainingUnits)] as const)))
}

// skipClosed: leave out member POs that have been closed (open demand). History (windowOrders) keeps them: an order
// that came is demand, whatever happened to it after.
async function demandOf(orgId: string, tz: string, all: any[], skipClosed = false, withValue = false): Promise<ProductDemand[]> {
  // A cancelled or duplicate PO was never an order (services/voidPos).
  const drafts = await withoutVoid(orgId, all)
  if (!drafts.length) return []
  let members = drafts.flatMap(d => memberPosFromDraft(d).map(m => ({ draft: d, poNumber: m.poNumber, clientGstin: m.clientGstin })))
  if (skipClosed && members.length) {
    const closed = new Set((await PoCloseout.find({ orgId, poNumber: { $in: [...new Set(members.map(m => m.poNumber))] } }).select('poNumber clientGstin').lean() as any[])
      .map(c => poKey(c.poNumber, c.clientGstin)))
    members = members.filter(m => !closed.has(poKey(m.poNumber, m.clientGstin)))
  }
  const skus = new Set<string>()
  const withLines = members.map(m => {
    const ordered = orderedLinesForPo(m.draft, m.poNumber)
    for (const s of ordered.keys()) skus.add(s)
    return { ...m, ordered }
  })
  const lastAt = new Map<string, Map<string, Date>>()
  // Open demand leaves out lines marked Will not ship (Tahsin 2026-11-20): they owe nothing, like a closed PO's.
  const [dispatched, mappings, shortNames, skips] = await Promise.all([
    dispatchedByPo(orgId, members.map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin })), lastAt),
    ClientSkuMapping.find({ orgId, clientSku: { $in: [...skus] } }).select('clientGstin clientSku ourSku onRolls').lean(),
    shortNameMap(orgId),
    skipClosed ? loadSkips(orgId, members) : Promise.resolve(new Set<string>()),
  ])
  // A mapping packed from rolls plans under '<ourSku>~roll', its own row (decision 2 of the rhythm plan).
  const ourSkuOf = new Map(mappings.map(m => [`${m.clientGstin}|${m.clientSku}`, m.ourSku ? `${m.ourSku}${(m as any).onRolls ? ROLL_SUFFIX : ''}` : null]))

  const rows = new Map<string, ProductDemand>()
  for (const m of withLines) {
    const d = m.draft
    const draftId = String(d._id)
    const runGstin = String(d.get('clientGstin') ?? m.clientGstin)
    const clientName = String(d.get('clientName') ?? '')
    const due = d.get('dispatchTargetDate') as Date | null | undefined
    const sent = dispatched.get(poKey(m.poNumber, m.clientGstin))
    for (const [sku, o] of m.ordered) {
      const our = ourSkuOf.get(`${m.clientGstin}|${sku}`) ?? ourSkuOf.get(`${runGstin}|${sku}`) ?? null
      const rowKey = our ?? `unmapped:${m.clientGstin}:${sku}`
      const row = rows.get(rowKey) ?? { ourSku: rowKey, inCatalog: !!our, labels: [], packSizeGrams: null, sos: [] }
      rows.set(rowKey, row)
      if (o.productLabel) row.labels.push(o.productLabel)
      row.packSizeGrams ??= o.packSizeGrams ?? null
      let so = row.sos.find(s => s.key === draftId)
      if (!so) {
        so = {
          key: draftId,
          brand: shortNames.get(runGstin) || tidyClientName(clientName) || runGstin,
          clientGstin: runGstin,
          soCode: due ? soCode(clientName, new Date(due)) : '—',
          poNumbers: [],
          target: due ? localDateKey(new Date(due), tz) : null,
          receivedOn: localDateKey(new Date(d.get('createdAt') as Date), tz),
          expiresOn: d.get('poExpiryDate') ? localDateKey(new Date(d.get('poExpiryDate') as Date), tz) : null,
          movedFrom: d.get('targetMoved')?.from ? localDateKey(new Date(d.get('targetMoved').from as Date), tz) : null,
          closed: d.get('status') === 'completed',
          expired: d.get('status') === 'expired',
          orderedUnits: 0, dispatchedUnits: 0, remainingUnits: 0, shippedOn: null,
          ...(withValue ? { orderedValue: 0, dispatchedValue: 0, unpricedUnits: 0 } : {}),
        }
        row.sos.push(so)
      }
      if (m.poNumber && !so.poNumbers.includes(m.poNumber)) so.poNumbers.push(m.poNumber)
      const out = Math.min(sent?.get(sku) ?? 0, o.qty)   // an over-shipment must not inflate the credit
      so.orderedUnits += o.qty
      so.dispatchedUnits += out
      if (withValue) { if (o.unitPrice != null) { so.orderedValue! += o.qty * o.unitPrice; so.dispatchedValue! += out * o.unitPrice } else so.unpricedUnits! += o.qty }
      if (!skips.has(skipKey(m.poNumber, m.clientGstin, sku))) so.remainingUnits += o.qty - out
      const at = out > 0 ? lastAt.get(poKey(m.poNumber, m.clientGstin))?.get(sku) : undefined
      if (at) { const day = localDateKey(at, tz); if (!so.shippedOn || day > so.shippedOn) so.shippedOn = day }
    }
  }
  return [...rows.values()]
}

// A flag-sized client name when Client Setup has no short name: drop the legal suffixes and shouting
// ("ZOMATO HYPERPURE PRIVATE LIMITED" → "Zomato Hyperpure", "Firstclub Technology PVT. LTD" → "Firstclub").
export function tidyClientName(name: string): string {
  const t = name.replace(/\b(private|pvt|limited|ltd|technology|technologies|enterprises?|india|co)\b\.?/gi, ' ')
    .replace(/[.,]+/g, ' ').replace(/\s+/g, ' ').trim()
  const words = (t || name).split(' ')
  return words.map(w => (w === w.toUpperCase() && w.length > 1 ? w[0] + w.slice(1).toLowerCase() : w)).join(' ')
}

export function mostCommon<T extends string | number>(xs: (T | null | undefined)[]): T | null {
  const n = new Map<T, number>()
  for (const x of xs) if (x != null && x !== '') n.set(x, (n.get(x) ?? 0) + 1)
  return [...n.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))[0]?.[0] ?? null
}

// Every catalog code the planner can plan, with or without an order: each mapped client SKU's code ('~roll' when packed
// from rolls, as demandOf keys it) and every product the planner already has. Work can start before the PO arrives
// (Tahsin 2026-11-03: Thekua, order known to be coming).
export async function catalogKeys(orgId: string): Promise<string[]> {
  const [maps, known] = await Promise.all([
    ClientSkuMapping.find({ orgId, ourSku: { $ne: null } }).select('ourSku onRolls').lean(),
    PlannerProduct.find({ orgId }).select('ourSku').lean(),
  ])
  return [...new Set([...(maps as any[]).map(m => `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}`), ...(known as any[]).map(p => p.ourSku as string)])]
}

// Lazily create a PlannerProduct the first time a catalog code shows up with demand. $setOnInsert only:
// a display name someone corrected, or remembered ticks, are never overwritten.
export async function ensurePlannerProducts(orgId: string, rows: ProductDemand[]) {
  const skus = rows.filter(r => r.inCatalog).map(r => r.ourSku)
  if (!skus.length) return []
  const have = new Set((await PlannerProduct.find({ orgId, ourSku: { $in: skus } }).select('ourSku').lean()).map(p => p.ourSku as string))
  const missing = skus.filter(s => !have.has(s))
  if (missing.length) {
    const bases = [...new Set(missing.map(baseSku))]
    const [maps, baseRows] = await Promise.all([
      ClientSkuMapping.find({ orgId, ourSku: { $in: bases } }).select('ourSku productLabel packSizeGrams').lean(),
      PlannerProduct.find({ orgId, ourSku: { $in: bases } }).select('ourSku displayName familyId').lean(),
    ])
    const baseOf = new Map((baseRows as any[]).map(b => [b.ourSku as string, b]))
    await PlannerProduct.bulkWrite(missing.map(s => {
      const base = baseSku(s), roll = isRollKey(s)
      const mine = maps.filter(m => m.ourSku === base)
      const name = baseOf.get(base)?.displayName ?? mostCommon(mine.map(m => m.productLabel as string)) ?? base
      return {
        updateOne: {
          filter: { orgId, ourSku: s },
          update: { $setOnInsert: {
            displayName: roll ? `${name} · rolls` : name,
            packSizeGrams: mostCommon(mine.map(m => m.packSizeGrams as number | null)) ?? null,
            optionalSteps: [],
            onRolls: roll,
            // A roll row joins its pouch twin's family, so it is planned with it from the start.
            familyId: roll ? baseOf.get(base)?.familyId ?? null : null,
          } },
          upsert: true,
        },
      }
    }))
  }
  return PlannerProduct.find({ orgId, ourSku: { $in: skus } }).sort({ ourSku: 1 }).lean()
}
