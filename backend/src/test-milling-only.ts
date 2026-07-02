import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { millingOnlyWorkflow } from './workflows/flour'

test('millingOnlyWorkflow is milling+sieving only, no packing/dispatch', () => {
  assert.ok(millingOnlyWorkflow.length > 0)
  assert.ok(millingOnlyWorkflow.every(t => t.stage === 'milling' || t.stage === 'sieving'),
    'no packing/dispatch stages')
  assert.ok(millingOnlyWorkflow.some(t => t.taskType === 'miller_milling'))
  assert.ok(millingOnlyWorkflow.some(t => t.taskType === 'siever_sieve_run'))
  assert.ok(!millingOnlyWorkflow.some(t => t.taskType === 'packer_fill_pouches'), 'no fill step')
})

test('createTasksForJob on a millingOnly job creates only milling/sieving tasks', async () => {
  await connectDB()
  const orgId = 'co-millonly'
  const job = await ProductionJob.create({ orgId, product: 'Milling: sharbati', productCategory: 'flour',
    qty: 100, unit: 'kg', status: 'pending', shortId: 'MO-1', grainVariety: 'sharbati',
    deliveryDeadline: new Date(Date.now() + 3 * 864e5), productionMode: 'in_house', millingOnly: true, createdBy: 'qa' } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  const types = (await Task.find({ orgId, jobId: job._id }).lean()).map(t => t.taskType)
  assert.ok(types.includes('miller_milling'))
  assert.ok(types.includes('siever_sieve_run'))
  assert.ok(!types.includes('packer_fill_pouches'), 'milling-only job has no fill task')
  assert.ok(!types.includes('packer_box_and_carton'), 'no carton task')
})
