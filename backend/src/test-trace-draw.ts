import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import { assembleTrace } from './services/traceAssembly'

test('assembleTrace surfaces cross-job flour draws (consumer sees source lots; producer sees who drew)', async () => {
  await connectDB()
  const orgId = 'co-tracedraw'
  const prod = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'PROD', batchCode: 'BC-PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const lot = await SubLot.create({ orgId, jobId: prod._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa' } as any)
  const cons = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'CONS', batchCode: 'BC-CONS', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLotLedger.create({ orgId, subLotId: lot._id, producingJobId: prod._id, consumingJobId: cons._id, variety: 'sharbati', kg: 40, reason: 'fill_consumption', createdBy: 'qa' } as any)

  const consTrace = await assembleTrace(orgId, 'BC-CONS')
  assert.ok(consTrace, 'consumer trace resolves')
  assert.equal((consTrace as any).flourDrawnFrom.length, 1, 'consumer sees the source lot it drew from')
  assert.equal((consTrace as any).flourDrawnFrom[0].kg, 40)

  const prodTrace = await assembleTrace(orgId, 'BC-PROD')
  assert.equal((prodTrace as any).flourDrawnBy.length, 1, 'producer sees the job that drew its lot')
})
