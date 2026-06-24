import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import MillRun from './models/MillRun'
import { completeMergedRun } from './services/taskEngine'

// A consolidated milling run mills the WHOLE pool under the lead's mill-runs. completeMergedRun must
// split that actual milled total across the pooled jobs PRO-RATA by ordered qty — each job records
// its own milledTotalKg, instead of the lead eating the entire pool (which left siblings at 0).
const ORG = 'millstory-bangalore'
const VARIETY = 'apportion-test-variety'
const TAG = 'test-merged-milling-apportion'

async function makeJob(label: string, qty: number, status: 'in_progress' | 'ready') {
  const job = await ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY,
    productionMode: 'in_house', createdBy: TAG, isTest: true,
  })
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 1, status,
    ...(status === 'in_progress' ? { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() } : {}),
  })
  return { job, task }
}

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  const ids = jobs.map(j => j._id)
  await Task.deleteMany({ jobId: { $in: ids } })
  await MillRun.deleteMany({ jobId: { $in: ids } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
}

test('completeMergedRun: milling total apportioned pro-rata across pooled jobs by qty', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeJob('lead', 300, 'in_progress')   // 30% of the pool
  const sib = await makeJob('sibling', 700, 'ready')        // 70% of the pool

  // The miller logged the whole 1000 kg pooled milling under the lead's (done) mill-run.
  await MillRun.create({
    orgId: ORG, jobId: lead.job._id, equipmentId: lead.job._id, millNumber: 1,
    status: 'done', hopperLoads: [{ sacks: 20, kgPerSack: 50, kg: 1000 }], createdBy: TAG,
  })

  await completeMergedRun(lead.task._id.toString(), { milledTotalKg: 1000, method: 'milling_host' }, 'u1', 'U1', [
    String(lead.job._id), String(sib.job._id),
  ])

  const leadJob = await ProductionJob.findById(lead.job._id)
  const sibJob = await ProductionJob.findById(sib.job._id)
  assert.equal(leadJob!.get('milledTotalKg'), 300, 'lead records its 30% share, not the whole pool')
  assert.equal(sibJob!.get('milledTotalKg'), 700, 'sibling records its 70% share (was 0 before pro-rata)')
  assert.equal(
    (leadJob!.get('milledTotalKg') as number) + (sibJob!.get('milledTotalKg') as number), 1000,
    'shares sum exactly to the milled total',
  )

  await cleanup()
})
