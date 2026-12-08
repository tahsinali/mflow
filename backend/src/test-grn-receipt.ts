import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { commitGrn, moveGrnDoc, poDispatchedLines, reReconcilePoGrn, removeGrnDoc } from './services/grnReceipt'
import { dispatchedForPo } from './services/poCloseout'

const ORG = 'grn-receipt-test'
const GSTIN = '29AAAAA0000A1Z5'

async function reset() {
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), GrnDocument.deleteMany({ orgId: ORG })])
}

test('poDispatchedLines: unions single-PO challans, skips legacy multi-PO', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1', 'PO2'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 999, unitSellPrice: 100, gstRate: 5 }] })  // legacy multi-PO → skipped
  const { lines, gstMode } = await poDispatchedLines(ORG, 'PO1', GSTIN)
  expect(gstMode).toBe('inter')
  expect(lines.map(l => l.dispatchedUnits)).toEqual([30])
})

test('poDispatchedLines: recovers untagged/multi-PO challans via jobId, excludes merged-job lines', async () => {
  await connectDB(); await reset(); await ProductionJob.deleteMany({ orgId: ORG })
  const j1 = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 0, deliveryDeadline: new Date(), createdBy: 's', poNumber: 'PO1', clientGstin: GSTIN, status: 'dispatched' })
  const jMerged = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 0, deliveryDeadline: new Date(), createdBy: 's', poNumber: 'PO1 + PO2', clientGstin: GSTIN, status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: GSTIN, units: 5 }, { poNumber: 'PO2', clientGstin: GSTIN, units: 5 }] })
  // UNTAGGED challan (empty poNumbers) carrying PO1's single-PO job → RECOVERED via jobId.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: [], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: j1._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  // MULTI-PO challan with the MERGED job's line → EXCLUDED (can't split without double-counting members).
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1', 'PO2'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: jMerged._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  const { lines } = await poDispatchedLines(ORG, 'PO1', GSTIN)
  expect(lines.map(l => l.dispatchedUnits)).toEqual([20])
  // dispatchedForPo (money path) shares the same helper → same recovery.
  const d = await dispatchedForPo(ORG, 'PO1', GSTIN)
  expect(d.units).toBe(20)
})

test('commitGrn: fully-received PO reconciles, flips challans, dedupes by hash', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', isTest: true,
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const r1 = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h1', fileUrl: 'url1',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect(r1.ok).toBe(true)

  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(gr.isTest).toBe(true)                                   // inherited from the challan
  expect(gr.reconciliation.totalReceivedValue).toBe(2100)        // 20*100*1.05
  const ch = await Challan.findOne({ orgId: ORG, poNumbers: 'PO1' }).lean() as any
  expect(ch.status).toBe('reconciled')                           // challan flipped

  const dup = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h1',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect(dup).toEqual({ ok: false, error: 'duplicate_grn' })
})

test('commitGrn: short receipt → discrepancy status', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h2',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 15 }] })
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.status).toBe('discrepancy')
  const ch = await Challan.findOne({ orgId: ORG, poNumbers: 'PO1' }).lean() as any
  expect(ch.status).toBe('discrepancy')
})

test('dispatchedForPo: receivedValue comes from the PO GrnReceipt, not the challan', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  // No GRN yet → received is null.
  expect((await dispatchedForPo(ORG, 'PO1', GSTIN)).receivedValue).toBeNull()
  // After a full GRN → received = 2100.
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'hx', parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect((await dispatchedForPo(ORG, 'PO1', GSTIN)).receivedValue).toBe(2100)
})

test('reReconcilePoGrn: a GRN filed BEFORE its dispatch gets corrected once the dispatch lands', async () => {
  await connectDB(); await reset()
  // GRN arrives first — no dispatched challan exists yet. reconcile() has nothing to compare against, so
  // it ties 0-against-0 and freezes as "reconciled" with received ₹0 (the BLRPO129601 bug).
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'early',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  let gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(gr.reconciliation.totalReceivedValue).toBe(0)          // reconciled against nothing

  // The dispatch is recorded hours later; re-reconciling now recomputes against the real dispatched lines.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await reReconcilePoGrn(ORG, 'PO1', GSTIN)
  gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.reconciliation.totalReceivedValue).toBe(2100)       // now tied to the dispatch
  expect(gr.status).toBe('reconciled')                          // genuinely reconciled (20 = 20)

  // No GRN on this PO → re-reconcile is a safe no-op.
  await expect(reReconcilePoGrn(ORG, 'PO-NONE', GSTIN)).resolves.toBeUndefined()
})

test('commitGrn: content-dedup blocks a re-forward (same numbers, different bytes) unless confirmed', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  const line = [{ clientSku: 'S1', receivedQty: 18, damagedQty: 1, rejectedQty: 1 }]
  expect((await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'bytes-A', parsedPoNumber: 'PO1', parsedLines: line })).ok).toBe(true)
  // Re-forward: DIFFERENT bytes (fileHash) but IDENTICAL parsed numbers → blocked as content-duplicate.
  const dup = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'bytes-B', parsedPoNumber: 'PO1', parsedLines: line })
  expect(dup).toEqual({ ok: false, error: 'duplicate_content' })
  // Still only one GRN → damaged/rejected counted once.
  let gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.grns.length).toBe(1)
  // A genuine identical reship can be forced through with the confirm flag.
  expect((await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'bytes-C', parsedPoNumber: 'PO1', parsedLines: line }, true)).ok).toBe(true)
  gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.grns.length).toBe(2)
})

