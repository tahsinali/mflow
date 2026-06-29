import mongoose from 'mongoose'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'

type ObjId = mongoose.Types.ObjectId | string

// On-hand per lot = Σ ledger delta for that lotId. Mirrors rawStock/materials.
export function computeOnHandByLot(deltas: { lotId: string; delta: number }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.lotId] = (out[d.lotId] ?? 0) + d.delta
  return out
}

// Create the FG lot + '+produced' ledger row when a job finishes its Box & Carton step. Idempotent:
// the unique {orgId, jobId} index means a reopen/redo of the terminal step won't double-count.
// Outsourced jobs skip lot creation: their FG stock is the white-label lot ingested via receipt flow.
export async function recordProduction(
  job: {
    _id: ObjId; orgId: string; packedUnits?: number | null; batchCode?: string | null; clientSku?: string | null;
    product?: string | null; grainVariety?: string | null; packSizeGrams?: number | null; packForm?: string | null;
    expiryDate?: Date | null; mrp?: number | null; unitSellPrice?: number | null;
    productionMode?: string | null;
  },
  createdBy: string,
): Promise<void> {
  // White-label orders must not mint a production lot — their FG stock comes from the receipt flow.
  if (job.productionMode === 'outsourced') return
  const producedQty = Number(job.packedUnits) || 0
  if (producedQty <= 0) return
  if (await FinishedGoodsLot.findOne({ orgId: job.orgId, jobId: job._id })) return
  let lot
  try {
    lot = await FinishedGoodsLot.create({
      orgId: job.orgId, jobId: job._id, batchCode: job.batchCode, clientSku: job.clientSku,
      productLabel: job.product, grainVariety: job.grainVariety, packSizeGrams: job.packSizeGrams,
      packForm: job.packForm, producedQty, expiryDate: job.expiryDate, mrp: job.mrp,
      unitSellPrice: job.unitSellPrice, createdBy,
    })
  } catch {
    return // unique-index race — another path already created it
  }
  await FinishedGoodsLedger.create({
    orgId: job.orgId, lotId: lot._id, jobId: job._id, delta: producedQty, reason: 'produced',
    createdBy,
  })
}

// Mint a white-label FG lot from an external arrival + a '+received' ledger row.
export async function recordWhiteLabelReceipt(orgId: string, input: {
  clientSku: string; productLabel: string; grainVariety?: string; packSizeGrams?: number; packForm?: string;
  qty: number; batchCode: string; vendorId?: string; supplierBatchRef?: string; receivedAt?: Date;
  unitCost?: number; mrp?: number; unitSellPrice?: number; expiryDate?: Date;
}, userId: string) {
  const lot = await FinishedGoodsLot.create({
    orgId, source: 'white_label', clientSku: input.clientSku, productLabel: input.productLabel,
    grainVariety: input.grainVariety, packSizeGrams: input.packSizeGrams, packForm: input.packForm,
    producedQty: input.qty, batchCode: input.batchCode, vendorId: input.vendorId, supplierBatchRef: input.supplierBatchRef,
    receivedAt: input.receivedAt ?? new Date(), unitCost: input.unitCost, mrp: input.mrp, unitSellPrice: input.unitSellPrice,
    expiryDate: input.expiryDate, createdBy: userId,
  })
  await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: input.qty, reason: 'received', createdBy: userId })
  return lot
}

// Decrement FG when a job's units ship on a challan. No-op if the job never produced an FG lot
// (e.g. outsourced flow-through jobs that don't pass through Box & Carton).
export async function recordDispatch(
  orgId: string, jobId: ObjId, units: number, challanId: ObjId, createdBy: string,
): Promise<void> {
  if (!(units > 0)) return
  const lot = await FinishedGoodsLot.findOne({ orgId, jobId })
  if (!lot) return
  await FinishedGoodsLedger.create({
    orgId, lotId: lot._id, jobId, challanId, delta: -units, reason: 'dispatched',
    createdBy,
  })
}
