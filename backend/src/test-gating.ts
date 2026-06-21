import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask } from './services/taskEngine'

const ORG = 'millstory-bangalore'

test('job enters qc_hold and miller_milling remains locked when grain inspection fails', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-gating', isTest: true,
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // qm_grain_inspection has dependsOn: [] — it starts ready with no prerequisites
  const gi = await Task.findOne({ jobId: job._id, taskType: 'qm_grain_inspection' })
  await Task.findByIdAndUpdate(gi!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(gi!._id.toString(), { result: 'fail', moisture: 20 }, 'u1', 'U1')

  const after = await ProductionJob.findById(job._id)
  // miller_milling depends on qm_grain_inspection — it must stay locked after qc_hold
  const millerMilling = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })

  assert.equal(after!.status, 'qc_hold', 'job enters qc_hold when grain inspection fails')
  assert.equal(millerMilling!.status, 'locked', 'miller_milling remains locked after qc_hold')
})
