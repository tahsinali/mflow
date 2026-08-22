import MaterialLedger from '../models/MaterialLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import ConsumableLedger from '../models/ConsumableLedger'

// On-hand = sum of every delta ever recorded for that key (see services/materialsAnalytics.ts's ledger
// note). These push the sum into Mongo ($group) instead of pulling the org's entire ledger history into
// Node and reducing it there — the ledgers only grow, never archive, so a JS reduce over every row
// fetched gets slower (and heavier on the network) every day forever. Same result, same "on-hand is
// lifetime, not windowed" semantics — just computed where the data already lives.
// Record<string, number> (not a Map) to drop straight into the existing computeOnHand(...) call sites
// — same shape, same `onHand[id] ?? 0` lookups downstream, just computed without the full row fetch.
// `cutoff`, when given, restates on-hand as-of a past date (deltas recorded before it) — used by point-
// in-time valuation reports; omitted, it's on-hand as of now (every delta ever recorded).
async function onHandBy(Model: any, idField: string, orgId: string, cutoff?: Date): Promise<Record<string, number>> {
  const rows = await Model.aggregate([
    { $match: cutoff ? { orgId, createdAt: { $lt: cutoff } } : { orgId } },
    { $group: { _id: `$${idField}`, onHand: { $sum: '$delta' } } },
  ])
  const out: Record<string, number> = {}
  for (const r of rows) out[String(r._id)] = r.onHand as number
  return out
}

export const onHandByMaterial = (orgId: string, cutoff?: Date) => onHandBy(MaterialLedger, 'materialId', orgId, cutoff)
export const onHandByRawMaterial = (orgId: string, cutoff?: Date) => onHandBy(RawMaterialLedger, 'rawMaterialId', orgId, cutoff)
export const onHandByRawLot = (orgId: string, cutoff?: Date) => onHandBy(RawMaterialLedger, 'lotId', orgId, cutoff)
export const onHandByFgLot = (orgId: string, cutoff?: Date) => onHandBy(FinishedGoodsLedger, 'lotId', orgId, cutoff)
export const onHandByConsumable = (orgId: string, cutoff?: Date) => onHandBy(ConsumableLedger, 'consumableId', orgId, cutoff)
