import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makeTask, makeChallan } from './test/http'
import { computeThroughput24h } from './services/productionProgressDb'

// now = Jul 12 12:00 UTC (17:30 IST). Window = [start of yesterday 00:00 IST, now]
// = [Jul 11 00:00 IST = 2026-07-10T18:30Z, now]. Prior span (equal length, just before)
// = [2026-07-09T01:00Z, 2026-07-10T18:30Z].
const now = new Date('2026-07-12T12:00:00Z')

test('sums production since start of yesterday IST, delta vs the equal span before', async () => {
  await connectDB()
  const orgId = 'tp-1'
  // in-window (yesterday afternoon + today): 200 + 100 = 300 kg milled, 2 runs
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: new Date('2026-07-11T10:00:00Z'), volume: 200 })
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: new Date('2026-07-12T02:00:00Z'), volume: 100 })
  // prior span (before start of yesterday): 150 kg
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: new Date('2026-07-10T00:00:00Z'), volume: 150 })
  // dispatched challan in-window
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: new Date('2026-07-11T10:00:00Z'), lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 400 }] as any })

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

test('yesterday-evening work is still counted when viewed the next evening (regression)', async () => {
  await connectDB()
  const orgId = 'tp-evening'
  const evening = new Date('2026-07-12T12:44:00Z') // Jul 12 18:14 IST — matches the prod repro
  // work done Jul 11 18:00 IST (12:30 UTC) — a naive rolling-24h would have dropped this
  await makeTask(orgId, { taskType: 'siever_sieve_run', status: 'done', completedAt: new Date('2026-07-11T12:30:00Z'), volume: 500 })
  const tiles = await computeThroughput24h(orgId, evening)
  const sieved = tiles.find(t => t.stage === 'sieved')!
  assert.equal(sieved.value, 500) // still in [start of Jul 11 IST, now]
})
