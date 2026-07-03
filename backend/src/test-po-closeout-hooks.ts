import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import { maybeCompletePo, sweepExpiredPos } from './services/poExpiry'

const ORG = 'test-closeout-hooks'

test('maybeCompletePo writes a snapshot when the last job dispatches', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), status: 'dispatched', createdBy: 'seed' })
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

test('sweepExpiredPos writes an expired snapshot with the stranded remainder as dispatchGap', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-06-01'), status: 'pending', createdBy: 'seed' })
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-X', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [job._id],
    poExpiryDate: new Date('2026-06-15'), sourcePos: [{ poNumber: 'PO-X', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  await sweepExpiredPos(ORG, new Date('2026-06-20'))
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-X' }).lean()
  expect(snap!.closeReason).toBe('expired')
  expect(snap!.dispatchedValue).toBe(0)
  expect(snap!.dispatchGap).toBe(10500)      // nothing dispatched → whole order stranded
  expect((await ProductionJob.findById(job._id))!.get('status')).toBe('expired')
})
