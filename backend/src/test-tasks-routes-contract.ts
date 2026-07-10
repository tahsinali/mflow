import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Task from './models/Task'
import User from './models/User'
import { anon, as, makeTask, makeJob } from './test/http'

// L2 route-contract tests for the task-engine routes — strategy-doc risk #1. The 28-task workflow
// hands off via atomic findOneAndUpdate; these lock the boundary invariants the floor depends on:
// role gating on BOTH start and complete, multi-tenant isolation, the legal/illegal state machine,
// and the concurrent-claim race (two operators, one task, exactly one winner).

const ORG_A = 'org-a'
const ORG_B = 'org-b'
const millerA = { roles: ['miller'], orgId: ORG_A, uid: 'miller-a' }
const packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a' }
const supervisorA = { roles: ['supervisor'], orgId: ORG_A, uid: 'supervisor-a' }

beforeAll(async () => {
  await connectDB()
})

describe('task routes — auth & multi-tenant isolation', () => {
  it('rejects unauthenticated start with 401', async () => {
    const t = await makeTask(ORG_A)
    const res = await anon().post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(401)
  })

  it('org A cannot start a task owned by org B (404, not 403)', async () => {
    const tB = await makeTask(ORG_B)
    const res = await as(millerA).post(`/api/tasks/${tB._id}/start`)
    expect(res.status).toBe(404) // scoped findOne misses → "Task not found", no role leak
    const reloaded = await Task.findById(tB._id).lean()
    expect(reloaded!.status).toBe('ready') // untouched
  })

  it('org A cannot read org B job tasks via /job/:jobId (tenant-scoped)', async () => {
    const jobId = new mongoose.Types.ObjectId()
    await makeTask(ORG_B, { jobId })
    const res = await as(millerA).get(`/api/tasks/job/${jobId}`)
    expect(res.status).toBe(200)
    expect(res.body).toHaveLength(0)
  })
})

describe('task routes — role gating on start AND complete', () => {
  it('rejects start by a role that does not own the task (403)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller' })
    const res = await as(packerA).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('ready') // not started
  })

  it('rejects complete by a wrong role even when the task is in progress (403)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-a' })
    const res = await as(packerA).post(`/api/tasks/${t._id}/complete`)
    expect(res.status).toBe(403)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('in_progress') // not completed by the wrong role
  })

  it('lets a supervisor claim a legacy dispatcher_dispatch task (dispatch is supervisor/manager after role retirement)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' })
    const res = await as(supervisorA).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
  })

  it('no longer lets a packer claim a dispatcher_dispatch task (dispatch off packers)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' })
    const res = await as(packerA).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
  })
})

describe('task routes — state machine (legal/illegal transitions)', () => {
  it('starts a ready task and assigns it to the caller', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller' })
    const res = await as(millerA).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('in_progress')
    expect(reloaded!.assignedTo).toBe('miller-a')
  })

  it('refuses to start a locked task (illegal transition)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller', status: 'locked' })
    const res = await as(millerA).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(400)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('locked')
  })

  it('refuses to complete a task that is not in progress (illegal transition)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller', status: 'ready' })
    const res = await as(millerA).post(`/api/tasks/${t._id}/complete`)
    expect(res.status).toBe(400)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('ready')
  })
})

describe('task routes — /my surfaces the job poNumber (#15 contract guard)', () => {
  it('returns the originating PO number on the populated job', async () => {
    const job = await makeJob(ORG_A, { poNumber: 'PO-TEST-1' })
    await makeTask(ORG_A, { jobId: job._id, roleRequired: 'miller', status: 'ready' })
    const res = await as(millerA).get('/api/tasks/my')
    expect(res.status).toBe(200)
    const t = res.body.find((x: any) => String(x.jobId?._id) === String(job._id))
    expect(t?.jobId?.poNumber).toBe('PO-TEST-1')
  })
})

