import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { committedFlourKg } from './services/availability'

test('committedFlourKg sums other in-progress fills\' still-owed flour, excluding the evaluated job', async () => {
  await connectDB()
  const orgId = 'co-avail'
  // Job A: 300 units × 1kg, in-progress fill, nothing tallied → owes 300 kg of sharbati
  const a = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 300, unit: 'kg',
    status: 'in_progress', shortId: 'A', grainVariety: 'sharbati', targetUnits: 300, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await Task.create({ orgId, jobId: a._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })
  const b = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId: 'B', grainVariety: 'sharbati', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await Task.create({ orgId, jobId: b._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })

  // Evaluating B: A's 300 kg is committed; B's own is excluded.
  assert.equal(await committedFlourKg(orgId, 'sharbati', String(b._id)), 300)
  // Evaluating A: B's 100 kg committed.
  assert.equal(await committedFlourKg(orgId, 'sharbati', String(a._id)), 100)
  // Different variety → 0.
  assert.equal(await committedFlourKg(orgId, 'ragi', String(a._id)), 0)

  // Repack/outsourced fills draw from RAW material, not the flour pool — their commitments must NOT
  // deflate in-house flour availability. Add a same-variety repack job in-progress and confirm it's
  // ignored (evaluating a fresh job still sees only A(300)+B(100)=400, not 400+150).
  const r = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 150, unit: 'kg',
    status: 'in_progress', shortId: 'R', grainVariety: 'sharbati', targetUnits: 150, packSizeGrams: 1000, isTest: false, productionMode: 'repack', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await Task.create({ orgId, jobId: r._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })
  assert.equal(await committedFlourKg(orgId, 'sharbati', 'nonexistent'), 400)
})
