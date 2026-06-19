import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { completeMergedRun } from './services/taskEngine'

// completeMergedRun must sweep only the sibling jobs the operator actually saw on the card
// (the snapshot passed from the frontend's VarietyRun.tasks). A same-variety PO that becomes
// actionable AFTER the card was built — i.e. not in the snapshot — must be left for its own
// future run, never silently swept into a completion the operator never reviewed.
const ORG = 'millstory-bangalore'
const VARIETY = 'snapshot-test-variety'
const TAG = 'test-merged-snapshot'
const TASK_TYPE = 'siever_clean_sieve_post_run' // consolidatable, no completion side-effects

async function makeMember(label: string, status: 'in_progress' | 'ready') {
  const job = await ProductionJob.create({
    orgId: ORG, product: `${VARIETY} (${label})`, productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 2 * 864e5), grainVariety: VARIETY, createdBy: TAG, isTest: true,
  })
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: TASK_TYPE, roleRequired: 'siever', sequence: 1, status,
    ...(status === 'in_progress' ? { assignedTo: 'u1', assignedToName: 'U1', startedAt: new Date() } : {}),
  })
  return { job, task }
}

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  await Task.deleteMany({ jobId: { $in: jobs.map(j => j._id) } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
}

const statusOf = async (id: any) => (await Task.findById(id))!.get('status')

async function main() {
  await connectDB()
  await cleanup() // clear any leftovers from a failed prior run

  // --- Snapshot scoping: only displayed siblings are swept. ---
  const lead = await makeMember('lead', 'in_progress')
  const shown = await makeMember('shown sibling', 'ready')
  const lateArrival = await makeMember('late arrival (not on card)', 'ready')

  // Operator saw lead + shown; the late arrival landed after the card was built.
  await completeMergedRun(lead.task._id.toString(), {}, 'u1', 'U1', [
    String(lead.job._id), String(shown.job._id),
  ])

  assert.equal(await statusOf(lead.task._id), 'done', 'lead completes')
  assert.equal(await statusOf(shown.task._id), 'done', 'sibling on the card is swept')
  assert.equal(await statusOf(lateArrival.task._id), 'ready', 'late arrival NOT on the card is left for its own run')

  await cleanup()

  // --- Backward compatibility: no snapshot -> legacy broad same-variety sweep. ---
  const lead2 = await makeMember('lead2', 'in_progress')
  const sib2 = await makeMember('sib2', 'ready')
  await completeMergedRun(lead2.task._id.toString(), {}, 'u1', 'U1')
  assert.equal(await statusOf(lead2.task._id), 'done', 'lead2 completes')
  assert.equal(await statusOf(sib2.task._id), 'done', 'without a snapshot, all actionable same-variety siblings still sweep')

  await cleanup()
  console.log('test-merged-snapshot: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