describe('task routes — /my hides in-progress tasks another worker started', () => {
  it('shows ready + my own in-progress, but not a peer’s claimed in-progress task', async () => {
    const ready = await makeTask(ORG_A, { roleRequired: 'miller', status: 'ready' })
    const mine = await makeTask(ORG_A, { roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-a' })
    const peers = await makeTask(ORG_A, { roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-other' })
    const res = await as(millerA).get('/api/tasks/my')
    expect(res.status).toBe(200)
    const ids = res.body.map((x: any) => String(x._id))
    expect(ids).toContain(String(ready._id))   // unclaimed ready → visible to all role-holders
    expect(ids).toContain(String(mine._id))    // my own in-progress → visible to me
    expect(ids).not.toContain(String(peers._id)) // peer’s in-progress → hidden from me
  })
})

describe('task routes — release returns a task to the pool (owner-only)', () => {
  it('the owner releases an in-progress task back to ready/unassigned', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-a', assignedToName: 'Miller A' })
    const res = await as(millerA).post(`/api/tasks/${t._id}/release`)
    expect(res.status).toBe(200)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('ready')
    expect(reloaded!.assignedTo).toBeUndefined()
    expect(reloaded!.releasedAt).toBeTruthy()
  })

  it('a peer cannot release a task they do not own (400)', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller', status: 'in_progress', assignedTo: 'miller-a' })
    const millerA2 = { roles: ['miller'], orgId: ORG_A, uid: 'miller-a2' }
    const res = await as(millerA2).post(`/api/tasks/${t._id}/release`)
    expect(res.status).toBe(400)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('in_progress') // unchanged — still the owner's
  })
})

describe('task routes — concurrent claim is atomic (one winner)', () => {
  it('two operators racing to start the same ready task: exactly one succeeds', async () => {
    const t = await makeTask(ORG_A, { roleRequired: 'miller' })
    const millerA2 = { roles: ['miller'], orgId: ORG_A, uid: 'miller-a2' }
    const [r1, r2] = await Promise.all([
      as(millerA).post(`/api/tasks/${t._id}/start`),
      as(millerA2).post(`/api/tasks/${t._id}/start`),
    ])
    const codes = [r1.status, r2.status].sort()
    expect(codes).toEqual([200, 400]) // one claim wins, the other is rejected
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('in_progress')
    expect(['miller-a', 'miller-a2']).toContain(reloaded!.assignedTo) // a single, consistent owner
  })
})

describe('All Tasks — manager assign / release', () => {
  const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
  const omA = { roles: ['ops_manager'], orgId: ORG_A, uid: 'om-a' }

  it('non-manager cannot list all tasks (403)', async () => {
    const res = await as(millerA).get('/api/tasks/all')
    expect(res.status).toBe(403)
  })

  it('manager assigns a ready task to a worker → in-progress + that worker', async () => {
    await User.create({ orgId: ORG_A, firebaseUid: 'worker-assign', email: 'wa@x.com', displayName: 'Worker Assign', roles: ['miller'] })
    const t = await makeTask(ORG_A) // ready, roleRequired miller
    const res = await as(pmA).post(`/api/tasks/${t._id}/assign`).send({ uid: 'worker-assign' })
    expect(res.status).toBe(200)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('in_progress')
    expect(reloaded!.assignedTo).toBe('worker-assign')
    expect(reloaded!.assignedToName).toBe('Worker Assign')
  })

  it('assigning an already-claimed task returns 409', async () => {
    await User.create({ orgId: ORG_A, firebaseUid: 'worker-2', email: 'w2@x.com', displayName: 'Worker Two', roles: ['miller'] })
    const t = await makeTask(ORG_A, { status: 'in_progress', assignedTo: 'someone', assignedToName: 'Someone' })
    const res = await as(pmA).post(`/api/tasks/${t._id}/assign`).send({ uid: 'worker-2' })
    expect(res.status).toBe(409)
  })

  it('manager force-releases ANY in-progress task back to ready (not scoped to owner)', async () => {
    const t = await makeTask(ORG_A, { status: 'in_progress', assignedTo: 'somebody-else', assignedToName: 'Somebody' })
    const res = await as(omA).post(`/api/tasks/${t._id}/force-release`)
    expect(res.status).toBe(200)
    const reloaded = await Task.findById(t._id).lean()
    expect(reloaded!.status).toBe('ready')
    expect(reloaded!.assignedTo).toBeUndefined()
  })

  it('non-manager cannot force-release (403)', async () => {
    const t = await makeTask(ORG_A, { status: 'in_progress', assignedTo: 'x', assignedToName: 'X' })
    const res = await as(millerA).post(`/api/tasks/${t._id}/force-release`)
    expect(res.status).toBe(403)
  })

  it('manager assigns a whole mill RUN — lead + same-variety sibling both claimed', async () => {
    await User.create({ orgId: ORG_A, firebaseUid: 'run-miller', email: 'rm@x.com', displayName: 'Run Miller', roles: ['miller'] })
    const jobA = await makeJob(ORG_A, { grainVariety: 'jowar' })
    const jobB = await makeJob(ORG_A, { grainVariety: 'jowar' })
    const lead = await makeTask(ORG_A, { jobId: jobA._id, taskType: 'miller_milling' })
    const sib = await makeTask(ORG_A, { jobId: jobB._id, taskType: 'miller_milling' })
    const res = await as(pmA).post(`/api/tasks/${lead._id}/assign-run`).send({ uid: 'run-miller' })
    expect(res.status).toBe(200)
    expect((await Task.findById(lead._id).lean())!.assignedTo).toBe('run-miller')
    expect((await Task.findById(sib._id).lean())!.assignedTo).toBe('run-miller')  // sibling claimed too
  })

  it('manager force-releases a whole mill RUN (any owner) → all back to ready', async () => {
    const jobA = await makeJob(ORG_A, { grainVariety: 'bajra' })
    const jobB = await makeJob(ORG_A, { grainVariety: 'bajra' })
    const lead = await makeTask(ORG_A, { jobId: jobA._id, taskType: 'miller_milling', status: 'in_progress', assignedTo: 'x', assignedToName: 'X' })
    const sib = await makeTask(ORG_A, { jobId: jobB._id, taskType: 'miller_milling', status: 'in_progress', assignedTo: 'x', assignedToName: 'X' })
    const res = await as(omA).post(`/api/tasks/${lead._id}/force-release-run`)
    expect(res.status).toBe(200)
    expect((await Task.findById(lead._id).lean())!.status).toBe('ready')
    expect((await Task.findById(sib._id).lean())!.status).toBe('ready')
  })

  it('eligibleUids on /all is scoped to role-matching workers — no leakage of other roles', async () => {
    await User.create({ orgId: ORG_A, firebaseUid: 'elig-miller', email: 'em@x.com', displayName: 'Elig Miller', roles: ['miller'] })
    await User.create({ orgId: ORG_A, firebaseUid: 'elig-packer', email: 'ep@x.com', displayName: 'Elig Packer', roles: ['packer'] })
    const t = await makeTask(ORG_A, { roleRequired: 'miller' }) // no skill-gated type → role match only
    const res = await as(pmA).get('/api/tasks/all')
    expect(res.status).toBe(200)
    const row = (res.body.tasks as any[]).find(x => x._id === String(t._id))
    expect(row.eligibleUids).toContain('elig-miller')
    expect(row.eligibleUids).not.toContain('elig-packer')
  })
})
