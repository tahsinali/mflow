import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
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
