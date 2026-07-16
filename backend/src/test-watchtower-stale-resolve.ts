import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { sweepWatchTower } from './services/watchtowerData'

// watchtower_stale is a persisted flag that must AUTO-RESOLVE once the quiet task resumes/completes
// (previously it lingered until a manual click), and must be able to RE-RAISE if it goes quiet again.

// in_progress task started 200m ago with 60m expected → quiet 200 > 60×2 → stale.
async function staleJob(orgId: string, shortId: string, now: Date) {
  const j = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId, deliveryDeadline: new Date(now.getTime() + 2 * 86_400_000), isTest: false,
    productionMode: 'in_house', createdBy: 'qa' } as any)
  await Task.create({ orgId, jobId: j._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'in_progress', startedAt: new Date(now.getTime() - 200 * 60_000), expectedMinutes: 60 })
  return j
}

test('raises watchtower_stale, then auto-resolves once the task completes', async () => {
  await connectDB()
  const orgId = 'wt-stale-clear'
  const now = new Date()
  const j = await staleJob(orgId, 'STALE1', now)

  await sweepWatchTower(orgId, now)
  let open = await SystemFlag.find({ orgId, type: 'watchtower_stale', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(open.length, 1, 'flag raised')

  // Task completes → no longer stale.
  await Task.updateOne({ jobId: j._id }, { $set: { status: 'done', completedAt: now } })
  await sweepWatchTower(orgId, now)
  open = await SystemFlag.find({ orgId, type: 'watchtower_stale', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(open.length, 0, 'flag auto-resolved after recovery')
  const resolved = await SystemFlag.findOne({ orgId, type: 'watchtower_stale', status: 'resolved', 'payload.jobId': String(j._id) })
  assert.equal(resolved!.get('resolvedBy'), 'system')
})

test('re-raises a fresh flag if the task goes stale AGAIN after a prior resolve', async () => {
  await connectDB()
  const orgId = 'wt-stale-rearm'
  const now = new Date()
  const j = await staleJob(orgId, 'STALE2', now)
  await sweepWatchTower(orgId, now)               // raise
  await Task.updateOne({ jobId: j._id }, { $set: { status: 'done', completedAt: now } })
  await sweepWatchTower(orgId, now)               // auto-resolve
  assert.equal((await SystemFlag.find({ orgId, type: 'watchtower_stale', status: 'open' })).length, 0)

  // Goes quiet again (reopened + stale) → a NEW open flag despite the old wentStale fidelity.
  await Task.updateOne({ jobId: j._id }, { $set: { status: 'in_progress', startedAt: new Date(now.getTime() - 200 * 60_000) }, $unset: { completedAt: '' } })
  await sweepWatchTower(orgId, now)
  const open = await SystemFlag.find({ orgId, type: 'watchtower_stale', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(open.length, 1, 'stale flag re-raised')
})
