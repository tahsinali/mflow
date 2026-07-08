import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask } from './services/taskEngine'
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

test('milling-only job flips to completed when its last task finishes (no box_and_carton to do it)', async () => {
  await connectDB()
  const orgId = 'co-millonly-complete'
  const job = await ProductionJob.create({ orgId, product: 'Milling: sharbati', productCategory: 'flour',
    qty: 100, unit: 'kg', status: 'pending', shortId: 'MO-2', grainVariety: 'sharbati',
    deliveryDeadline: new Date(Date.now() + 3 * 864e5), productionMode: 'in_house', millingOnly: true, createdBy: 'qa' } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')

  const tasks = await Task.find({ orgId, jobId: job._id })
  assert.equal(tasks.length, millingOnlyWorkflow.length)

  // Pick the terminal task in the dependency chain (#1: the moisture gate — post-run clean is folded
  // into the sieve run card, so the Intermediate Goods QC is now the sieving-track leaf) and mark every
  // other task 'done' directly — mirrors the graph's real end-state without threading every task
  // through completeTask's role/gating machinery, which isn't what this branch is testing.
  const lastType = 'qm_flour_moisture_test'
  const last = tasks.find(t => t.get('taskType') === lastType)!
  await Task.updateMany(
    { orgId, jobId: job._id, taskType: { $ne: lastType } },
    { $set: { status: 'done', completedAt: new Date() } },
  )
  await Task.findByIdAndUpdate(last._id, {
    $set: { status: 'in_progress', assignedTo: 'qa-user', assignedToName: 'QA', startedAt: new Date() },
  })

  let reloaded = await ProductionJob.findById(job._id).lean()
  assert.equal(reloaded?.status, 'pending', 'job still pending before the last task completes')

  await completeTask(String(last._id), {}, 'qa-user', 'QA')

  reloaded = await ProductionJob.findById(job._id).lean()
  assert.equal(reloaded?.status, 'completed', 'milling-only job completes once all its tasks are done')
})
