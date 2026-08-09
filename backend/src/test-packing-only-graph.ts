import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

const ORG = 'millstory-bangalore'

// Production (grain inspection / milling / trial PSD / sieving / moisture QC) is now plan-driven —
// a manager's daily Mill Plan spawns job-less flour lots outside the job/task graph. A NEW in-house
// flour job must therefore NOT spawn any of the old production tasks; it starts straight at batch-code
// release and runs the packing line only.
test('new in-house flour job is packing-only: no production tasks, packing tasks present', async () => {
  await connectDB()
  const orgId = 'co-packing-only'
  const job = await ProductionJob.create({
    orgId, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    productionMode: 'in_house', createdBy: 'test-packing-only',
  } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  const types = (await Task.find({ orgId, jobId: job._id }).lean()).map(t => t.taskType)

  for (const gone of ['qm_grain_inspection', 'miller_milling', 'qm_trial_psd_check', 'siever_sieve_run', 'qm_flour_moisture_test']) {
    assert.ok(!types.includes(gone), `new flour job must not spawn ${gone}`)
  }
  assert.ok(types.includes('packer_box_and_carton'), 'packing task missing')
  assert.ok(types.includes('qm_release_batch_code'), 'batch-code task missing')

  // qm_release_batch_code is the graph's root and should be ready immediately.
  const release = await Task.findOne({ orgId, jobId: job._id, taskType: 'qm_release_batch_code' })
  assert.equal(release!.get('status'), 'ready', 'release batch code starts ready (root task)')
})
