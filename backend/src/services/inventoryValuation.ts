// Inventory Valuation v1 — on-demand "cash tied up in stock" by category (read-only; no snapshots).
// Raw materials at ACTUAL lot cost (Σ remaining × lot.unitCost), falling back for lots that never
// recorded one to the PO they came in on, then to the RawMaterial master price; packing at STANDARD
// catalog cost
// (on-hand × PackingMaterial.unitCost). Produced categories (intermediate/finished) are out of v1.
import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import MaterialPO from '../models/MaterialPO'
import { onHandByRawLot, onHandByMaterial, onHandByFgLot } from './ledgerOnHand'
import { startOfIstDay } from './fgValueReport'

const DAY_MS = 24 * 60 * 60 * 1000

// Exclusive upper bound for an as-of date: the end of the IST calendar day containing `asOf`
// (i.e. start of the next IST day). A ledger row with createdAt < this is "as of" that day.
export function istEndOfDay(asOf: Date): Date {
  return new Date(startOfIstDay(asOf).getTime() + DAY_MS)
}

// `basis` says WHERE a raw/intermediate item's cost came from. 'actual' = a real paid price, whether
// recorded on the lot or read off its PO; 'standard' = the RawMaterial master price, a catalog
// estimate rather than what was paid; 'mixed' = both. Standard-cost value moves when someone edits the
// master price, so the UI flags it.
export type CostBasis = 'actual' | 'standard' | 'mixed'
export interface ValuationItem {
  materialId: string; name: string; onHand: number; value: number; unitCost?: number; basis?: CostBasis
}
export interface MissingCost { category: 'raw' | 'intermediate' | 'packing' | 'finished'; name: string; onHand: number }
export interface Valuation {
  asOf: Date
  grandTotal: number
  categories: {
    raw: { total: number; items: ValuationItem[] }
    intermediate: { total: number; items: ValuationItem[] }
    packing: { total: number; items: ValuationItem[] }
    finished: { total: number; items: ValuationItem[] }
  }
  missingCost: MissingCost[]
}

