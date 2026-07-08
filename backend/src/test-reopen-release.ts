import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import PackTally from './models/PackTally'
import MaterialLedger from './models/MaterialLedger'
import PackingMaterial from './models/PackingMaterial'
import { reopenTask } from './services/taskEngine'

// Reopening a completed card must RELEASE what it consumed, so re-completing re-consumes cleanly
// (no double-counting). Coding is the common case: it deducts packing materials (labels/pouches).
test('reopening a coded task returns its consumed packing materials + clears its tallies', async () => {
  await connectDB()
  const orgId = 'co-reopen-release'
  const mat = await PackingMaterial.create({ orgId, name: 'Front Label', category: 'front_label', tracking: 'derived', createdBy: 'qa' } as any)
  const job = await ProductionJob.create({ orgId, product: 'R', productCategory: 'flour', qty: 1, unit: 'kg', status: 'in_progress',
    shortId: 'RR', targetUnits: 100, packSizeGrams: 500, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const coding = await Task.create({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer',
    sequence: 22, status: 'done', assignedTo: 'u1', assignedToName: 'U1', completedAt: new Date() } as any)
  // A tally that consumed 100 labels (qtyPerUnit 1 × count 100) + the matching consumption ledger row.
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches', count: 100, addedBy: 'u1',
    materialsUsed: [{ materialId: mat._id, qtyPerUnit: 1 }] } as any)
  await MaterialLedger.create({ orgId, materialId: mat._id, delta: -100, reason: 'consumption', jobId: job._id, createdBy: 'u1' } as any)

  const onHand = async () => (await MaterialLedger.find({ orgId, materialId: mat._id })).reduce((s, r) => s + (r.get('delta') as number), 0)
  assert.equal(await onHand(), -100, 'labels consumed before reopen')

  await reopenTask(String(coding._id), 'u1', ['packer'])

  assert.equal(await onHand(), 0, 'labels returned to stock on reopen')
  assert.equal(await PackTally.countDocuments({ orgId, jobId: job._id, taskType: 'packer_code_all_pouches' }), 0, 'coding tallies cleared')
})
