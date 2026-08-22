// Finished-goods value report — values FG at three channel price points (NLC / MRP / Selling) both
// as current on-hand (point-in-time) and as period flows: how much value was SEALED (produced at
// Box & Carton) and how much was DISPATCHED within each time window. Read-only; no snapshots.
//
// Prices come from the per-SKU master (ClientSkuMapping) keyed by clientSku; a blank master price
// falls back to the lot's job snapshot (unitSellPrice → selling, mrp → mrp). NLC is master-only
// (it never existed on the job/lot), so a missing NLC contributes 0 and the SKU is flagged.
import ClientSkuMapping from '../models/ClientSkuMapping'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import { onHandByFgLot } from './ledgerOnHand'

export const IST_MS = 5.5 * 60 * 60 * 1000
export const DAY_MS = 24 * 60 * 60 * 1000

// Start of the IST calendar day containing `d`, returned as a real (UTC) instant.
export function startOfIstDay(d: Date): Date {
  const ist = new Date(d.getTime() + IST_MS)
  const istMidnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  return new Date(istMidnight - IST_MS)
}

export function startOfIstWeek(d: Date): Date {
  const day = startOfIstDay(d)
  const dow = new Date(day.getTime() + IST_MS).getUTCDay() // 0=Sun..6=Sat, in IST
  const daysBack = dow === 0 ? 6 : dow - 1                 // Monday = start of week
  return new Date(day.getTime() - daysBack * DAY_MS)
}

export function rollingWindowIst(now: Date, hours: number): { from: Date; to: Date } {
  return { from: new Date(now.getTime() - hours * 3600 * 1000), to: now }
}

export type PriceKey = 'nlc' | 'mrp' | 'selling'
export interface FgPriceMaster { nlc?: number | null; mrp?: number | null; sellingPrice?: number | null; gstRate?: number | null }
const DEFAULT_GST_RATE = 5 // % — prices are GST-exclusive; tax added on top
export interface FgLotInput {
  lotId: string; clientSku: string | null; productLabel: string | null
  fallbackMrp?: number | null; fallbackSell?: number | null
}
export interface FgLedgerInput { lotId: string; delta: number; reason: string; createdAt: Date }

// Values are GST-exclusive; gstNlc/gstMrp/gstSelling are the 5% tax on each basis (incl = base + gst).
export interface FlowValue { units: number; nlc: number; mrp: number; selling: number; gstNlc: number; gstMrp: number; gstSelling: number }
export interface WindowReport {
  key: string; label: string; from: Date; to: Date
  sealed: FlowValue; dispatched: FlowValue
  sealedByProduct: ProductValue[]; dispatchedByProduct: ProductValue[]
}
export interface OnHandValue { units: number; nlc: number; mrp: number; selling: number; gstNlc: number; gstMrp: number; gstSelling: number }
export interface ProductValue extends OnHandValue { product: string; clientSku: string }
export interface MissingPrice { clientSku: string; productLabel: string; missing: PriceKey[] }
export interface FgValueReport {
  asOf: Date
  onHand: OnHandValue
  onHandByProduct: ProductValue[]
  windows: WindowReport[]
  missingPrices: MissingPrice[]
}

interface ResolvedPrice { nlc: number | null; mrp: number | null; selling: number | null; rate: number }

function resolvePrice(lot: FgLotInput, master: FgPriceMaster | undefined): ResolvedPrice {
  const pick = (v: unknown): number | null => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null)
  const rate = pick(master?.gstRate) ?? DEFAULT_GST_RATE // % (default 5)
  return {
    nlc: pick(master?.nlc),
    mrp: pick(master?.mrp) ?? pick(lot.fallbackMrp),
    selling: pick(master?.sellingPrice) ?? pick(lot.fallbackSell),
    rate: rate / 100,
  }
}

const emptyFlow = (): FlowValue => ({ units: 0, nlc: 0, mrp: 0, selling: 0, gstNlc: 0, gstMrp: 0, gstSelling: 0 })

function addFlow(flow: FlowValue, units: number, price: ResolvedPrice) {
  const n = units * (price.nlc ?? 0), m = units * (price.mrp ?? 0), s = units * (price.selling ?? 0)
  flow.units += units
  flow.nlc += n; flow.mrp += m; flow.selling += s
  flow.gstNlc += n * price.rate; flow.gstMrp += m * price.rate; flow.gstSelling += s * price.rate
}

