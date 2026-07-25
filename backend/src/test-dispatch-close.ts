import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import Task from './models/Task'
import { closeMemberPo } from './services/dispatchOps'

const ORG = 'disp-close-test'

test('closeMemberPo: snapshot written, single-PO open job cancelled, run completes when last PO closes', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG })])
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-A', clientGstin: 'G1', status: 'completed', packedUnits: 100, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
  await draft.updateOne({ createdJobIds: [job._id] })
  await closeMemberPo(ORG, String(draft._id), 'PO-A', 'G1')
  expect(await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' })).not.toBeNull()
  expect((await ProductionJob.findById(job._id))!.get('status')).toBe('cancelled')   // single-PO open job cancelled
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')        // last (only) member PO closed
})

const ORG2 = 'disp-close-multi-gstin-test'

test('closeMemberPo: consolidated run with DIFFERENT clientGstins per member PO only completes after BOTH close', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG2 }), ProductionJob.deleteMany({ orgId: ORG2 }), PoCloseout.deleteMany({ orgId: ORG2 }), Challan.deleteMany({ orgId: ORG2 })])
  const draft = await PoDraft.create({ orgId: ORG2, poNumber: 'RUN-1', clientName: 'Consolidated Run', clientGstin: 'RUN-GSTIN', createdBy: 'seed', status: 'created',
    sourcePos: [
      { poNumber: 'PO-B1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-B2', clientGstin: 'G2', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] },
    ] })
  const job1 = await ProductionJob.create({ orgId: ORG2, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-B1', clientGstin: 'G1', status: 'completed', packedUnits: 100, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-B1', clientGstin: 'G1', units: 100 }] })
  const job2 = await ProductionJob.create({ orgId: ORG2, product: 'X', productCategory: 'flour', qty: 50, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-B2', clientGstin: 'G2', status: 'completed', packedUnits: 50, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-B2', clientGstin: 'G2', units: 50 }] })
  await draft.updateOne({ createdJobIds: [job1._id, job2._id] })

  await closeMemberPo(ORG2, String(draft._id), 'PO-B1', 'G1')
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('created')          // second member PO (different GSTIN) still open

  await closeMemberPo(ORG2, String(draft._id), 'PO-B2', 'G2')
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')        // both member POs (distinct GSTINs) now closed
})

const ORG3 = 'disp-close-makeup-cleanup-test'

test('closeMemberPo: closing short does FULL cleanup on an open makeup child (expire tasks + reverse parent accounting)', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG3 }), ProductionJob.deleteMany({ orgId: ORG3 }), PoCloseout.deleteMany({ orgId: ORG3 }), Challan.deleteMany({ orgId: ORG3 }), Task.deleteMany({ orgId: ORG3 })])
  const draft = await PoDraft.create({ orgId: ORG3, poNumber: 'PO-C', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: 'PO-C', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  // Parent handed 40 units to a makeup child and was superseded.
  const parent = await ProductionJob.create({ orgId: ORG3, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-C', clientGstin: 'G1', status: 'superseded', targetUnits: 100, packedUnits: 60, dispatchState: 'dispatched',
    sourceAllocations: [{ poNumber: 'PO-C', clientGstin: 'G1', units: 100 }], makeupSpawnedUnits: 40 })
  const child = await ProductionJob.create({ orgId: ORG3, product: 'X', productCategory: 'flour', qty: 40, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-C', clientGstin: 'G1', status: 'in_progress', targetUnits: 40, packedUnits: 0, dispatchState: 'not_dispatched',
    sourceAllocations: [{ poNumber: 'PO-C', clientGstin: 'G1', units: 100 }], parentJobId: parent._id })
  await parent.updateOne({ makeupChildJobIds: [child._id], remainderJobId: child._id })
  await draft.updateOne({ createdJobIds: [parent._id, child._id] })
  // The child has a live floor task that must not survive the close.
  await Task.create({ orgId: ORG3, jobId: child._id, taskType: 'packing', roleRequired: 'packer', sequence: 1, status: 'ready' })

  await closeMemberPo(ORG3, String(draft._id), 'PO-C', 'G1', 'mgr-uid')

  const c = (await ProductionJob.findById(child._id))!
  expect(c.get('status')).toBe('cancelled')            // child cancelled on close
  expect(c.get('closedReason')).toBe('po_closed')      // stamped with reason/by (audit trail)
  expect(c.get('closedBy')).toBe('mgr-uid')
  expect((await Task.findOne({ orgId: ORG3, jobId: child._id }))!.get('status')).toBe('expired')  // floor task dropped
  const p = (await ProductionJob.findById(parent._id))!
  expect(p.get('makeupSpawnedUnits')).toBe(0)          // parent accounting reversed
  expect((p.get('makeupChildJobIds') as any[]).length).toBe(0)
  expect(p.get('remainderJobId')).toBeFalsy()
})
