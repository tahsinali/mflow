import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import StockAdjustment from './models/StockAdjustment'
import { computeStock } from './services/stock'
import { planVarietyReconcile, commitVarietyReconcile } from './services/reconcileStock'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string, packedTotalKg?: number) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', packedTotalKg, deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}
async function seedTwoLots(orgId: string) {
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'sharbati')
  const old = await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 4000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 10 * 864e5), expiresAt: PAST } as any)
  const fresh = await SubLot.create({ orgId, jobId: prod._id, index: 2, kg: 5000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  return { old, fresh }
}

test('planVarietyReconcile: writes the gap down against the OLDEST lot first, no writes', async () => {
  await connectDB()
  const orgId = 'rec-plan'
  const { old, fresh } = await seedTwoLots(orgId)   // onHand 9000, no consumption
  const plan = await planVarietyReconcile(orgId, 'sharbati', 6000)   // physical count 6000 → gap 3000

  assert.equal(plan.onHand, 9000)
  assert.equal(plan.gap, 3000)
  assert.equal(plan.residual, 0)
  assert.equal(plan.resultingOnHand, 6000)
  assert.deepEqual(plan.writeOffs.map(w => [w.subLotId, w.kg]), [[String(old._id), 3000]], 'oldest/expired lot absorbs the gap')
  // dry-run: nothing persisted
  const oldDoc = await SubLot.findById(old._id).lean() as any
  assert.equal(oldDoc.writeOffKg, 0, 'preview must not write')
  assert.ok(fresh)
})

test('commitVarietyReconcile: stamps writeOffKg and onHand drops to the physical count', async () => {
  await connectDB()
  const orgId = 'rec-commit'
  const { old } = await seedTwoLots(orgId)
  await commitVarietyReconcile(orgId, 'sharbati', 6000, 'pm-1')

  const oldDoc = await SubLot.findById(old._id).lean() as any
  assert.equal(oldDoc.writeOffKg, 3000)
  assert.equal(oldDoc.writeOffBy, 'pm-1')
  assert.ok(/physical reconciliation/.test(oldDoc.writeOffReason))
  const s = await computeStock(orgId)
  assert.equal(s['sharbati'].onHand, 6000, 'book on-hand now equals the physical count')
})

test('planVarietyReconcile: physical >= book → no write-off, shortfall surfaced', async () => {
  await connectDB()
  const orgId = 'rec-short'
  await seedTwoLots(orgId)   // onHand 9000
  const plan = await planVarietyReconcile(orgId, 'sharbati', 11000)
  assert.equal(plan.gap, -2000)
  assert.equal(plan.writeOffs.length, 0, 'never auto-inflate stock')
  assert.equal(plan.shortfall, 2000)
})

test('planVarietyReconcile: rejects a repack/outsourced variety (belongs to raw-material ledger, not the flour pool)', async () => {
  await connectDB()
  const orgId = 'rec-nonmilled'
  await mkJob(orgId, 'RPK', 'makhana', undefined).then(j => ProductionJob.updateOne({ _id: j._id }, { productionMode: 'repack' }))
  await assert.rejects(planVarietyReconcile(orgId, 'makhana', 100), /variety_not_milled/)
})

test('commitVarietyReconcile: rejects a repack/outsourced variety before any StockAdjustment write (closes the overage-path phantom-balance hole)', async () => {
  await connectDB()
  const orgId = 'rec-nonmilled-commit'
  await mkJob(orgId, 'RPK2', 'makhana', undefined).then(j => ProductionJob.updateOne({ _id: j._id }, { productionMode: 'repack' }))
  await assert.rejects(commitVarietyReconcile(orgId, 'makhana', 100, 'pm-1'), /variety_not_milled/)
  const adj = await StockAdjustment.find({ orgId, grainVariety: 'makhana' }).lean()
  assert.equal(adj.length, 0, 'must not book a found-stock adjustment for a non-milled variety')
})
