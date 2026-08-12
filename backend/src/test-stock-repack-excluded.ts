import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import StockAdjustment from './models/StockAdjustment'
import { computeStock } from './services/stock'

async function mkJob(orgId: string, variety: string, mode: string) {
  return ProductionJob.create({
    orgId, product: variety, productCategory: 'flour', qty: 8, unit: 'kg', status: 'pending',
    shortId: `${variety}-1`, grainVariety: variety, targetUnits: 80, packSizeGrams: 100,
    isTest: false, productionMode: mode, createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5),
  } as any)
}

test('a repack variety with only a StockAdjustment does NOT appear in computeStock', async () => {
  await connectDB()
  const orgId = 'repack-excl-1'
  await mkJob(orgId, 'guntur-chilli', 'repack')
  await StockAdjustment.create({ orgId, grainVariety: 'guntur-chilli', deltaKg: 75, reason: 'data_correction', createdBy: 'qa' } as any)
  const stock = await computeStock(orgId)
  assert.equal(stock['guntur-chilli'], undefined, 'repack variety must not be in the flour pool')
})

test('an outsourced variety with a StockAdjustment does NOT appear either', async () => {
  await connectDB()
  const orgId = 'repack-excl-2'
  await mkJob(orgId, 'makhana', 'outsourced')
  await StockAdjustment.create({ orgId, grainVariety: 'makhana', deltaKg: 15, reason: 'found_stock', createdBy: 'qa' } as any)
  const stock = await computeStock(orgId)
  assert.equal(stock['makhana'], undefined, 'outsourced variety must not be in the flour pool')
})

test('an in-house variety with a StockAdjustment still appears', async () => {
  await connectDB()
  const orgId = 'repack-excl-3'
  await mkJob(orgId, 'sharbati', 'in_house')
  await StockAdjustment.create({ orgId, grainVariety: 'sharbati', deltaKg: 50, reason: 'found_stock', createdBy: 'qa' } as any)
  const stock = await computeStock(orgId)
  assert.ok(stock['sharbati'], 'in-house variety stays in the flour pool')
  assert.equal(stock['sharbati'].adjustments, 50)
})

test('a repack variety that also has a real sub-lot DOES appear (it was milled)', async () => {
  await connectDB()
  const orgId = 'repack-excl-4'
  const job = await mkJob(orgId, 'dual', 'repack')
  await SubLot.create({ orgId, jobId: job._id, index: 1, kg: 100, variety: 'dual', quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date() } as any)
  const stock = await computeStock(orgId)
  assert.ok(stock['dual'], 'a variety with real milled produce stays in the pool even if a job is repack')
})
