import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import SystemFlag from './models/SystemFlag'
import { drawIntermediateFefo } from './services/intermediateConsumption'

async function mkJob(orgId: string, shortId: string) {
  return ProductionJob.create({ orgId, product: 'Sharbati Atta', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('drawIntermediateFefo draws oldest SubLots first, last lot absorbs overflow, idempotent', async () => {
  await connectDB()
  const orgId = 'co-fefo'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkJob(orgId, 'PJ')       // produced 2 lots: 50kg (older) + 50kg
  const older = await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 60000) } as any)
  const newer = await SubLot.create({ orgId, jobId: pj._id, index: 2, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', createdAt: new Date() } as any)
  const consumer = await mkJob(orgId, 'CJ')

  // Draw 70kg → older (50, full) then newer (20). Older exhausted first.
  const r = await drawIntermediateFefo(orgId, 'sharbati', 70, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.drawn, 70); assert.equal(r.noLots, false)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id, reason: 'fill_consumption' }).sort({ createdAt: 1 }).lean()
  assert.equal(rows.length, 2)
  const byLot = new Map(rows.map(x => [String(x.subLotId), x.kg]))
  assert.equal(byLot.get(String(older._id)), 50)   // oldest fully drawn first
  assert.equal(byLot.get(String(newer._id)), 20)

  // Idempotent: second call for same (job, reason) draws nothing more.
  const r2 = await drawIntermediateFefo(orgId, 'sharbati', 70, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r2.drawn, 0)
  assert.equal(await SubLotLedger.countDocuments({ orgId, consumingJobId: consumer._id, reason: 'fill_consumption' }), 2)
})

test('drawIntermediateFefo authoritative: pool < required → traceable-only, no negative, shortfall flagged', async () => {
  await connectDB()
  const orgId = 'co-fefo2'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkJob(orgId, 'PJ2'); pj.set('grainVariety', 'ragi'); await pj.save()
  const only = await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)
  const consumer = await mkJob(orgId, 'CJ2'); consumer.set('grainVariety', 'ragi'); await consumer.save()
  const r = await drawIntermediateFefo(orgId, 'ragi', 80, String(consumer._id), 'fill_consumption', 'qa') // only 50 exists
  assert.equal(r.drawn, 50)                                   // only the genuinely-traceable 50kg recorded
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kg, 50)                                // never forced negative — physically honest
  assert.equal(String(rows[0].subLotId), String(only._id))
  // 30kg untraceable → surfaced as a traceability_gap flag, not papered over.
  const flag = await SystemFlag.findOne({ orgId, type: 'traceability_gap', 'payload.consumingJobId': String(consumer._id) }).lean() as any
  assert.ok(flag, 'expected a traceability_gap flag for the untraceable shortfall')
  assert.equal(Math.round(flag.payload.untracedKg), 30)
})

test('drawIntermediateFefo with no SubLots → noLots flag, no rows', async () => {
  await connectDB()
  const orgId = 'co-fefo3'
  const consumer = await mkJob(orgId, 'CJ3'); consumer.set('grainVariety', 'jowar'); await consumer.save()
  const r = await drawIntermediateFefo(orgId, 'jowar', 30, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.noLots, true); assert.equal(r.rows, 0)
  assert.equal(await SubLotLedger.countDocuments({ orgId, consumingJobId: consumer._id }), 0)
})
