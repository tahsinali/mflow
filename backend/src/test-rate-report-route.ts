import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import { as, expectDenied, makeJob } from './test/http'

test('GET /watchtower/rates returns windows with observed rows', async () => {
  await connectDB()
  const orgId = 'rate-route'
  const job = await makeJob(orgId, { qty: 1000, targetUnits: 1000 })
  await Task.create({
    orgId, jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 1,
    status: 'done', unitBasis: 'kg', volume: 1000, durationMinutes: 180, completedAt: new Date(),
  })
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/watchtower/rates')
  assert.equal(res.status, 200)
  const today = res.body.windows.find((w: any) => w.key === 'today')
  assert.ok(today, 'today window present')
  const row = today.rows.find((r: any) => r.taskType === 'miller_milling')
  assert.ok(row, 'milling row present')
  assert.equal(row.totalVolume, 1000)
  assert.equal(row.observedPerUnit, 0.18)
})

test('GET /watchtower/rates denies non-managers', async () => {
  await connectDB()
  expectDenied(await as({ roles: ['packer'], orgId: 'rate-deny', uid: 'p' }).get('/api/watchtower/rates'))
})
