import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import User from './models/User'
import Task from './models/Task'
import { as, makeJob } from './test/http'

test('starting a blend with zero component stock is allowed (no 409 block)', async () => {
  await connectDB()
  const orgId = 'sb-blend'
  // 'pancake' is a blend product whose sole additive component has zero stock on hand — pre-fix this
  // makes evaluateBlend return maxKg 0 with remaining > 0, which used to 409 the start.
  await ProductConfig.create({
    orgId, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'additive', ref: String(new mongoose.Types.ObjectId()), fraction: 1.0 }],
  })
  const job = await makeJob(orgId, { grainVariety: 'pancake', qty: 100 })
  const t = await Task.create({
    orgId, jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'packer',
    sequence: 1, status: 'ready', readyAt: new Date(),
  } as any)
  const res = await as({ roles: ['packer'], orgId, uid: 'p' }).post(`/api/tasks/${t._id}/start`).send({})
  assert.notEqual(res.status, 409)
  assert.equal((await Task.findById(t._id))!.get('status'), 'in_progress')
})

test('completing a fill with zero packing material / flour is allowed (no 409 block)', async () => {
  await connectDB()
  const orgId = 'sb-fill'
  // 'p' needs the manual_fill skill to clear the (separate, unrelated) skill gate so the request
  // reaches the material gate under test here.
  await User.create({
    orgId, firebaseUid: 'p', email: 'p@sb-fill.in', displayName: 'P', roles: ['packer'], skills: ['manual_fill'],
  } as any)
  const job = await makeJob(orgId, { clientSku: 'SB-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  const t = await Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer',
    sequence: 1, status: 'in_progress', assignedTo: 'p', fillMethod: 'manual',
  } as any)
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100, method: 'fill_logger' } })
  assert.notEqual(res.status, 409) // was task_blocked_insufficient_material
})
