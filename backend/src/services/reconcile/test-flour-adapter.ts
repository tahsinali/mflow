import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import ProductConfig from '../../models/ProductConfig'
import ProductionJob from '../../models/ProductionJob'
import SubLot from '../../models/SubLot'
import StockAdjustment from '../../models/StockAdjustment'
import { flourAdapter } from './flourAdapter'

async function seed(orgId: string, physicalHint = 9000) {
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({ orgId, product: 'sharbati', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId: 'PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await SubLot.create({ orgId, jobId: job._id, index: 1, kg: physicalHint, quality: 'normal', qcPassed: true, createdBy: 'qa',
    expiresAt: new Date(Date.now() + 30 * 864e5) } as any)
}

test('flourAdapter.plan maps to the generic shape (shrink)', async () => {
  await connectDB()
  const orgId = 'fa-shrink'
  await seed(orgId)
  const plan = await flourAdapter.plan(orgId, 'sharbati', 6000)
  assert.equal(plan.category, 'flour')
  assert.equal(plan.itemId, 'sharbati')
  assert.equal(plan.unit, 'kg')
  assert.equal(plan.bookOnHand, 9000)
  assert.equal(plan.gap, 3000)
  assert.equal(plan.writeOffs.length, 1)
  assert.equal(plan.correction, 0)
  assert.equal(plan.resultingOnHand, 6000)
})

test('flourAdapter.commit on OVERAGE books a positive found_stock StockAdjustment', async () => {
  await connectDB()
  const orgId = 'fa-over'
  await seed(orgId)
  const plan = await flourAdapter.commit(orgId, 'sharbati', 11000, 'pm-1')   // physical 11000 > book 9000
  assert.equal(plan.gap, -2000)
  assert.equal(plan.correction, 2000)
  assert.equal(plan.resultingOnHand, 11000)
  const adj = await StockAdjustment.findOne({ orgId, grainVariety: 'sharbati' }).lean() as any
  assert.equal(adj.deltaKg, 2000)
  assert.equal(adj.reason, 'found_stock')
})
