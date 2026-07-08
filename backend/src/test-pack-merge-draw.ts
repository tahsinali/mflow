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

// W4: fill/seal/carton are merged into the terminal packer_box_and_carton card. For a NEW merged-graph
// job (no packer_fill_pouches task), completing box_and_carton must draw the sealed kg from the variety
// pool — the consumption trigger moved off fill onto the terminal card.
test('W4: merged Pack card (no fill task) draws sealed kg on box_and_carton completion', async () => {
  await connectDB()
  const orgId = 'co-packmerge'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'in_progress',
    shortId: 'PJ', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)
  // Consuming job: NO fill task (merged graph). Terminal Pack card in progress, 30 sealed units × 1kg.
  const cj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 30, unit: 'kg', status: 'in_progress',
    shortId: 'CJ', grainVariety: 'sharbati', targetUnits: 30, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: cj._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: cj._id, taskType: 'packer_box_and_carton', count: 30, cartons: 3, unitsPerCarton: 10, addedBy: 'u1' } as any)

  await completeTask(String(pack._id), {}, 'u1', 'U1')

  const rows = await SubLotLedger.find({ orgId, consumingJobId: cj._id, reason: 'fill_consumption' }).lean()
  assert.ok(rows.length >= 1, 'Pack card wrote at least one draw row')
  assert.equal(rows.reduce((s, r) => s + r.kg, 0), 30, 'drew exactly the sealed kg')
})

// In-flight job (created before W4): still has a packer_fill_pouches task, whose handler already drew.
// The terminal box_and_carton must NOT double-draw — the fill handler owns consumption for these.
test('W4: in-flight job with a fill task does not double-draw on box_and_carton', async () => {
  await connectDB()
  const orgId = 'co-packmerge-inflight'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'in_progress',
    shortId: 'PJ', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)
  const cj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 30, unit: 'kg', status: 'in_progress',
    shortId: 'CJ', grainVariety: 'sharbati', targetUnits: 30, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  // Fill task exists + already drew (fill_consumption rows present).
  const fill = await Task.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', count: 30, addedBy: 'u1' } as any)
  await completeTask(String(fill._id), {}, 'u1', 'U1')
  const afterFill = await SubLotLedger.countDocuments({ orgId, consumingJobId: cj._id, reason: 'fill_consumption' })
  assert.ok(afterFill >= 1, 'fill drew')

  // Now complete box_and_carton — must not add more draw rows.
  const pack = await Task.create({ orgId, jobId: cj._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 27, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: cj._id, taskType: 'packer_box_and_carton', count: 30, cartons: 3, unitsPerCarton: 10, addedBy: 'u1' } as any)
  await completeTask(String(pack._id), {}, 'u1', 'U1')

  const total = await SubLotLedger.find({ orgId, consumingJobId: cj._id, reason: 'fill_consumption' }).lean()
  assert.equal(total.reduce((s, r) => s + r.kg, 0), 30, 'still exactly 30kg — no double draw')
})
