import mongoose from 'mongoose'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'
import ProductionJob from '../models/ProductionJob'
import Vendor from '../models/Vendor'
import { emitFlag } from './flags'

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
  let vendorId = input.vendorId
  if (vendorId) {
    const v = await Vendor.findOne({ _id: vendorId, orgId }).select('_id').lean()
    if (!v) vendorId = undefined
  }
  const lot = await FinishedGoodsLot.create({
    orgId, source: 'white_label', clientSku: input.clientSku, productLabel: input.productLabel,
    grainVariety: input.grainVariety, packSizeGrams: input.packSizeGrams, packForm: input.packForm,
    producedQty: input.qty, batchCode: input.batchCode, vendorId, supplierBatchRef: input.supplierBatchRef,
    receivedAt: input.receivedAt ?? new Date(), unitCost: input.unitCost, mrp: input.mrp, unitSellPrice: input.unitSellPrice,
    expiryDate: input.expiryDate, createdBy: userId,
  })
  await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: input.qty, reason: 'received', createdBy: userId })
  return lot
}

// Decrement FG when a job's units ship on a challan.
// - Outsourced jobs: FIFO over white-label lots for the same clientSku (oldest receivedAt first);
//   the last lot absorbs any shortfall (goes negative). Raises an fg_dispatch_no_stock flag instead
//   of silently no-op'ing when no white-label lots exist for the SKU.
// - Production jobs (in_house/repack): deduct from the job's own production lot.
//   No-op if the job never produced an FG lot.
export async function recordDispatch(
  orgId: string, jobId: ObjId, units: number, challanId: ObjId, createdBy: string, at?: Date,
): Promise<void> {
  if (!(units > 0)) return

  // Append a "dispatched" ledger row. When the dispatch is back-dated (`at`), stamp the row's
  // createdAt to the actual ship date (timestamps disabled so Mongoose doesn't overwrite it) — the FG
  // value report buckets flows by ledger createdAt, so a late-entered dispatch lands in the right day.
  const writeLedger = (doc: Record<string, unknown>) =>
    at ? FinishedGoodsLedger.create([{ ...doc, createdAt: at }], { timestamps: false })
       : FinishedGoodsLedger.create(doc)

  // Load the job to determine production mode.
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('productionMode clientSku').lean()

  if (job?.productionMode === 'outsourced') {
    // FIFO over white-label FG stock for this SKU, oldest first.
    const lots = await FinishedGoodsLot.find({ orgId, source: 'white_label', clientSku: job.clientSku as string })
      .sort({ receivedAt: 1 })
      .lean()

    let remaining = units
    for (let i = 0; i < lots.length && remaining > 0; i++) {
      const lot = lots[i]
      const isLast = i === lots.length - 1
      // On-hand for this lot = Σ delta.
      const ledgerRows = await FinishedGoodsLedger.find({ orgId, lotId: lot._id }).select('delta').lean()
      const onHand = ledgerRows.reduce((s, r) => s + (r.delta as number), 0)
      // Skip exhausted intermediate lots; the last lot always absorbs what remains.
      if (!isLast && onHand <= 0) continue
      const take = isLast ? remaining : Math.min(onHand, remaining)
      if (take <= 0) continue
      await writeLedger({
        orgId, lotId: lot._id, jobId, challanId, delta: -take, reason: 'dispatched', createdBy,
      })
      remaining -= take
    }
    if (remaining > 0) {
      // No (or insufficient) white-label stock received for this SKU, yet the goods shipped.
      // The loop wrote no negative row for the uncovered units, so raise a visible alarm.
      await emitFlag({
        orgId,
        type: 'fg_dispatch_no_stock',
        source: 'finished_goods',
        severity: 'critical',
        audience: ['common'],
        message: `Dispatched ${units} unit(s) of white-label SKU ${job.clientSku} but only ${units - remaining} were covered by received stock (${remaining} uncovered). Receive the arrival or check the SKU mapping.`,
        payload: { jobId: String(jobId), clientSku: job.clientSku, units, uncovered: remaining },
        createdBy,
      })
    }
    return
  }

  // Production jobs (in_house/repack): deduct from the job's own production lot.
  const lot = await FinishedGoodsLot.findOne({ orgId, jobId })
  if (!lot) return
  await writeLedger({
    orgId, lotId: lot._id, jobId, challanId, delta: -units, reason: 'dispatched',
    createdBy,
  })
}
