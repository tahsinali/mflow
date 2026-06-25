import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PackTally from './models/PackTally'
import SystemFlag from './models/SystemFlag'
import { recordCompletionVariance } from './services/completionVariance'

async function variances(orgId: string) {
  return SystemFlag.find({ orgId, type: 'completion_variance' }).lean()
}

test('under-target tally raises a completion_variance alarm', async () => {
  await connectDB()
  const orgId = 'cv-under'
  const jobId = new mongoose.Types.ObjectId().toString()
  await PackTally.create({ orgId, jobId, taskType: 'packer_fill_pouches', count: 250, addedBy: 'p' })
  const fired = await recordCompletionVariance(orgId, jobId, 't1', 'packer_fill_pouches', 300, 'NOICE-1KG')
  assert.equal(fired, true)
  const f = await variances(orgId)
  assert.equal(f.length, 1)
  assert.deepEqual([(f[0].payload as any).total, (f[0].payload as any).target, (f[0].payload as any).variance], [250, 300, -50])
})

test('over-target tally raises a completion_variance alarm', async () => {
  await connectDB()
  const orgId = 'cv-over'
  const jobId = new mongoose.Types.ObjectId().toString()
  await PackTally.create({ orgId, jobId, taskType: 'packer_fill_pouches', count: 180, addedBy: 'p' })
  await PackTally.create({ orgId, jobId, taskType: 'packer_fill_pouches', count: 140, addedBy: 'p' })
  const fired = await recordCompletionVariance(orgId, jobId, 't1', 'packer_fill_pouches', 300, 'X')
  assert.equal(fired, true)
  assert.equal((await variances(orgId))[0] && (await variances(orgId))[0].payload && ((await variances(orgId))[0].payload as any).variance, 20)
})

test('exact-target tally fires nothing', async () => {
  await connectDB()
  const orgId = 'cv-exact'
  const jobId = new mongoose.Types.ObjectId().toString()
  await PackTally.create({ orgId, jobId, taskType: 'packer_fill_pouches', count: 300, addedBy: 'p' })
  const fired = await recordCompletionVariance(orgId, jobId, 't1', 'packer_fill_pouches', 300, 'X')
  assert.equal(fired, false)
  assert.equal((await variances(orgId)).length, 0)
})