test('commitGrn: same quantities but a DIFFERENT GRN number is a separate delivery, not a duplicate', async () => {
  // FirstClub ships ~150 units of one SKU daily against one long-running PO; each delivery has its own GRN
  // number but identical lines. Those were silently dropped as duplicates before 2026-12.
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 450, unitSellPrice: 100, gstRate: 5 }] })
  const line = [{ clientSku: 'S1', receivedQty: 149 }]
  // An OLDER entry: filed before receipt entries carried grnNumber — its number lives only on billing's copy.
  expect((await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'g1', parsedPoNumber: 'PO1', parsedLines: line })).ok).toBe(true)
  await GrnReceipt.updateOne({ orgId: ORG, poNumber: 'PO1' }, { $unset: { 'grns.0.grnNumber': 1 } })
  await GrnDocument.create({ orgId: ORG, fileHash: 'g1', source: 'upload', uploadedAt: new Date(), uploadedBy: 'u', clientGstin: GSTIN, grnNumber: '1000030627', lines: [] })
  // Next day's delivery: same lines, its own GRN number → counted.
  const r2 = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'g2', grnNumber: '1000031547', parsedPoNumber: 'PO1', parsedLines: line })
  expect(r2.ok).toBe(true)
  // Number known only from billing's copy of the incoming file (email path files billing first) → counted.
  await GrnDocument.create({ orgId: ORG, fileHash: 'g3', source: 'inbound_email', uploadedAt: new Date(), uploadedBy: 'u', clientGstin: GSTIN, grnNumber: '1000031977', lines: [] })
  expect((await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'g3', parsedPoNumber: 'PO1', parsedLines: line })).ok).toBe(true)
  // A true re-forward of GRN 1000031547 (new bytes, same number, number case/space noise) → still blocked.
  expect(await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'g2-fwd', grnNumber: ' 1000031547 ', parsedPoNumber: 'PO1', parsedLines: line }))
    .toEqual({ ok: false, error: 'duplicate_content' })
  // Same lines and NO readable number anywhere → can't tell, stays blocked (conservative, as before).
  expect(await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'g-nonum', parsedPoNumber: 'PO1', parsedLines: line }))
    .toEqual({ ok: false, error: 'duplicate_content' })
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.grns.length).toBe(3)
  expect(gr.grns[1].grnNumber).toBe('1000031547')
  expect(gr.reconciliation.lines[0].receivedUnits).toBe(447)
})

test('moveGrnDoc: a same-quantity GRN with a different GRN number can move onto a PO', async () => {
  await connectDB(); await reset()
  for (const po of ['PO1', 'PO2']) await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 300, unitSellPrice: 100, gstRate: 5 }] })
  const line = [{ clientSku: 'S1', receivedQty: 150 }]
  await commitGrn(ORG, 'PO2', GSTIN, { uploadedBy: 'u', fileHash: 'a', grnNumber: 'G-1', parsedLines: line })
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'b', grnNumber: 'G-2', parsedLines: line })
  const src = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1' }).lean() as any
  expect(await moveGrnDoc(ORG, String(src._id), 'b', 'PO2', GSTIN)).toEqual({ ok: true })
  const dest = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO2' }).lean() as any
  expect(dest.grns.length).toBe(2)
})

test('removeGrnDoc: drops one document and re-reconciles; deletes the receipt when it was the last', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'h1', parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 10 }] })
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'h2', parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 10 }] }, true)
  const gr0 = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr0.grns.length).toBe(2)
  // Remove one → receipt survives with one doc, re-reconciled.
  const r1 = await removeGrnDoc(ORG, String(gr0._id), 'h2')
  expect(r1).toMatchObject({ ok: true, deletedReceipt: false })
  const gr1 = await GrnReceipt.findOne({ _id: gr0._id }).lean() as any
  expect(gr1.grns.length).toBe(1)
  // Remove the last → receipt deleted, challan reverts to plain 'dispatched'.
  const r2 = await removeGrnDoc(ORG, String(gr0._id), 'h1')
  expect(r2).toMatchObject({ ok: true, deletedReceipt: true })
  expect(await GrnReceipt.findOne({ _id: gr0._id }).lean()).toBeNull()
  const ch = await Challan.findOne({ orgId: ORG, poNumbers: 'PO1' }).lean() as any
  expect(ch.status).toBe('dispatched')
  // Unknown hash / receipt → clean errors.
  expect((await removeGrnDoc(ORG, String(new mongoose.Types.ObjectId()), 'h1')).error).toBe('not_found')
})

test('commitGrn: does not flip a legacy multi-PO challan\'s status', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1', 'PO2'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S9', dispatchedUnits: 5, unitSellPrice: 100, gstRate: 5 }] })

  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'hm',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })

  const single = await Challan.findOne({ orgId: ORG, poNumbers: ['PO1'] }).lean() as any
  expect(single.status).toBe('reconciled')
  const multi = await Challan.findOne({ orgId: ORG, poNumbers: ['PO1', 'PO2'] }).lean() as any
  expect(multi.status).toBe('dispatched')
})
