import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import { dispatchedToPo, dispatchedTotalByJob, isPoClosed } from './services/dispatchOps'

const ORG = 'disp-ops-test'

test('dispatchedToPo + dispatchedTotalByJob + isPoClosed', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 100 })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30 }] })
  const toPo = await dispatchedToPo(ORG, 'PO-A', 'G1')
  expect(toPo.get('S1')).toBe(30)
  const byJob = await dispatchedTotalByJob(ORG, [String(job._id)])
  expect(byJob.get(String(job._id))).toBe(30)
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(false)
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 100, orderedValue: 0, dispatchedUnits: 30, dispatchedValue: 0, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(true)
})
