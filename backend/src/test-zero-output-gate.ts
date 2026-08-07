import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import MillRun from './models/MillRun'
import SubLot from './models/SubLot'
import PackTally from './models/PackTally'
import User from './models/User'
import { as, makeJob, makeTask } from './test/http'

// The zero-output gate: an output-producing task can't be completed with nothing recorded (stalled
// station), but partial/non-zero output completes, and non-producing task types are never gated.
// The gate lives in the /complete route, so these drive it through the HTTP layer.

async function producingTask(orgId: string, taskType: string, role: string, uid: string) {
  const job = await makeJob(orgId)
  const task = await makeTask(orgId, { jobId: job._id, taskType, roleRequired: role, status: 'in_progress', assignedTo: uid })
  return { job, task }
}

test('miller_milling with NO recorded output is 409 task_blocked_zero_output', async () => {
  await connectDB()
  const orgId = 'zo-mill-0'
  const { task } = await producingTask(orgId, 'miller_milling', 'miller', 'm1')
  const res = await as({ roles: ['miller'], orgId, uid: 'm1' }).post(`/api/tasks/${task._id}/complete`)
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_zero_output')
})

test('miller_milling WITH a logged hopper load is not zero-output blocked', async () => {
  await connectDB()
  const orgId = 'zo-mill-1'
  const { job, task } = await producingTask(orgId, 'miller_milling', 'miller', 'm2')
  await MillRun.create({ orgId, jobId: job._id, equipmentId: job._id, millNumber: 1, createdBy: 'qa', status: 'running', hopperLoads: [{ kg: 300, at: new Date() }] })
  const res = await as({ roles: ['miller'], orgId, uid: 'm2' }).post(`/api/tasks/${task._id}/complete`)
  assert.notEqual(res.body?.error, 'task_blocked_zero_output')
})

test('siever_sieve_run with no sub-lots is blocked; with a sub-lot it passes', async () => {
  await connectDB()
  const orgId = 'zo-sieve'
  const { job: j0, task: t0 } = await producingTask(orgId, 'siever_sieve_run', 'siever', 's1')
  const blocked = await as({ roles: ['siever'], orgId, uid: 's1' }).post(`/api/tasks/${t0._id}/complete`)
  assert.equal(blocked.body.error, 'task_blocked_zero_output')

  const { job: j1, task: t1 } = await producingTask(orgId, 'siever_sieve_run', 'siever', 's2')
  await SubLot.create({ orgId, jobId: j1._id, index: 0, quality: 'normal', createdBy: 'qa', kg: 120 })
  const ok = await as({ roles: ['siever'], orgId, uid: 's2' }).post(`/api/tasks/${t1._id}/complete`)
  assert.notEqual(ok.body?.error, 'task_blocked_zero_output')
})

test('packer_code_all_pouches with zero tallies is blocked; with a tally it passes', async () => {
  await connectDB()
  const orgId = 'zo-code'
  // Packers are skill-gated ahead of the zero-output gate — grant batch_coding so we test the right gate.
  for (const uid of ['p1', 'p2']) {
    await User.create({ orgId, firebaseUid: uid, email: `${uid}-${orgId}@x.in`, displayName: uid, roles: ['packer'], skills: ['batch_coding'] as never })
  }
  const { task: t0 } = await producingTask(orgId, 'packer_code_all_pouches', 'packer', 'p1')
  const blocked = await as({ roles: ['packer'], orgId, uid: 'p1' }).post(`/api/tasks/${t0._id}/complete`)
  assert.equal(blocked.body.error, 'task_blocked_zero_output')

  const { job: j1, task: t1 } = await producingTask(orgId, 'packer_code_all_pouches', 'packer', 'p2')
  await PackTally.create({ orgId, jobId: j1._id, taskType: 'packer_code_all_pouches', count: 50, addedBy: 'p2' })
  const ok = await as({ roles: ['packer'], orgId, uid: 'p2' }).post(`/api/tasks/${t1._id}/complete`)
  assert.notEqual(ok.body?.error, 'task_blocked_zero_output')
})

test('a non-producing QC gate completes with zero units (never zero-output blocked)', async () => {
  await connectDB()
  const orgId = 'zo-qc'
  const { task } = await producingTask(orgId, 'qm_qc_gate_2', 'quality_manager', 'q1')
  const res = await as({ roles: ['quality_manager'], orgId, uid: 'q1' }).post(`/api/tasks/${task._id}/complete`)
  assert.notEqual(res.body?.error, 'task_blocked_zero_output')
})
