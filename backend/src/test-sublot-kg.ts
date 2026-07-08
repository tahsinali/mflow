import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'

// Sievers now enter kg directly on a sub-lot. That kg should flow straight into the variety pool,
// independent of drumCount / kgPerDrum (the drum path stays as a legacy fallback).
test('a kg-entered sub-lot (no drumCount) contributes its kg to the variety pool', async () => {
  await connectDB()
  const orgId = 'co-sublotkg'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 70, isTest: false, updatedBy: 'qa' } as any)
  const pj = await ProductionJob.create({ orgId, product: 'R', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'PJ', grainVariety: 'ragi', targetUnits: 0, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', millingOnly: true, createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 140, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)

  const stock = await computeStock(orgId)
  assert.equal(stock['ragi']?.qcPassedOnHand, 140, 'the entered 140 kg lands in the pool exactly (not via drumCount × kgPerDrum)')
})
