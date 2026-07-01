import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import TaskDurationConfig from './models/TaskDurationConfig'
import { as, expectDenied } from './test/http'

test('GET /watchtower/config/durations returns defaults + basis + overrides', async () => {
  await connectDB()
  const orgId = 'dur-cfg-get'
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/watchtower/config/durations')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.defaults.miller_milling, { setupMinutes: 30, perUnitMinutes: 0.15 })
  assert.equal(res.body.basis.miller_milling, 'kg')
  assert.equal(res.body.basis.qm_grain_inspection, 'none')
})

test('PUT /watchtower/config/durations upserts setup+perUnit', async () => {
  await connectDB()
  const orgId = 'dur-cfg-put'
  const res = await as({ roles: ['ops_manager'], orgId, uid: 'm' })
    .put('/api/watchtower/config/durations')
    .send({ taskType: 'miller_milling', setupMinutes: 45, perUnitMinutes: 0.2 })
  assert.equal(res.status, 200)
  const doc = await TaskDurationConfig.findOne({ orgId, taskType: 'miller_milling' }).lean()
  assert.equal(doc!.setupMinutes, 45)
  assert.equal(doc!.perUnitMinutes, 0.2)
})

test('PUT rejects negative numbers', async () => {
  await connectDB()
  const res = await as({ roles: ['plant_manager'], orgId: 'dur-cfg-bad', uid: 'm' })
    .put('/api/watchtower/config/durations')
    .send({ taskType: 'miller_milling', setupMinutes: -1, perUnitMinutes: 0 })
  assert.equal(res.status, 400)
})

test('durations config routes deny non-managers', async () => {
  await connectDB()
  expectDenied(await as({ roles: ['packer'], orgId: 'dur-cfg-deny', uid: 'p' }).get('/api/watchtower/config/durations'))
})
