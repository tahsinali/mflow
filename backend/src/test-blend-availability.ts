import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import { evaluateBlend } from './services/availability'

const ORG = 'org-blend-avail'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }), GrainLot.deleteMany({ orgId: ORG }), RawMaterialLedger.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG })])
}

test('evaluateBlend gates on the scarcest component and lists shortages', async () => {
  await connectDB()
  await cleanup()

  // wheat flour pool = 70 kg (one milled job, drumCount 1 × kgPerDrum 70)
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  const wheatJob = await ProductionJob.create({ orgId: ORG, product: 'W', productCategory: 'flour', qty: 70, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })
  await SubLot.create({ orgId: ORG, jobId: wheatJob._id, index: 1, drumCount: 1, quality: 'normal', qcPassed: true, createdBy: 'qa' })

  // sugar additive pool = 100 kg
  const sugar = await RawMaterial.create({ orgId: ORG, name: 'sugar', varietyKey: 'sugar', category: 'additive', createdBy: 'qa' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: sugar._id, lotId: 'SUG-1', qtyReceived: 100, status: 'open', receivedBy: 'qa', receivedAt: new Date('2026-01-01') })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: sugar._id, lotId: 'SUG-1', delta: 100, reason: 'receipt', createdBy: 'qa' })

  // pancake = 0.7 wheat + 0.3 sugar; target 200 kg, nothing produced yet
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.3 }] })
  const blendJob = await ProductionJob.create({ orgId: ORG, product: 'Pancake', productCategory: 'mix', qty: 200, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })

  const a = await evaluateBlend(ORG, { _id: blendJob._id, grainVariety: 'pancake', qty: 200 })
  // wheat: floor(70/0.7)=100 ; sugar: floor(100/0.3)=333 → maxKg = 100 (wheat is the binding constraint)
  assert.equal(a.maxKg, 100)
  assert.equal(a.remaining, 200)
  // shortage: wheat needs 200×0.7=140, on-hand 70 → deficit 70. sugar needs 60, on-hand 100 → ok.
  assert.equal(a.shortages.length, 1)
  assert.equal(a.shortages[0].refId, 'wheat_sharbati')
  assert.equal(a.shortages[0].deficit, 70)

  await cleanup()
})

test('evaluateBlend returns maxKg 0 when a component pool is empty', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'ragi', kgPerDrum: 50, updatedBy: 'qa' }) // no SubLots → pool 0
  await ProductConfig.create({ orgId: ORG, productKey: 'mix2', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'ragi', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Mix2', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'mix2', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })
  const a = await evaluateBlend(ORG, { _id: job._id, grainVariety: 'mix2', qty: 100 })
  assert.equal(a.maxKg, 0)
  assert.equal(a.remaining, 100)
  await cleanup()
})
