import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

const ORG = 'millstory-demo'

test('stageJobToStep parks a job at a named step', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Demo Atta', productCategory: 'flour', qty: 50, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'sharbati', createdBy: 'demo',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), 'qm_release_batch_code', 'ready')

  const rel = await Task.findOne({ jobId: job._id, taskType: 'qm_release_batch_code' })
  assert.equal(rel!.get('status'), 'ready', 'target step is ready')
  const earlier = await Task.find({ jobId: job._id, sequence: { $lt: rel!.get('sequence') } })
  assert.ok(earlier.every(t => t.get('status') === 'done'), 'all earlier steps done')
})
