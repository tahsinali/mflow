import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makeChallan } from './test/http'
import MillRun from './models/MillRun'
import SubLot from './models/SubLot'
import { computeThroughput24h } from './services/productionProgressDb'

// Throughput now sums ACTUAL production events (hopper loads, sub-lots, pack tallies, challans) by
// event time — not the planned `volume` of done tasks — so we seed those events here.

// now = Jul 12 12:00 UTC (17:30 IST). Window = [start of yesterday 00:00 IST, now]
// = [Jul 11 00:00 IST = 2026-07-10T18:30Z, now]. Prior span (equal length, just before)
// = [2026-07-09T01:00Z, 2026-07-10T18:30Z].
const now = new Date('2026-07-12T12:00:00Z')

// A mill run whose single hopper load of `kg` was logged at `at`.
const seedMillLoad = (orgId: string, kg: number, at: Date) => MillRun.create({
  orgId, jobId: new mongoose.Types.ObjectId(), equipmentId: new mongoose.Types.ObjectId(),
  millNumber: 1, createdBy: 'u', status: 'running', hopperLoads: [{ kg, at }],
})

// A sub-lot of `kg` flour, back-dated to `createdAt` (native update — timestamps would otherwise stamp now).
async function seedSubLot(orgId: string, kg: number, createdAt: Date) {
  const sl = await SubLot.create({ orgId, jobId: new mongoose.Types.ObjectId(), index: 0, quality: 'normal', createdBy: 'u', kg })
  await SubLot.collection.updateOne({ _id: sl._id }, { $set: { createdAt } })
}

test('sums production since start of yesterday IST, delta vs the equal span before', async () => {
  await connectDB()
  const orgId = 'tp-1'
  // in-window (yesterday afternoon + today): 200 + 100 = 300 kg milled, across 2 runs
  await seedMillLoad(orgId, 200, new Date('2026-07-11T10:00:00Z'))
  await seedMillLoad(orgId, 100, new Date('2026-07-12T02:00:00Z'))
  // prior span (before start of yesterday): 150 kg
  await seedMillLoad(orgId, 150, new Date('2026-07-10T00:00:00Z'))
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

test('dispatch tile counts reconciled/discrepancy challans too — they shipped, then got GRN-reconciled', async () => {
  await connectDB()
  const orgId = 'tp-reconciled'
  const at = new Date('2026-07-12T02:00:00Z') // inside the rolling 24h ending at `now`
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: at, lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 100 }] as any })
  await makeChallan(orgId, { status: 'reconciled', dispatchedAt: at, lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 943 }] as any })
  await makeChallan(orgId, { status: 'discrepancy', dispatchedAt: at, lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 50 }] as any })
  // draft never shipped — must stay excluded even with a dispatchedAt set
  await makeChallan(orgId, { status: 'draft', dispatchedAt: at, lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 7 }] as any })

  const tiles = await computeThroughput24h(orgId, now)
  const dispatched = tiles.find(t => t.stage === 'dispatched')!
  assert.equal(dispatched.value, 100 + 943 + 50) // reconciled + discrepancy counted; draft excluded
  assert.equal(dispatched.count, 3)
})

test('each tile carries lastAt = the newest in-window event time for that stage', async () => {
  await connectDB()
  const orgId = 'tp-lastat'
  // rolling 24h window for `now` = [Jul 11 12:00 UTC, Jul 12 12:00 UTC]
  const earlier = new Date('2026-07-11T20:00:00Z')
  const latest = new Date('2026-07-12T02:00:00Z')
  await seedMillLoad(orgId, 200, earlier)
  await seedMillLoad(orgId, 100, latest)
  const tiles = await computeThroughput24h(orgId, now)
  const milled = tiles.find(t => t.stage === 'milled')!
  assert.equal(milled.lastAt, latest.toISOString()) // newest event, not the first
  // a stage with no events reports null, not a bogus timestamp
  const packed = tiles.find(t => t.stage === 'packed')!
  assert.equal(packed.lastAt, null)
})

test('yesterday-evening work is still counted when viewed the next evening (regression)', async () => {
  await connectDB()
  const orgId = 'tp-evening'
  const evening = new Date('2026-07-12T12:44:00Z') // Jul 12 18:14 IST — matches the prod repro
  // flour sieved Jul 11 18:00 IST (12:30 UTC) — a naive rolling-24h would have dropped this
  await seedSubLot(orgId, 500, new Date('2026-07-11T12:30:00Z'))
  const tiles = await computeThroughput24h(orgId, evening)
  const sieved = tiles.find(t => t.stage === 'sieved')!
  assert.equal(sieved.value, 500) // still in [start of Jul 11 IST, now]
})
