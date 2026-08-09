import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { createTasksForJob, completeTask, releaseHeldJob } from './services/taskEngine'

const ORG = 'millstory-bangalore'

// Grain inspection / milling are no longer part of a NEW in-house job's task graph (production is
// plan-driven — see workflows/flour.ts packingOnlyWorkflow); they still exist for `millingOnly`
// (make-to-stock) jobs, which is how this test exercises the qm_grain_inspection → miller_milling
// gate/hold mechanism generically (the mechanism itself is unchanged and still used by in-flight jobs).
async function makeHeldJob(shortId: string) {
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    shortId, createdBy: 'test-gating', millingOnly: true,
  } as any)
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  const gi = await Task.findOne({ jobId: job._id, taskType: 'qm_grain_inspection' })
  await Task.findByIdAndUpdate(gi!._id, { status: 'in_progress', assignedTo: 'u1', startedAt: new Date() })
  await completeTask(gi!._id.toString(), { result: 'fail', moisture: 20 }, 'u1', 'U1')
  return { job, gateTaskId: gi!._id.toString() }
}

test('job enters qc_hold and miller_milling remains locked when grain inspection fails', async () => {
  await connectDB()
  const { job } = await makeHeldJob('SH-T1')

  const after = await ProductionJob.findById(job._id)
  // miller_milling depends on qm_grain_inspection — it must stay locked after qc_hold
  const millerMilling = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })

  assert.equal(after!.status, 'qc_hold', 'job enters qc_hold when grain inspection fails')
  assert.equal(millerMilling!.status, 'locked', 'miller_milling remains locked after qc_hold')
})

test('a failed quality gate emits a critical qc_hold alarm carrying the shortId', async () => {
  await connectDB()
  const { job } = await makeHeldJob('SH-T2')

  const flag = await SystemFlag.findOne({ orgId: ORG, type: 'qc_hold', 'payload.jobId': String(job._id) })
  assert.ok(flag, 'qc_hold flag emitted')
  assert.equal(flag!.get('severity'), 'critical')
  assert.equal(flag!.get('status'), 'open')
  assert.equal((flag!.get('payload') as any).shortId, 'SH-T2')
  assert.ok((flag!.get('message') as string).includes('SH-T2'), 'alarm message names the job')
  assert.ok((flag!.get('audience') as string[]).includes('quality_manager'))
})

test('releaseHeldJob re-opens the failed gate for re-inspection and resumes the job', async () => {
  await connectDB()
  const { job, gateTaskId } = await makeHeldJob('SH-T3')

  await releaseHeldJob(job._id.toString(), ORG, 'mgr')

  const after = await ProductionJob.findById(job._id)
  const gate = await Task.findById(gateTaskId)
  assert.equal(after!.status, 'in_progress', 'job returns to the flow')
  assert.equal(after!.get('holdReason'), undefined, 'hold fields cleared')
  assert.equal(after!.get('heldByTask'), undefined)
  assert.equal(gate!.status, 'ready', 'failed gate is re-openable for a fresh re-inspection')
  assert.equal(gate!.get('assignedTo'), undefined, 'owner cleared so any quality owner can re-test')
  assert.ok(!(gate!.get('completionData') as any)?.result, 'prior fail result wiped')

  // The standing alarm is cleared once the hold is actioned.
  const openFlag = await SystemFlag.findOne({ orgId: ORG, type: 'qc_hold', 'payload.jobId': String(job._id), status: 'open' })
  assert.equal(openFlag, null, 'qc_hold alarm resolved on release')

  // A passing re-inspection now flows forward and unlocks the next step.
  await Task.findByIdAndUpdate(gateTaskId, { status: 'in_progress', assignedTo: 'u2', startedAt: new Date() })
  await completeTask(gateTaskId, { result: 'pass', moisture: 12 }, 'u2', 'U2')
  const millerMilling = await Task.findOne({ jobId: job._id, taskType: 'miller_milling' })
  assert.equal(millerMilling!.status, 'ready', 'a passing re-test unlocks the downstream step')
})

test('releaseHeldJob rejects a job that is not held', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'ragi',
    shortId: 'SH-T4', createdBy: 'test-gating',
  })
  await assert.rejects(() => releaseHeldJob(job._id.toString(), ORG, 'mgr'), /Job not held/)
})
