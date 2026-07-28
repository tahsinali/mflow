import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import User from './models/User'
import { as, makeJob, makeTask } from './test/http'

// Hard flour gate (restored after the staged-rollout soft period): a flour-drawing packing step can't
// complete when on-hand flour can't cover the units still owed. In-house jobs draw from the QC-passed
// intermediate pool; with no sub-lots seeded that pool is 0, so the gate fires. Coverage: the fill
// step, the terminal Pack card for merged-graph jobs, the legacy no-double-block guard, and coding
// being intentionally exempt. (Blend's start-side gate is covered in test-blend-gate.ts.)

async function packer(orgId: string, skills: string[] = []) {
  await User.create({
    orgId, firebaseUid: 'p', email: `p@${orgId}.in`, displayName: 'P', roles: ['packer'], skills: skills as never,
  } as any)
}

test('fill complete is HARD-blocked (409) when no flour is on hand', async () => {
  await connectDB()
  const orgId = 'hfg-fill'
  await packer(orgId)
  const job = await makeJob(orgId, { clientSku: 'HFG-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  const t = await makeTask(orgId, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'in_progress', assignedTo: 'p', fillMethod: 'manual' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100, method: 'fill_logger' } })
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_insufficient_material')
})

test('terminal Pack card (merged-graph job, no fill task) is HARD-blocked (409) when no flour', async () => {
  await connectDB()
  const orgId = 'hfg-pack'
  await packer(orgId)
  const job = await makeJob(orgId, { clientSku: 'HFG-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  // No packer_fill_pouches task exists → the Pack card is the flour-draw step for this job.
  const t = await makeTask(orgId, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'in_progress', assignedTo: 'p' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100 } })
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_insufficient_material')
})

test('Pack card for a legacy job WITH a fill task is NOT flour-blocked (fill owns the draw)', async () => {
  await connectDB()
  const orgId = 'hfg-legacy'
  await packer(orgId)
  const job = await makeJob(orgId, { clientSku: 'HFG-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  // A fill task exists → fill owns the flour draw; the Pack card must NOT re-gate on flour.
  await makeTask(orgId, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'done' })
  const t = await makeTask(orgId, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'in_progress', assignedTo: 'p' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100 } })
  assert.notEqual(res.body?.error, 'task_blocked_insufficient_material')
})

test('coding is exempt from the flour gate (never 409 for flour)', async () => {
  await connectDB()
  const orgId = 'hfg-code'
  await packer(orgId, ['batch_coding']) // coding is skill-gated; grant it so the request reaches the material check
  const job = await makeJob(orgId, { clientSku: 'HFG-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  const t = await makeTask(orgId, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'in_progress', assignedTo: 'p' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100 } })
  assert.notEqual(res.body?.error, 'task_blocked_insufficient_material')
})
