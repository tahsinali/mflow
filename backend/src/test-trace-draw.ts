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
  const lot2 = await SubLot.create({ orgId, jobId: prod._id, index: 2, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa' } as any)
  const cons = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'CONS', batchCode: 'BC-CONS', clientName: 'Acme', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  // Two sub-lots from the SAME producing job → the trace must collapse them into one job-level line.
  await SubLotLedger.create({ orgId, subLotId: lot._id, producingJobId: prod._id, consumingJobId: cons._id, variety: 'sharbati', kg: 40, reason: 'fill_consumption', createdBy: 'qa' } as any)
  await SubLotLedger.create({ orgId, subLotId: lot2._id, producingJobId: prod._id, consumingJobId: cons._id, variety: 'sharbati', kg: 25, reason: 'fill_consumption', createdBy: 'qa' } as any)

  const consTrace = await assembleTrace(orgId, 'BC-CONS') as any
  assert.ok(consTrace, 'consumer trace resolves')
  assert.equal(consTrace.flourDrawnFrom.length, 1, 'two sub-lots of one producing job collapse to one line')
  assert.equal(consTrace.flourDrawnFrom[0].kg, 65, 'kg summed across the job\'s sub-lots')
  // Enriched with the producing job's human identity so the row is labelled + deep-linkable.
  assert.equal(consTrace.flourDrawnFrom[0].shortId, 'PROD')
  assert.equal(consTrace.flourDrawnFrom[0].batchCode, 'BC-PROD')
  assert.equal(consTrace.flourDrawnFrom[0].variety, 'sharbati')

  const prodTrace = await assembleTrace(orgId, 'BC-PROD') as any
  assert.equal(prodTrace.flourDrawnBy.length, 1, 'producer sees the job that drew its lot')
  assert.equal(prodTrace.flourDrawnBy[0].shortId, 'CONS', 'forward leg carries the consuming job identity')
  assert.equal(prodTrace.flourDrawnBy[0].clientName, 'Acme')
  assert.equal(prodTrace.flourDrawnBy[0].kg, 65)

  // Genealogy deep-links resolve by jobId (shortId wraps 1..99 and repeats, so it's ambiguous). A
  // 24-hex code must resolve the EXACT producing job, org-scoped so it can't reach across orgs.
  const byId = await assembleTrace(orgId, String(prod._id)) as any
  assert.ok(byId, 'jobId resolves a trace')
  assert.equal(byId.job.shortId, 'PROD', 'jobId resolves the exact job')
  assert.equal(await assembleTrace('other-org', String(prod._id)), null, 'jobId is org-scoped (no cross-org)')
})
