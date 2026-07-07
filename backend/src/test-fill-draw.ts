import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import PackTally from './models/PackTally'
import Task from './models/Task'
import { completeTask } from './services/taskEngine'

test('completing packer_fill_pouches draws filled kg from the variety pool (fill_consumption rows)', async () => {
  await connectDB()
  const orgId = 'co-filldraw'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  // Producing job with a 50kg lot.
  const pj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'in_progress',
    shortId: 'PJ', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)
  // Consuming job: fill task in progress, 30 units × 1kg tallied = 30kg.
  const cj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 30, unit: 'kg', status: 'in_progress',
    shortId: 'CJ', grainVariety: 'sharbati', targetUnits: 30, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const fill = await Task.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', count: 30, addedBy: 'u1' } as any)

  await completeTask(String(fill._id), {}, 'u1', 'U1')

  const rows = await SubLotLedger.find({ orgId, consumingJobId: cj._id, reason: 'fill_consumption' }).lean()
  assert.ok(rows.length >= 1, 'fill wrote at least one draw row')
  assert.equal(rows.reduce((s, r) => s + r.kg, 0), 30, 'drew exactly the filled kg')
})
