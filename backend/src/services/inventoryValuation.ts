// Inventory Valuation v1 — on-demand "cash tied up in stock" by category (read-only; no snapshots).
// Raw materials at ACTUAL lot cost (Σ remaining × lot.unitCost); packing at STANDARD catalog cost
// (on-hand × PackingMaterial.unitCost). Produced categories (intermediate/finished) are out of v1.
import RawMaterialLedger from '../models/RawMaterialLedger'
import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import MaterialLedger from '../models/MaterialLedger'
import PackingMaterial from '../models/PackingMaterial'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import { computeRemainingByLot } from './rawStock'
import { computeOnHand } from './materials'
import { computeOnHandByLot } from './finishedGoods'
import { startOfIstDay } from './fgValueReport'

const DAY_MS = 24 * 60 * 60 * 1000

// Exclusive upper bound for an as-of date: the end of the IST calendar day containing `asOf`
// (i.e. start of the next IST day). A ledger row with createdAt < this is "as of" that day.
export function istEndOfDay(asOf: Date): Date {
  return new Date(startOfIstDay(asOf).getTime() + DAY_MS)
}

export interface ValuationItem {
  materialId: string; name: string; onHand: number; value: number; unitCost?: number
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
// ledger query at createdAt < istEndOfDay(asOf). Quantities are exact point-in-time; costs use the
// current master/lot cost (raw lot cost is frozen at receipt; packing standard cost is mutable).
export async function computeInventoryValuation(orgId: string, asOf?: Date): Promise<Valuation> {
  const missingCost: MissingCost[] = []
  const cutoff = asOf ? istEndOfDay(asOf) : undefined
  const ledgerFilter = cutoff ? { createdAt: { $lt: cutoff } } : {}

  // ── Raw materials: actual lot cost. Only open lots have ledger rows, so quarantined stock is
  // naturally excluded. A lot with no unitCost contributes 0 to value and surfaces as missing. ──
  const [rawDeltas, lots, rawMaterials] = await Promise.all([
    RawMaterialLedger.find({ orgId, ...ledgerFilter }).select('lotId delta').lean(),
    GrainLot.find({ orgId }).select('lotId rawMaterialId unitCost').lean(),
    RawMaterial.find({ orgId }).select('name category').lean(),
  ])
  const remainingByLot = computeRemainingByLot(rawDeltas.map(d => ({ lotId: d.lotId as string, delta: d.delta as number })))
  const rmName = new Map(rawMaterials.map(m => [String(m._id), m.name as string]))
  const rmCategory = new Map(rawMaterials.map(m => [String(m._id), (m as any).category as string]))

  // Accumulate per material. Additive lots belong to Intermediate Goods; grain/other stay raw.
  type Acc = { onHand: number; value: number; missingOnHand: number }
  const rawAcc = new Map<string, Acc>()
  const intAcc = new Map<string, Acc>()
  for (const lot of lots) {
    const remaining = remainingByLot[lot.lotId as string] ?? 0
    if (remaining <= 0) continue
    const matId = String(lot.rawMaterialId)
    const bucket = rmCategory.get(matId) === 'additive' ? intAcc : rawAcc
    const acc = bucket.get(matId) ?? { onHand: 0, value: 0, missingOnHand: 0 }
    acc.onHand += remaining
    const cost = Number(lot.unitCost)
    if (Number.isFinite(cost) && cost > 0) acc.value += remaining * cost
    else acc.missingOnHand += remaining
    bucket.set(matId, acc)
  }
  const buildLotItems = (accMap: Map<string, Acc>, cat: 'raw' | 'intermediate') => {
    const items: ValuationItem[] = []
    let total = 0
    for (const [matId, acc] of accMap) {
      const name = rmName.get(matId) ?? matId
      items.push({ materialId: matId, name, onHand: acc.onHand, value: acc.value })
      total += acc.value
      if (acc.missingOnHand > 0) missingCost.push({ category: cat, name, onHand: acc.missingOnHand })
    }
    items.sort((a, b) => b.value - a.value)
    return { items, total }
  }
  const { items: rawItems, total: rawTotal } = buildLotItems(rawAcc, 'raw')
  const { items: intItems, total: intTotal } = buildLotItems(intAcc, 'intermediate')

  // ── Packing materials: standard cost (no lots). ──
  const [packDeltas, packMaterials] = await Promise.all([
    MaterialLedger.find({ orgId, ...ledgerFilter }).select('materialId delta').lean(),
    PackingMaterial.find({ orgId, active: true }).select('name unitCost').lean(),
  ])
  const onHandByMat = computeOnHand(packDeltas.map(d => ({ materialId: String(d.materialId), delta: d.delta as number })))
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
  const [fgLots, fgDeltas] = await Promise.all([
    FinishedGoodsLot.find({ orgId }).select('clientSku productLabel unitSellPrice').lean(),
    FinishedGoodsLedger.find({ orgId, ...ledgerFilter }).select('lotId delta').lean(),
  ])
  const fgOnHand = computeOnHandByLot(fgDeltas.map(d => ({ lotId: String(d.lotId), delta: d.delta as number })))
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