// Accumulate `units` of a lot into a per-product bucket within `map` (keyed by SKU/label).
function bumpProduct(map: Map<string, ProductValue>, lot: FgLotInput, units: number, price: ResolvedPrice) {
  const key = lot.clientSku || lot.productLabel || lot.lotId
  let p = map.get(key)
  if (!p) { p = { ...emptyFlow(), product: lot.productLabel || key, clientSku: lot.clientSku || '—' }; map.set(key, p) }
  addFlow(p, units, price)
}
const sortByNlc = (m: Map<string, ProductValue>): ProductValue[] => [...m.values()].sort((a, b) => b.nlc - a.nlc)

// Pure core: given lots, on-hand per lot, ledger rows FOR THE WINDOWS BEING REPORTED (produced/
// dispatched only, from the oldest window start onward — on-hand is lifetime and computed separately
// since the ledger only grows and a value report doesn't need to re-scan a lot's full history just to
// price its current balance), the price master, and an evaluation instant — compute the on-hand value,
// the per-window sealed/dispatched flows, and any SKUs missing a price.
export function aggregateFgValue(args: {
  lots: FgLotInput[]
  ledger: FgLedgerInput[]
  onHandByLot: Record<string, number>
  prices: Record<string, FgPriceMaster>
  now: Date
  custom?: { from: Date; to: Date } | null
}): FgValueReport {
  const { lots, ledger, onHandByLot: onHandInput, prices, now, custom } = args
  const lotById = new Map(lots.map(l => [l.lotId, l]))
  const priceByLot = new Map(lots.map(l => [l.lotId, resolvePrice(l, prices[l.clientSku ?? ''])]))

  // ── Time windows (IST), all "trailing N days" ending at end-of-today so today is included. ──
  const startToday = startOfIstDay(now)
  const startTomorrow = new Date(startToday.getTime() + DAY_MS)
  const trailing = (n: number) => new Date(startToday.getTime() - (n - 1) * DAY_MS)
  const windowDefs: { key: string; label: string; from: Date; to: Date }[] = [
    { key: 'today', label: 'Today', from: startToday, to: startTomorrow },
    { key: 'yesterday', label: 'Yesterday', from: new Date(startToday.getTime() - DAY_MS), to: startToday },
    { key: 'last7', label: 'Last 7 days', from: trailing(7), to: startTomorrow },
    { key: 'last15', label: 'Last 15 days', from: trailing(15), to: startTomorrow },
    { key: 'last30', label: 'Last 30 days', from: trailing(30), to: startTomorrow },
    { key: 'last90', label: 'Last 90 days', from: trailing(90), to: startTomorrow },
  ]
  if (custom) {
    windowDefs.push({
      key: 'custom', label: 'Custom range',
      from: startOfIstDay(custom.from),
      to: new Date(startOfIstDay(custom.to).getTime() + DAY_MS), // inclusive of the end day
    })
  }
  const windows: WindowReport[] = windowDefs.map(w => ({ ...w, sealed: emptyFlow(), dispatched: emptyFlow(), sealedByProduct: [], dispatchedByProduct: [] }))

  // ── On-hand per lot = Σ all deltas (produced − dispatched ± adjustments), passed in already summed. ──
  const onHandByLot = new Map(Object.entries(onHandInput))

  const onHand: OnHandValue = emptyFlow()
  const byProduct = new Map<string, ProductValue>()
  for (const [lotId, qty] of onHandByLot) {
    if (qty <= 0) continue
    const price = priceByLot.get(lotId)
    if (!price) continue
    addFlow(onHand, qty, price)
    bumpProduct(byProduct, lotById.get(lotId)!, qty, price)
  }
  const onHandByProduct = sortByNlc(byProduct)

  // ── Period flows: produced rows feed "sealed", dispatched rows feed "dispatched". Per-window
  // per-product maps feed the distribution charts. ──
  const sealedProd = windows.map(() => new Map<string, ProductValue>())
  const dispProd = windows.map(() => new Map<string, ProductValue>())
  for (const r of ledger) {
    if (r.reason !== 'produced' && r.reason !== 'dispatched') continue
    const price = priceByLot.get(r.lotId)
    if (!price) continue
    const lot = lotById.get(r.lotId)!
    const t = r.createdAt.getTime()
    const units = Math.abs(r.delta)
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]
      if (t >= w.from.getTime() && t < w.to.getTime()) {
        const sealed = r.reason === 'produced'
        addFlow(sealed ? w.sealed : w.dispatched, units, price)
        bumpProduct(sealed ? sealedProd[i] : dispProd[i], lot, units, price)
      }
    }
  }
  windows.forEach((w, i) => { w.sealedByProduct = sortByNlc(sealedProd[i]); w.dispatchedByProduct = sortByNlc(dispProd[i]) })

  // ── Missing-price flags: any lot we'd report on (on-hand, or produced within the ledger rows
  // fetched — i.e. within the oldest window shown) lacking a price. A lot produced AND fully
  // dispatched out before that window won't trip this — it has no on-hand to value and isn't in any
  // window shown, so there's nothing here that needs its price. ──
  const producedLots = new Set(ledger.filter(r => r.reason === 'produced').map(r => r.lotId))
  const missingBySku = new Map<string, MissingPrice>()
  for (const lot of lots) {
    const relevant = (onHandByLot.get(lot.lotId) ?? 0) > 0 || producedLots.has(lot.lotId)
    if (!relevant) continue
    const price = priceByLot.get(lot.lotId)!
    const missing: PriceKey[] = []
    if (price.nlc == null) missing.push('nlc')
    if (price.mrp == null) missing.push('mrp')
    if (price.selling == null) missing.push('selling')
    if (missing.length === 0) continue
    const key = lot.clientSku || lot.productLabel || lot.lotId
    const existing = missingBySku.get(key)
    if (existing) existing.missing = Array.from(new Set([...existing.missing, ...missing]))
    else missingBySku.set(key, { clientSku: lot.clientSku || '—', productLabel: lot.productLabel || key, missing })
  }

  return { asOf: now, onHand, onHandByProduct, windows, missingPrices: [...missingBySku.values()] }
}

