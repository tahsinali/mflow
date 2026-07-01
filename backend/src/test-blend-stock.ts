// backend/src/test-blend-stock.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'

const ORG = 'org-blend-stock'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG })])
}

test('a blend job credits its output variety and debits its intermediate components', async () => {
  await connectDB()
  await cleanup()

  // Configs: two milled flours + one blend (pancake = 0.7 wheat + 0.3 sugar[additive])
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 50, updatedBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 }, { kind: 'additive', ref: '64b2f0000000000000000001', fraction: 0.3 }] })

  // A wheat milling job produced 200 kg of wheat flour into the pool.
  const wheatJob = await ProductionJob.create({ orgId: ORG, product: 'Wheat 1kg', productCategory: 'flour', qty: 200, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: wheatJob._id, index: 1, drumCount: 4, quality: 'normal', createdBy: 'qa' }) // 4×50 = 200

  // A pancake blend job produced 100 kg of mix.
  const blendJob = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: blendJob._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 2×50 = 100

  const stock = await computeStock(ORG)
  // wheat: produced 200, consumed 100×0.7=70 by the blend → on-hand 130
  assert.equal(stock['wheat_sharbati'].produced, 200)
  assert.equal(stock['wheat_sharbati'].consumed, 70, 'blend drew 70 kg wheat flour')
  assert.equal(stock['wheat_sharbati'].onHand, 130)
  // pancake: produced 100, none packed yet → on-hand 100
  assert.equal(stock['pancake'].produced, 100)
  assert.equal(stock['pancake'].onHand, 100)

  await cleanup()
})
