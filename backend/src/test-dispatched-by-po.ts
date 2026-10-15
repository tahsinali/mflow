import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import { dispatchedByPo, dispatchedToPo, poKey } from './services/dispatchOps'

const ORG = 'dispatched-by-po'
const ch = (poNumbers: string[], clientGstin: string, lines: any[], status: 'dispatched' | 'draft' = 'dispatched') =>
  Challan.create({ orgId: ORG, clientGstin, poNumbers, status, gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(), lines })

test('batched lookup matches the single-PO rule for every member PO', async () => {
  await connectDB()
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 1, deliveryDeadline: new Date(), createdBy: 'seed', poNumber: 'PO-B' })
  await ch(['PO-A'], 'G1', [{ clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 1, gstRate: 5 }])
  await ch(['PO-A'], 'G1', [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 1, gstRate: 5 }], 'draft')        // not dispatched → ignored
  await ch(['PO-A', 'PO-B'], 'G1', [{ clientSku: 'S2', dispatchedUnits: 7, unitSellPrice: 1, gstRate: 5 }])            // job-less on multi-PO → ignored
  await ch(['PO-A', 'PO-B'], 'G1', [{ jobId: job._id, clientSku: 'S3', dispatchedUnits: 5, unitSellPrice: 1, gstRate: 5 }]) // job serves PO-B only
  await ch(['PO-A'], 'G2', [{ clientSku: 'S1', dispatchedUnits: 99, unitSellPrice: 1, gstRate: 5 }])                  // other GSTIN

  const pos = [{ poNumber: 'PO-A', clientGstin: 'G1' }, { poNumber: 'PO-B', clientGstin: 'G1' }, { poNumber: 'PO-A', clientGstin: 'G2' }]
  const batched = await dispatchedByPo(ORG, pos)
  for (const p of pos) {
    const single = await dispatchedToPo(ORG, p.poNumber, p.clientGstin)
    expect(Object.fromEntries(batched.get(poKey(p.poNumber, p.clientGstin)) ?? new Map())).toEqual(Object.fromEntries(single))
  }
  expect(batched.get(poKey('PO-A', 'G1'))?.get('S1')).toBe(40)
  expect(batched.get(poKey('PO-B', 'G1'))?.get('S3')).toBe(5)
  expect(batched.get(poKey('PO-A', 'G1'))?.get('S3')).toBeUndefined()
  expect(batched.get(poKey('PO-A', 'G2'))?.get('S1')).toBe(99)
  expect((await dispatchedByPo(ORG, [])).size).toBe(0)
})
