import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string, packedTotalKg?: number) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', packedTotalKg, deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('computeStock: recorded consumption empties the OLD expired lot first → expiredKg nets to 0', async () => {
  await connectDB()
  const orgId = 'net-expired'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'sharbati')          // produces the lots
  await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 4000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 10 * 864e5), expiresAt: PAST } as any)
  await SubLot.create({ orgId, jobId: prod._id, index: 2, kg: 2000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  await mkJob(orgId, 'PACK', 'sharbati', 4000)                 // 4000kg consumed via packedTotalKg

  const s = await computeStock(orgId)
  assert.equal(s['sharbati'].onHand, 2000, 'produced 6000 − consumed 4000')
  assert.equal(s['sharbati'].expiredKg, 0, 'the fully-consumed expired lot no longer shows as expired')
  assert.equal(s['sharbati'].qcPassedOnHand, 2000, 'the fresh lot is the drawable remainder')
})

test('computeStock: writeOffKg reduces onHand and targets the written-off lot only', async () => {
  await connectDB()
  const orgId = 'net-writeoff'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'ragi')
  await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 1000, quality: 'normal', qcPassed: true, createdBy: 'qa', expiresAt: FUTURE, writeOffKg: 600 } as any)

  const s = await computeStock(orgId)
  assert.equal(s['ragi'].onHand, 400, 'effective produced = 1000 − 600 writeOff')
  assert.equal(s['ragi'].qcPassedOnHand, 400)
})
