import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import User from './models/User'
import SystemFlag from './models/SystemFlag'
import { as, makeJob } from './test/http'
import { skillGateError } from './routes/tasks'

async function inProgressFill(orgId: string, uid: string) {
  const job = await makeJob(orgId, { targetUnits: 1000, packSizeGrams: 1000 })
  return Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'in_progress', assignedTo: uid, assignedToName: 'Ravi', fillMethod: 'manual',
    volume: 1000, unitBasis: 'units', expectedMinutes: 120,
  })
}

test('owner switches manual → machine: updates method, override, estimate; emits flag', async () => {
  await connectDB()
  const orgId = 'fs-ok', uid = 'ravi'
  const t = await inProgressFill(orgId, uid)
  const res = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(res.status, 200)
  const after = await Task.findById(t._id).lean()
  assert.equal(after!.fillMethod, 'machine')
  assert.equal(after!.fillMethodOverridden, true)
  assert.equal(after!.expectedMinutes, 55) // machine benchmark for 1000 units
  const flag = await SystemFlag.findOne({ orgId, type: 'fill_method_switched', 'payload.taskId': String(t._id) })
  assert.ok(flag, 'fill_method_switched flag emitted')
  assert.equal(flag!.get('severity'), 'warning')
})

test('a non-owner cannot switch (403)', async () => {
  await connectDB()
  const orgId = 'fs-noown'
  const t = await inProgressFill(orgId, 'ravi')
  const res = await as({ roles: ['packer'], orgId, uid: 'someone-else' }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(res.status, 403)
})

test('bad method → 400; not in-progress → 409', async () => {
  await connectDB()
  const orgId = 'fs-bad', uid = 'ravi'
  const t = await inProgressFill(orgId, uid)
  const bad = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'rocket' })
  assert.equal(bad.status, 400)
  await Task.updateOne({ _id: t._id }, { $set: { status: 'ready' } })
  const notInProg = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(notInProg.status, 409)
})

test('skill gate exempts an overridden fill task (warn, not block)', async () => {
  await connectDB()
  const orgId = 'fs-gate', uid = 'manualonly'
  // Note: User schema requires displayName + roles (the brief's snippet omitted them; both are
  // required fields per models/User.ts, so they're added here to satisfy schema validation).
  await User.create({ firebaseUid: uid, orgId, email: 'm@x.io', displayName: 'Manual Only', roles: ['packer'], skills: ['manual_fill'] } as any)
  // lacks machine_fill: a machine fill blocks normally, but is exempt when overridden
  assert.equal(await skillGateError(uid, 'packer_fill_pouches', 'machine', false), 'skill_required')
  assert.equal(await skillGateError(uid, 'packer_fill_pouches', 'machine', true), null)
})
