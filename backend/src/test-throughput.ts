import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makeTask, makeChallan } from './test/http'
import { computeThroughput24h } from './services/productionProgressDb'

const now = new Date('2026-07-12T12:00:00Z')
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600 * 1000)

test('sums milled volume in last 24h and delta vs prior 24h', async () => {
  await connectDB()
  const orgId = 'tp-1'
  // current window: 200 + 100 = 300 kg milled (2 runs)
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(2), volume: 200 })
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(10), volume: 100 })
  // prior window (24–48h ago): 150 kg
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(30), volume: 150 })
  // a dispatched challan in-window
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: hoursAgo(3), lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 400 }] as any })

  const tiles = await computeThroughput24h(orgId, now)
  const milled = tiles.find(t => t.stage === 'milled')!
  assert.equal(milled.value, 300)
  assert.equal(milled.count, 2)
  assert.equal(milled.unit, 'kg')
  assert.equal(milled.deltaPct, 100) // (300−150)/150×100
  const dispatched = tiles.find(t => t.stage === 'dispatched')!
  assert.equal(dispatched.value, 400)
  assert.equal(dispatched.count, 1)
})
