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

// computeThroughput24h is a ROLLING last-24h window: [now − 24h, now], with the delta compared to
// the equal 24h span just before it. now = Jul 12 12:00Z → window = [Jul 11 12:00Z, Jul 12 12:00Z],
// prior span = [Jul 10 12:00Z, Jul 11 12:00Z]. (The dashboard's Today/Yesterday presets are separate
// IST-calendar-day windows computed in the frontend and fed to computeThroughput(from,to); this helper
// backs only the "24 hours" preset + the summary payload, so these tests assert the rolling window.)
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

// A plan-driven (job-less) run: recordProductionRun writes a SubLot with grainUsedKg (grain in) and
// kg (flour out) and NO jobId — the shape the Milling Production page produces. `reversed` marks a
// corrected/superseded lot (correctProductionRun stamps reversedAt) that pool math must ignore.
async function seedPlanRun(
  orgId: string, grainUsedKg: number, flourKg: number, createdAt: Date, reversed = false,
) {
  const sl = await SubLot.create({ orgId, index: 0, quality: 'normal', createdBy: 'u', grainUsedKg, kg: flourKg })
  const set: Record<string, unknown> = { createdAt }
  if (reversed) set.reversedAt = createdAt
  await SubLot.collection.updateOne({ _id: sl._id }, { $set: set })
}

test('sums production over the rolling last-24h window, delta vs the prior 24h', async () => {
  await connectDB()
  const orgId = 'tp-1'
  // in-window [Jul 11 12:00Z, Jul 12 12:00Z]: 200 + 100 = 300 kg milled, across 2 runs
  await seedMillLoad(orgId, 200, new Date('2026-07-11T20:00:00Z'))
  await seedMillLoad(orgId, 100, new Date('2026-07-12T02:00:00Z'))
  // prior span [Jul 10 12:00Z, Jul 11 12:00Z]: 150 kg (the delta baseline)
  await seedMillLoad(orgId, 150, new Date('2026-07-10T20:00:00Z'))
  // older than the prior span too — must fall outside both windows
  await seedMillLoad(orgId, 999, new Date('2026-07-09T00:00:00Z'))
  // dispatched challan in the rolling window
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: new Date('2026-07-11T20:00:00Z'), lines: [{ jobId: new mongoose.Types.ObjectId(), dispatchedUnits: 400 }] as any })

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

test('plan-driven runs feed the milled tile (grain in) and the sieved tile (flour out)', async () => {
  await connectDB()
  const orgId = 'tp-plan'
  // legacy hopper-load milling in the window
  await seedMillLoad(orgId, 200, new Date('2026-07-11T20:00:00Z'))
  // plan-driven (job-less) run in the window: 250 kg grain in → 180 kg flour out
  await seedPlanRun(orgId, 250, 180, new Date('2026-07-12T02:00:00Z'))
  // a plan-driven run in the PRIOR span, for the delta baseline: 300 kg grain
  await seedPlanRun(orgId, 300, 210, new Date('2026-07-10T20:00:00Z'))

  const tiles = await computeThroughput24h(orgId, now)
  const milled = tiles.find(t => t.stage === 'milled')!
  assert.equal(milled.value, 200 + 250) // legacy hopper load + plan-driven grain in
  assert.equal(milled.count, 2)          // one MillRun + one plan-driven lot
  assert.equal(milled.deltaPct, 50)      // cur 450 vs prior 300 → +50%
  const sieved = tiles.find(t => t.stage === 'sieved')!
  assert.equal(sieved.value, 180)        // plan-driven flour out (job-less sub-lot)
})

test('a corrected (reversed) plan-driven run is not double-counted in milled or sieved', async () => {
  await connectDB()
  const orgId = 'tp-plan-corrected'
  const at = new Date('2026-07-12T02:00:00Z')
  // original run, later reversed by a correction — must be excluded from both tiles
  await seedPlanRun(orgId, 100, 70, at, true)
  // the corrected successor that supersedes it — the only one that should count
  await seedPlanRun(orgId, 120, 90, at)

  const tiles = await computeThroughput24h(orgId, now)
  const milled = tiles.find(t => t.stage === 'milled')!
  assert.equal(milled.value, 120) // reversed original's 100 kg grain excluded
  assert.equal(milled.count, 1)
  const sieved = tiles.find(t => t.stage === 'sieved')!
  assert.equal(sieved.value, 90)  // reversed original's 70 kg flour excluded
})

test('the rolling window drops events older than 24h and keeps newer ones', async () => {
  await connectDB()
  const orgId = 'tp-evening'
  const evening = new Date('2026-07-12T12:44:00Z') // window = [Jul 11 12:44Z, Jul 12 12:44Z]
  await seedSubLot(orgId, 500, new Date('2026-07-11T12:30:00Z')) // 14 min BEFORE the window → dropped
  await seedSubLot(orgId, 300, new Date('2026-07-11T13:00:00Z')) // 16 min INSIDE the window → kept
  const tiles = await computeThroughput24h(orgId, evening)
  const sieved = tiles.find(t => t.stage === 'sieved')!
  assert.equal(sieved.value, 300) // only the in-window sub-lot; the >24h-old one is excluded
})
