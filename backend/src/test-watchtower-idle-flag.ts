import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { sweepWatchTower } from './services/watchtowerData'

async function idleJob(orgId: string, shortId: string, ageMin: number, now: Date) {
  const j = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId, deliveryDeadline: new Date(now.getTime() + 2 * 86_400_000), isTest: false,
    productionMode: 'in_house', createdBy: 'qa' } as any)
  await Task.create({ orgId, jobId: j._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'ready', readyAt: new Date(now.getTime() - ageMin * 60_000), expectedMinutes: 60 })
  return j
}

test('sweep emits one idle_job flag for an unpicked job, no duplicate on re-sweep', async () => {
  await connectDB()
  const orgId = 'wt-idle'
  const now = new Date()
  const j = await idleJob(orgId, 'IDLE1', 90, now)

  await sweepWatchTower(orgId, now)
  let flags = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(flags.length, 1)
  assert.equal(flags[0].get('severity'), 'warning')
  assert.deepEqual((flags[0].get('audience') as string[]).sort(), ['ops_manager', 'plant_manager'])

  await sweepWatchTower(orgId, now) // idempotent
  flags = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(flags.length, 1)
})

test('sweep resolves the idle_job flag once the job stops being idle', async () => {
  await connectDB()
  const orgId = 'wt-idle-clear'
  const now = new Date()
  const j = await idleJob(orgId, 'IDLE2', 90, now)
  await sweepWatchTower(orgId, now)

  // Someone picks it up → no longer idle.
  await Task.updateOne({ jobId: j._id }, { $set: { status: 'in_progress', startedAt: now } })
  await sweepWatchTower(orgId, now)

  const open = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(open.length, 0)
})
