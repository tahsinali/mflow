import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob, completeTask } from './services/taskEngine'
import { flourWorkflow, outsourcedWorkflow, repackWorkflow } from './workflows/flour'
import { as } from './test/http'

const ORG = 'millstory-bangalore'

// ---- #10: production graph ends at Box & Carton (no dispatch task) across all modes ----

// W4: the QC Gate is now a parallel stop AFTER the Pack card, so the terminal PACKER step (which marks
// the job completed) is packer_box_and_carton even though qm_qc_gate_2 trails it in the array.
test('flour: dispatcher_dispatch removed; the Pack card is the terminal packer step', () => {
  const types = flourWorkflow.map(t => t.taskType)
  assert.ok(!types.includes('dispatcher_dispatch'), 'no dispatch task in flour graph')
  const packer = flourWorkflow.filter(t => t.roleRequired === 'packer').map(t => t.taskType)
  assert.equal(packer[packer.length - 1], 'packer_box_and_carton', 'Pack card is the terminal packer step')
})

test('outsourced + repack: no dispatch task; the Pack card is the terminal packer step', () => {
  for (const [name, wf] of [['outsourced', outsourcedWorkflow], ['repack', repackWorkflow]] as const) {
    assert.ok(!wf.some(t => t.taskType === 'dispatcher_dispatch'), `${name} has no dispatch task`)
    const packer = wf.filter(t => t.roleRequired === 'packer').map(t => t.taskType)
    assert.equal(packer[packer.length - 1], 'packer_box_and_carton', `${name} terminal packer step is the Pack card`)
  }
})

// ---- #1: batch-code track parallelized ----

test('qm_release_batch_code is a root task (parallel to grain inspection)', () => {
  const release = flourWorkflow.find(t => t.taskType === 'qm_release_batch_code')!
  assert.deepEqual(release.dependsOn, [], 'release batch code no longer waits on moisture QC')
})

test('the merged Pack card converges on coding + labels only (parallelized off this job\'s moisture QC)', () => {
  const pack = flourWorkflow.find(t => t.taskType === 'packer_box_and_carton')!
  assert.deepEqual(
    [...pack.dependsOn].sort(),
    ['packer_apply_labels', 'packer_code_all_pouches'].sort(),
    'the Pack card waits on coding + label application only; not this job\'s moisture gate',
  )
})

// ---- #1 (engine): the batch-code root is actionable at job creation ----

test('release batch code is ready immediately on a fresh flour job', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-ws2',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  const release = await Task.findOne({ jobId: job._id, taskType: 'qm_release_batch_code' })
  assert.equal(release!.status, 'ready', 'release batch code starts ready (root, parallel track)')
})

// ---- #1 (engine): fill stays locked until BOTH convergence deps are done, and is now PARALLELIZED
// off this job's own moisture QC — it unlocks on coding + labels alone, before (or without) the
// moisture gate passing, because it draws from the shared intermediate-flour pool (pack-from-stock).

test('fill unlocks after coding + labels complete, independent of this job\'s moisture QC', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    createdBy: 'test-ws2',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')

  const complete = async (taskType: string, data: Record<string, unknown> = {}) => {
    const t = await Task.findOne({ jobId: job._id, taskType })
    await Task.findByIdAndUpdate(t!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
    await completeTask(t!._id.toString(), data, 'u1', 'U1')
  }

  // Finish coding only — fill stays locked (labels still pending).
  await complete('packer_code_all_pouches')
  let fill = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' })
  assert.equal(fill!.status, 'locked', 'fill stays locked with only coding done')

  // Apply labels (a non-printed-pouch job includes the stickering step) — fill unlocks immediately,
  // WITHOUT waiting on this job's moisture QC (still pending/untouched at this point).
  await complete('packer_apply_labels')
  fill = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' })
  assert.equal(fill!.status, 'ready', 'fill unlocks on coding + labels alone, ahead of the moisture gate')

  const moisture = await Task.findOne({ jobId: job._id, taskType: 'qm_flour_moisture_test' })
  assert.notEqual(moisture!.status, 'done', 'moisture QC is still untouched — fill did not wait on it')
})

// ---- repack safety: fill converges on coding alone (no moisture task to wait on) ----

test('repack fill unlocks after coding + labels (missing moisture dep dropped at wiring)', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Loose Spice', productCategory: 'spice', qty: 10, unit: 'kg',
    productionMode: 'repack', deliveryDeadline: new Date(Date.now() + 7 * 864e5),
    createdBy: 'test-ws2',
  })
  await createTasksForJob(job._id.toString(), ORG, 'spice')
  // No qm_flour_moisture_test task exists in repack.
  assert.equal(await Task.countDocuments({ jobId: job._id, taskType: 'qm_flour_moisture_test' }), 0)

  const complete = async (taskType: string, data: Record<string, unknown> = {}) => {
    const t = await Task.findOne({ jobId: job._id, taskType })
    await Task.findByIdAndUpdate(t!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
    await completeTask(t!._id.toString(), data, 'u1', 'U1')
  }
  // Repack also includes the stickering step (no BOM → treated as non-printed). Fill converges on
  // coding + labels; the absent moisture gate was dropped at wiring (countDocuments asserted above).
  await complete('packer_code_all_pouches')
  let fill = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' })
  assert.equal(fill!.status, 'locked', 'fill still waits on label application')
  await complete('packer_apply_labels')
  fill = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' })
  assert.equal(fill!.status, 'ready', 'repack fill unlocks after coding + labels (no moisture)')
})

// ---- #10 + #2: Box & Carton sets terminal status, making the job challan-eligible ----

test('completing Box & Carton marks the job completed and challan-eligible', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    clientGstin: '29AAAAA0000A1Z5', clientName: 'Acme', createdBy: 'test-ws2',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  const bc = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' })
  await Task.findByIdAndUpdate(bc!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(bc!._id.toString(), {}, 'u1', 'U1')

  const after = await ProductionJob.findById(job._id)
  assert.equal(after!.status, 'completed', 'Box & Carton completion sets job.status = completed')

  const res = await as({ roles: ['ops_manager'], orgId: ORG }).get('/api/challans/eligible')
  assert.equal(res.status, 200)
  const ids = (res.body as Array<{ _id: string }>).map(j => j._id)
  assert.ok(ids.includes(job._id.toString()), 'completed job appears in challan eligibility')
})
