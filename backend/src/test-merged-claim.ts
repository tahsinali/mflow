import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { startMergedRun, releaseMergedRun } from './services/taskEngine'

// Starting a consolidated run must claim the WHOLE run (lead + near-horizon siblings) for one
// worker, so a second miller/siever (or the next shift) stops seeing it — and releasing must hand
// the whole run back. A same-variety job NOT on the operator's card (snapshot) is left untouched,
// available to anyone.
const ORG = 'millstory-bangalore'
const VARIETY = 'merged-claim-test-variety'
const TAG = 'test-merged-claim'
const TASK_TYPE = 'siever_clean_sieve_post_run' // consolidatable, no completion side-effects

async function makeMember(label: string) {
  const job = await ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY, createdBy: TAG,
  })
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: TASK_TYPE, roleRequired: 'siever', sequence: 1, status: 'ready',
  })
  return { job, task }
}

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  await Task.deleteMany({ jobId: { $in: jobs.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
}

const taskOf = async (id: any) => (await Task.findById(id))!

test('startMergedRun claims lead + snapshot siblings for one worker; releaseMergedRun frees them', async () => {
  await connectDB()
  await cleanup()

  const lead = await makeMember('lead')
  const shown = await makeMember('shown sibling')
  const lateArrival = await makeMember('late arrival (not on card)')

  // Worker u1 starts the run; the card showed lead + shown only.
  await startMergedRun(lead.task._id.toString(), 'u1', 'U1', ORG, [
    String(lead.job._id), String(shown.job._id),
  ])

  const leadT = await taskOf(lead.task._id)
  const shownT = await taskOf(shown.task._id)
  const lateT = await taskOf(lateArrival.task._id)
  assert.equal(leadT.get('status'), 'in_progress', 'lead is claimed')
  assert.equal(leadT.get('assignedTo'), 'u1', 'lead assigned to u1')
  assert.equal(shownT.get('status'), 'in_progress', 'shown sibling is claimed (hidden from peers)')
  assert.equal(shownT.get('assignedTo'), 'u1', 'shown sibling assigned to u1')
  assert.equal(lateT.get('status'), 'ready', 'late arrival NOT on the card stays available')
  assert.equal(lateT.get('assignedTo'), undefined, 'late arrival unclaimed')

  // A second worker can't steal an already-claimed sibling: claiming guards on status:ready.
  await startMergedRun(lead.task._id.toString(), 'u2', 'U2', ORG, [String(shown.job._id)]).catch(() => {})
  assert.equal((await taskOf(shown.task._id)).get('assignedTo'), 'u1', 'sibling stays with u1')

  // u1 releases the run: lead + claimed siblings go back to ready, unassigned.
  await releaseMergedRun(lead.task._id.toString(), 'u1', ORG)
  const leadR = await taskOf(lead.task._id)
  const shownR = await taskOf(shown.task._id)
  assert.equal(leadR.get('status'), 'ready', 'lead released')
  assert.equal(leadR.get('assignedTo'), undefined, 'lead unassigned')
  assert.equal(shownR.get('status'), 'ready', 'sibling released')
  assert.equal(shownR.get('assignedTo'), undefined, 'sibling unassigned')

  // A non-owner cannot release the run.
  await startMergedRun(lead.task._id.toString(), 'u1', 'U1', ORG, [String(lead.job._id)])
  await assert.rejects(releaseMergedRun(lead.task._id.toString(), 'u2', ORG), /Not assigned to you/)

  await cleanup()
})
