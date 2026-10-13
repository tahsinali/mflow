import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { maybeCompletePo, sweepExpiredPos, reopenPo } from './services/poExpiry'
import { refreshCloseoutReconForChallan } from './services/poCloseout'

const ORG = 'test-closeout-hooks'

test('maybeCompletePo writes a snapshot when the last job dispatches', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), status: 'dispatched', createdBy: 'seed',
    poNumber: 'PO-A', clientGstin: 'G1', sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [job._id],
    sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  // PO-A fully dispatched (100 units) so the snapshot's dispatchGap comes out 0.
  await Challan.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter',
    createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }],
  })
  await maybeCompletePo(ORG, String(job._id))
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' }).lean()
  expect(snap!.closeReason).toBe('all_dispatched')
  expect(snap!.dispatchGap).toBe(0)
})

// A lapsed PO closes with a snapshot of what it was owed. Production is untouched — expiry is about
// the order, not the floor.
test('sweepExpiredPos closes a past-due PO and snapshots it, leaving its job alone', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-06-01'), status: 'pending', createdBy: 'seed' })
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-X', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [job._id],
    poExpiryDate: new Date('2026-06-15'), sourcePos: [{ poNumber: 'PO-X', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const res = await sweepExpiredPos(ORG, new Date('2026-06-20'))
  expect(res.expiredPoIds).toContain(String(draft._id))
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('expired')
  const co = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-X' }).lean() as any
  expect(co.closeReason).toBe('expired')
  expect(co.orderedUnits).toBe(100)
  expect(co.dispatchedUnits).toBe(0)                                             // never shipped; the gap is on record
  expect((await ProductionJob.findById(job._id))!.get('status')).toBe('pending') // job not halted
})

test('refreshCloseoutReconForChallan fills reconGap on an existing snapshot', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-R', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-R', clientGstin: 'G1', units: 100 }] })
  const ch = await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-R'], status: 'reconciled', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
  // Received value now lives on the PO's GrnReceipt (Task 7), not the challan — seed it there instead of
  // the old `challan.grnReconciliation` slot.
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-R', clientGstin: 'G1', clientName: 'Acme', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'seed', fileHash: 'h1', parsedPoNumber: 'PO-R', parsedLines: [{ clientSku: 'S1', receivedQty: 90 }] }],
    reconciliation: { totalReceivedValue: 9450, totalInvoiced: 10500, totalValueVariance: 1050, hasDiscrepancy: true,
      lines: [{ clientSku: 'S1', dispatchedUnits: 100, receivedUnits: 90, qtyStatus: 'short', invoicedValue: 10500, receivedValue: 9450, valueVariance: 1050 }] },
    status: 'discrepancy' })
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-R', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500, receivedValue: null, dispatchGap: 0, reconGap: null, mlotTotal: 0, challanIds: [ch._id] })
  await refreshCloseoutReconForChallan(ORG, String(ch._id))
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-R' }).lean()
  expect(snap!.receivedValue).toBe(9450)
  expect(snap!.reconGap).toBe(1050)          // 10500 dispatched − 9450 received
  expect(snap!.mlotTotal).toBe(1050)
})

test('reopenPo clears the stale close-out snapshot for the PO', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-06-01'), status: 'expired', statusBeforeExpiry: 'pending', createdBy: 'seed' })
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-REOPEN', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'expired', createdJobIds: [job._id],
    poExpiryDate: new Date('2026-06-15'), expiredAt: new Date('2026-06-20'),
    sourcePos: [{ poNumber: 'PO-REOPEN', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-REOPEN', clientGstin: 'G1', closeReason: 'expired', closedAt: new Date('2026-06-20'),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 0, dispatchedValue: 0, receivedValue: null, dispatchGap: 10500, reconGap: null, mlotTotal: 10500, challanIds: [] })

  await reopenPo(ORG, String(draft._id), new Date('2026-08-01'), 'uid', new Date('2026-06-25'))

  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-REOPEN' }).lean()
  expect(snap).toBeNull()
  const reopened = (await PoDraft.findById(draft._id))!.get('status')
  expect(['created', 'review']).toContain(reopened)
})