// DB wrapper: load the org's lots, ledger, and price master, then aggregate.
export async function computeFgValueReport(
  orgId: string,
  opts: { now?: Date; custom?: { from: Date; to: Date } | null } = {},
): Promise<FgValueReport> {
  const now = opts.now ?? new Date()
  // Widest window this report ever shows is "last 90 days" (or an older custom range) — the ledger
  // fetch only needs rows back to there for the flow (sealed/dispatched) figures; on-hand is lifetime
  // but computed separately via a $group aggregation, not by re-fetching the ledger's full history.
  const oldestWindowStart = new Date(Math.min(
    startOfIstDay(now).getTime() - 89 * DAY_MS,
    opts.custom ? startOfIstDay(opts.custom.from).getTime() : Infinity,
  ))
  const [lots, onHandByLot, ledger, mappings] = await Promise.all([
    FinishedGoodsLot.find({ orgId }).select('clientSku productLabel mrp unitSellPrice').lean(),
    onHandByFgLot(orgId),
    FinishedGoodsLedger.find({ orgId, reason: { $in: ['produced', 'dispatched'] }, createdAt: { $gte: oldestWindowStart } })
      .select('lotId delta reason createdAt').lean(),
    ClientSkuMapping.find({ orgId }).select('clientSku nlc mrp sellingPrice gstRate status updatedAt').lean(),
  ])

  // Price map keyed by clientSku. If a SKU repeats across clients, prefer a confirmed mapping, then
  // the most recently updated — a deterministic single price per SKU within the org.
  const prices: Record<string, FgPriceMaster> = {}
  const rank = new Map<string, { confirmed: boolean; updatedAt: number }>()
  for (const m of mappings) {
    const sku = (m.clientSku as string) || ''
    if (!sku) continue
    const confirmed = m.status === 'confirmed'
    const updatedAt = m.updatedAt ? new Date(m.updatedAt as Date).getTime() : 0
    const cur = rank.get(sku)
    const better = !cur || (confirmed && !cur.confirmed) || (confirmed === cur.confirmed && updatedAt >= cur.updatedAt)
    if (!better) continue
    rank.set(sku, { confirmed, updatedAt })
    prices[sku] = { nlc: m.nlc as number | null, mrp: m.mrp as number | null, sellingPrice: m.sellingPrice as number | null, gstRate: m.gstRate as number | null }
  }

  const lotInputs: FgLotInput[] = lots.map(l => ({
    lotId: String(l._id), clientSku: (l.clientSku as string) ?? null, productLabel: (l.productLabel as string) ?? null,
    fallbackMrp: (l.mrp as number) ?? null, fallbackSell: (l.unitSellPrice as number) ?? null,
  }))
  const ledgerInputs: FgLedgerInput[] = ledger.map(r => ({
    lotId: String(r.lotId), delta: r.delta as number, reason: r.reason as string, createdAt: new Date(r.createdAt as Date),
  }))

  return aggregateFgValue({ lots: lotInputs, ledger: ledgerInputs, onHandByLot, prices, now, custom: opts.custom ?? null })
}
