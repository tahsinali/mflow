import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { reopenMergedRun } from './services/taskEngine'

// A merged reopen must NOT fan out to jobs whose production is already finished (dispatched/completed).
// The post-run clean is terminal (no downstream task), so reopenOneTask's dependent-guard can't stop it
// — the sibling-job status filter is what protects already-shipped orders. (Regression: a reopen once
// reopened the clean step for dozens of dispatched jobs.)
const ORG = 'millstory-bangalore'
const VARIETY = 'reopen-scope-test-variety'
const TAG = 'test-merged-reopen'
const TASK_TYPE = 'siever_clean_sieve_post_run'
const UID = 'siever-uid'

async function member(label: string, jobStatus: 'in_progress' | 'dispatched' | 'completed') {
  const job = await ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY, createdBy: TAG, status: jobStatus,
  })
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: TASK_TYPE, roleRequired: 'siever', sequence: 17, status: 'done',
    assignedTo: UID, assignedToName: 'Siever', completedAt: new Date(),
  })
  return { job, task }
}

const statusOf = async (id: any) => (await Task.findById(id))!.get('status')

test('reopenMergedRun scopes the fan-out to active jobs (skips dispatched/completed)', async () => {
  await connectDB()
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  await Task.deleteMany({ jobId: { $in: jobs.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })

  const lead = await member('lead', 'in_progress')      // active lead
  const active = await member('active-sibling', 'in_progress')
  const dispatched = await member('dispatched-sibling', 'dispatched')
  const completed = await member('completed-sibling', 'completed')

  await reopenMergedRun(String(lead.task._id), UID, ['siever'])

  assert.equal(await statusOf(lead.task._id), 'in_progress', 'lead reopened')
  assert.equal(await statusOf(active.task._id), 'in_progress', 'active sibling reopened')
  assert.equal(await statusOf(dispatched.task._id), 'done', 'dispatched sibling NOT reopened')
  assert.equal(await statusOf(completed.task._id), 'done', 'completed sibling NOT reopened')

  await Task.deleteMany({ jobId: { $in: [lead, active, dispatched, completed].map(m => m.job._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
})
