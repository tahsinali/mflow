import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { reopenMergedRun } from './services/taskEngine'

// A merged reopen must fan out to exactly the members of THIS run — identified by recorded run
// membership (completionData.leadJobId), NOT by variety — and must skip members whose job has already
// shipped/closed. Regression it guards: two same-variety runs in the reopen window collapsed together,
// so reopening one silently reopened (or failed on) unrelated jobs from the other run.
const ORG = 'millstory-bangalore'
const VARIETY = 'reopen-scope-test-variety'
const TAG = 'test-merged-reopen'
const TASK_TYPE = 'siever_clean_sieve_post_run' // terminal (no downstream) → only the job-status guard protects it
const UID = 'siever-uid'

async function makeJob(label: string, jobStatus: 'in_progress' | 'dispatched' | 'completed') {
  return ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY, createdBy: TAG, status: jobStatus,
  })
}
// `leadJobId` set → a follower of that run; omitted → a run's own lead task.
async function makeTask(jobId: any, leadJobId?: any) {
  return Task.create({
    orgId: ORG, jobId, taskType: TASK_TYPE, roleRequired: 'siever', sequence: 17, status: 'done',
    assignedTo: UID, assignedToName: 'Siever', completedAt: new Date(),
    completionData: leadJobId ? { merged: true, leadJobId: String(leadJobId) } : {},
  })
}

const statusOf = async (id: any) => (await Task.findById(id))!.get('status')

test('reopenMergedRun reopens only THIS run’s active members', async () => {
  await connectDB()
  const stale = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  await Task.deleteMany({ jobId: { $in: stale.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })

  // Run 1: lead + two followers (one active, one dispatched).
  const lead1Job = await makeJob('run1-lead', 'in_progress')
  const lead1 = await makeTask(lead1Job._id)
  const f1ActiveJob = await makeJob('run1-active-follower', 'in_progress')
  const f1Active = await makeTask(f1ActiveJob._id, lead1Job._id)
  const f1ShippedJob = await makeJob('run1-dispatched-follower', 'dispatched')
  const f1Shipped = await makeTask(f1ShippedJob._id, lead1Job._id)

  // Run 2: a DIFFERENT run, SAME variety — must be untouched.
  const lead2Job = await makeJob('run2-lead', 'in_progress')
  const lead2 = await makeTask(lead2Job._id)
  const f2Job = await makeJob('run2-follower', 'in_progress')
  const f2 = await makeTask(f2Job._id, lead2Job._id)

  await reopenMergedRun(String(lead1._id), UID, ['siever'])

  assert.equal(await statusOf(lead1._id), 'in_progress', 'run1 lead reopened')
  assert.equal(await statusOf(f1Active._id), 'in_progress', 'run1 active follower reopened')
  assert.equal(await statusOf(f1Shipped._id), 'done', 'run1 dispatched follower NOT reopened')
  assert.equal(await statusOf(lead2._id), 'done', 'run2 lead untouched (different run)')
  assert.equal(await statusOf(f2._id), 'done', 'run2 follower untouched (different run)')

  const allJobs = [lead1Job, f1ActiveJob, f1ShippedJob, lead2Job, f2Job]
  await Task.deleteMany({ jobId: { $in: allJobs.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
})

// Reopening from a FOLLOWER task (not the lead) must still reopen the whole run, including the lead.
test('reopenMergedRun works when invoked from a follower', async () => {
  await connectDB()
  const stale = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  await Task.deleteMany({ jobId: { $in: stale.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })

  const leadJob = await makeJob('lead', 'in_progress')
  const lead = await makeTask(leadJob._id)
  const follJob = await makeJob('follower', 'in_progress')
  const follower = await makeTask(follJob._id, leadJob._id)

  await reopenMergedRun(String(follower._id), UID, ['siever']) // invoked from the follower

  assert.equal(await statusOf(follower._id), 'in_progress', 'clicked follower reopened')
  assert.equal(await statusOf(lead._id), 'in_progress', 'run lead reopened via membership')

  await Task.deleteMany({ jobId: { $in: [leadJob._id, follJob._id] } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
})