// `asOf` (optional) reconstructs on-hand as of the END of that IST calendar day by bounding every
// ledger query at createdAt < istEndOfDay(asOf). Quantities are exact point-in-time; costs are NOT —
// a lot's own purchase cost is frozen at receipt, but master/standard prices (raw fallback, packing,
// FG sell price) are read live, so editing one changes past as-of valuations too.
export async function computeInventoryValuation(orgId: string, asOf?: Date): Promise<Valuation> {
  const missingCost: MissingCost[] = []
  const cutoff = asOf ? istEndOfDay(asOf) : undefined

  // ── Raw materials, in cost-precedence order:
  //     1. the lot's own recorded purchase cost
  //     2. the price on the PO the lot was received against  ← what was actually paid, just stored
  //        on the PO rather than the lot (lots received before the receive form prefilled cost)
  //     3. the RawMaterial master/set price                  ← a catalog estimate, not what was paid
  //     4. nothing → 0 value + a missingCost entry
  // Only open lots have ledger rows, so quarantined stock is naturally excluded. Tiers 2 and 3 are
  // read LIVE rather than frozen onto the lot, so editing either re-values the stock — including in
  // past as-of reports. Deliberate: it keeps corrections a data edit, not a migration.
  const [remainingByLot, lots, rawMaterials] = await Promise.all([
    onHandByRawLot(orgId, cutoff),
    GrainLot.find({ orgId }).select('lotId rawMaterialId unitCost poId qtyReceived createdAt').lean(),
    RawMaterial.find({ orgId }).select('name category unitCost').lean(),
  ])
  const rmName = new Map(rawMaterials.map(m => [String(m._id), m.name as string]))
  const rmCategory = new Map(rawMaterials.map(m => [String(m._id), (m as any).category as string]))
  const rmCost = new Map(rawMaterials.map(m => [String(m._id), Number((m as any).unitCost)]))

  // Tier 2 lookup, keyed `poId|rawMaterialId`. GrainLot stores poId but NO lineIndex, so the line is
  // matched by material — safe only while a PO never repeats a material across lines, which is the
  // case today. If that ever changes, this silently picks the first match: persist lineIndex then.
  const pricedPoIds = [...new Set(lots.filter(l => !(Number(l.unitCost) > 0) && (l as any).poId)
    .map(l => String((l as any).poId)))]
  const poLinePrice = new Map<string, number>()
  if (pricedPoIds.length) {
    const pos = await MaterialPO.find({ _id: { $in: pricedPoIds }, orgId }).select('lines').lean()
    for (const po of pos as any[])
      for (const line of po.lines ?? []) {
        const p = Number(line.unitCost ?? line.estUnitCost)
        const key = `${String(po._id)}|${String(line.materialId)}`
        if (Number.isFinite(p) && p > 0 && !poLinePrice.has(key)) poLinePrice.set(key, p)
      }
  }

  // Accumulate per material. Additive lots belong to Intermediate Goods; grain/other stay raw.
  // actualOnHand/standardOnHand track which basis valued each slice, so the item can report `basis`.
  type Acc = { onHand: number; value: number; missingOnHand: number; actualOnHand: number; standardOnHand: number }
  const rawAcc = new Map<string, Acc>()
  const intAcc = new Map<string, Acc>()
  // A negative seed lot is stock shipped beyond what the lots say (services/dispatchBackflush.ts): real lots keep what
  // was milled from them, so the shortfall comes off them here, oldest first, or the material values above its on-hand.
  const owedByMat = new Map<string, number>()
  for (const lot of lots) {
    const r = remainingByLot[lot.lotId as string] ?? 0
    if (Number((lot as any).qtyReceived) === 0 && r < 0) owedByMat.set(String(lot.rawMaterialId), (owedByMat.get(String(lot.rawMaterialId)) ?? 0) - r)
  }
  const oldestFirst = [...lots].sort((a: any, b: any) => +new Date(a.createdAt) - +new Date(b.createdAt))
  for (const lot of oldestFirst) {
    const matId = String(lot.rawMaterialId)
    const owed = owedByMat.get(matId) ?? 0
    const r = remainingByLot[lot.lotId as string] ?? 0
    if (owed <= 0 || r <= 0) continue
    const take = Math.min(owed, r)
    remainingByLot[lot.lotId as string] = r - take
    owedByMat.set(matId, owed - take)
  }

  for (const lot of lots) {
    const remaining = remainingByLot[lot.lotId as string] ?? 0
    if (remaining <= 0) continue
    const matId = String(lot.rawMaterialId)
    const bucket = rmCategory.get(matId) === 'additive' ? intAcc : rawAcc
    const acc = bucket.get(matId) ?? { onHand: 0, value: 0, missingOnHand: 0, actualOnHand: 0, standardOnHand: 0 }
    acc.onHand += remaining
    const cost = Number(lot.unitCost)
    // Tier 2: the PO price is a real paid price for this lot, so it counts as 'actual' — only the
    // catalog fallback below is 'standard'.
    const poPrice = (lot as any).poId ? poLinePrice.get(`${String((lot as any).poId)}|${matId}`) ?? NaN : NaN
    const standard = rmCost.get(matId) ?? NaN
    if (Number.isFinite(cost) && cost > 0) {
      acc.value += remaining * cost
      acc.actualOnHand += remaining
    } else if (Number.isFinite(poPrice) && poPrice > 0) {
      acc.value += remaining * poPrice
      acc.actualOnHand += remaining
    } else if (Number.isFinite(standard) && standard > 0) {
      acc.value += remaining * standard
      acc.standardOnHand += remaining
    } else {
      acc.missingOnHand += remaining
    }
    bucket.set(matId, acc)
  }
  const buildLotItems = (accMap: Map<string, Acc>, cat: 'raw' | 'intermediate') => {
    const items: ValuationItem[] = []
    let total = 0
    for (const [matId, acc] of accMap) {
      const name = rmName.get(matId) ?? matId
      const basis: CostBasis | undefined = acc.standardOnHand > 0
        ? (acc.actualOnHand > 0 ? 'mixed' : 'standard')
        : acc.actualOnHand > 0 ? 'actual' : undefined
      items.push({ materialId: matId, name, onHand: acc.onHand, value: acc.value, basis })
      total += acc.value
      if (acc.missingOnHand > 0) missingCost.push({ category: cat, name, onHand: acc.missingOnHand })
    }
    items.sort((a, b) => b.value - a.value)
    return { items, total }
  }
  const { items: rawItems, total: rawTotal } = buildLotItems(rawAcc, 'raw')
  const { items: intItems, total: intTotal } = buildLotItems(intAcc, 'intermediate')

  // ── Packing materials: standard cost (no lots). ──
  const [onHandByMat, packMaterials] = await Promise.all([
    onHandByMaterial(orgId, cutoff),
    PackingMaterial.find({ orgId, active: true }).select('name unitCost').lean(),
  ])
  const packItems: ValuationItem[] = []
  let packTotal = 0
  for (const m of packMaterials) {
    const onHand = onHandByMat[String(m._id)] ?? 0
    if (onHand <= 0) continue
    const cost = Number(m.unitCost)
    if (Number.isFinite(cost) && cost > 0) {
      const value = onHand * cost
      packItems.push({ materialId: String(m._id), name: m.name as string, onHand, unitCost: cost, value })
      packTotal += value
    } else {
      packItems.push({ materialId: String(m._id), name: m.name as string, onHand, unitCost: 0, value: 0 })
      missingCost.push({ category: 'packing', name: m.name as string, onHand })
    }
  }
  packItems.sort((a, b) => b.value - a.value)

  // ── Finished goods: on-hand units per SKU at unit SELL price (FG cost isn't tracked; sell price
  // is the realizable value). On-hand(lot) = Σ ledger delta; aggregate lots by clientSku. ──
  const [fgLots, fgOnHand] = await Promise.all([
    FinishedGoodsLot.find({ orgId }).select('clientSku productLabel unitSellPrice').lean(),
    onHandByFgLot(orgId, cutoff),
  ])
  const fgAcc = new Map<string, { name: string; onHand: number; value: number; missingOnHand: number }>()
  for (const lot of fgLots) {
    const onHand = fgOnHand[String(lot._id)] ?? 0
    if (onHand <= 0) continue
    const key = (lot.clientSku as string) || (lot.productLabel as string) || String(lot._id)
    const acc = fgAcc.get(key) ?? { name: (lot.productLabel as string) || key, onHand: 0, value: 0, missingOnHand: 0 }
    acc.onHand += onHand
    const price = Number(lot.unitSellPrice)
    if (Number.isFinite(price) && price > 0) acc.value += onHand * price
    else acc.missingOnHand += onHand
    fgAcc.set(key, acc)
  }
  const finishedItems: ValuationItem[] = []
  let finishedTotal = 0
  for (const [key, acc] of fgAcc) {
    finishedItems.push({ materialId: key, name: acc.name, onHand: acc.onHand, value: acc.value })
    finishedTotal += acc.value
    if (acc.missingOnHand > 0) missingCost.push({ category: 'finished', name: acc.name, onHand: acc.missingOnHand })
  }
  finishedItems.sort((a, b) => b.value - a.value)

  return {
    // Last instant of the as-of IST day (cutoff is exclusive), else now.
    asOf: cutoff ? new Date(cutoff.getTime() - 1) : new Date(),
    grandTotal: rawTotal + intTotal + packTotal + finishedTotal,
    categories: {
      raw: { total: rawTotal, items: rawItems },
      intermediate: { total: intTotal, items: intItems },
      packing: { total: packTotal, items: packItems },
      finished: { total: finishedTotal, items: finishedItems },
    },
    missingCost,
  }
}
