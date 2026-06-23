import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

const ORG = 'millstory-demo'

// WS-3 #6: QM enters packing date + shelf life (days); expiry is DERIVED (packingDate + shelfLifeDays),
// not entered. The release-batch-code completion handler must persist packingDate + shelfLifeDays and
// compute expiryDate authoritatively on the job (in UTC).
test('qm_release_batch_code derives expiry from packing date + shelf life', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'WS3 Atta', productCategory: 'flour', qty: 50, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'sharbati', createdBy: 'demo',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), 'qm_release_batch_code', 'ready')

  const rel = await Task.findOneAndUpdate(
    { jobId: job._id, taskType: 'qm_release_batch_code' },
    { status: 'in_progress', assignedTo: 'qm-uid', assignedToName: 'QM Name' },
    { new: true },
  )
  assert.ok(rel, 'release task exists')

  await completeTask(String(rel!._id), {
    batchCode: 'WS3-260623',
    packingDate: '2026-06-25',
    shelfLifeDays: 90,
    mrp: 199,
    method: 'release_batch_code',
  }, 'qm-uid', 'QM Name')

  const saved = await ProductionJob.findById(job._id)
  assert.equal(saved!.get('batchCode'), 'WS3-260623', 'batch code persisted')
  assert.equal(saved!.get('mrp'), 199, 'MRP persisted')
  assert.equal(saved!.get('shelfLifeDays'), 90, 'shelf life (days) persisted')

  const packing = saved!.get('packingDate') as Date
  assert.ok(packing instanceof Date, 'packing date persisted')
  assert.equal(packing.toISOString().slice(0, 10), '2026-06-25', 'packing date matches entry')

  // Expiry derived server-side in UTC: 2026-06-25 + 90 days = 2026-09-23.
  const expiry = saved!.get('expiryDate') as Date
  assert.ok(expiry instanceof Date, 'expiry derived')
  assert.equal(expiry.toISOString().slice(0, 10), '2026-09-23', 'expiry = packing + shelfLifeDays')
})
