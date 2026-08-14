import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import { ProductionPlan } from './models/ProductionPlan'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import MillingDailySnapshot from './models/MillingDailySnapshot'
import SystemFlag from './models/SystemFlag'
import Organization from './models/Organization'
import { millingSnapshotSweep } from './services/millingSnapshot'

beforeEach(async () => { await connectDB() })

// Anchor "now" mid-day IST so istDayKey resolves to 2026-08-14, matching test-plan-history-range.ts's
// anchoring idiom — every seeded day/plannedForDay below must match this exactly.
const NOW = new Date('2026-08-14T10:00:00Z')
const DAY = '2026-08-14'

let lotSeq = 0
async function seedMilledVariety(orgId: string, variety: string) {
  await ProductConfig.create({ orgId, productKey: variety, productType: 'milled', updatedBy: 'qa' })
}
async function seedProducedRun(orgId: string, variety: string, flourKg: number) {
  await SubLot.create({
    orgId, index: lotSeq++, variety, kg: flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: DAY, qcPassed: true, status: 'released', createdBy: 'qa',
  })
}

test('millingSnapshotSweep captures a Demand+Stock row per millable variety', async () => {
  const orgId = await makeOrg()
  await seedMilledVariety(orgId, 'ragi')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'ragi', targetKg: 500 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'ragi', 480)

  const result = await millingSnapshotSweep(orgId, NOW)
  expect(result.day).toBe(DAY)

  const snap = await MillingDailySnapshot.findOne({ orgId, day: DAY, variety: 'ragi' }).lean()
  expect(snap).toBeTruthy()
  expect(snap!.poolKg).toBeGreaterThanOrEqual(0)
  expect(snap!.demandKg).toBeGreaterThanOrEqual(0)
})

test('millingSnapshotSweep raises a milling_variance flag on a shortfall past threshold + 100kg floor', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await seedMilledVariety(orgId, 'wheat')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'wheat', targetKg: 1000 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'wheat', 800) // 20% short, 200kg short — over both threshold and floor

  const result = await millingSnapshotSweep(orgId, NOW)
  expect(result.flagsRaised).toBe(1)

  const flag = await SystemFlag.findOne({ orgId, type: 'milling_variance' }).lean()
  expect(flag).toBeTruthy()
  expect(flag!.severity).toBe('critical')
  expect((flag!.payload as any).variety).toBe('wheat')
  expect((flag!.payload as any).deltaKg).toBe(-200)
})

test('millingSnapshotSweep does NOT raise a flag when the miss is within threshold', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await seedMilledVariety(orgId, 'bajra')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'bajra', targetKg: 1000 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'bajra', 950) // 5% short — under the 10% threshold

  const result = await millingSnapshotSweep(orgId, NOW)
  expect(result.flagsRaised).toBe(0)
  expect(await SystemFlag.findOne({ orgId, type: 'milling_variance' }).lean()).toBeNull()
})

test('millingSnapshotSweep does NOT raise a flag when the absolute miss is under the 100kg floor', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 5 } }) // low % threshold...
  await seedMilledVariety(orgId, 'jowar')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'jowar', targetKg: 100 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'jowar', 50) // 50% short by PERCENT, but only 50kg absolute — under the fixed 100kg floor

  const result = await millingSnapshotSweep(orgId, NOW)
  expect(result.flagsRaised).toBe(0)
})

test('millingSnapshotSweep skips varieties with no committed target (nothing to alarm on)', async () => {
  const orgId = await makeOrg()
  await seedMilledVariety(orgId, 'oats')
  // No ProductionPlan line for oats at all — committedKg stays null.
  await seedProducedRun(orgId, 'oats', 300)

  const result = await millingSnapshotSweep(orgId, NOW)
  expect(result.flagsRaised).toBe(0)
})

test('millingSnapshotSweep only evaluates variance ONCE per day (a second sweep does not double-flag)', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await seedMilledVariety(orgId, 'maize')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'maize', targetKg: 1000 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'maize', 700) // well past threshold + floor

  const first = await millingSnapshotSweep(orgId, NOW)
  expect(first.flagsRaised).toBe(1)

  const second = await millingSnapshotSweep(orgId, NOW)
  expect(second.flagsRaised).toBe(0) // claim already spent for this day — no re-evaluation

  const flags = await SystemFlag.find({ orgId, type: 'milling_variance' }).lean()
  expect(flags.length).toBe(1) // still just the one flag, not two

  const org = await Organization.findOne({ slug: orgId }).lean()
  expect((org as any).settings.lastMillingVarianceCheckOn).toBe(DAY)
})

test('POST /plan/eod-sweep: cron secret runs all orgs; without it, role-gates to the caller\'s own org', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await seedMilledVariety(orgId, 'sorghum')
  await ProductionPlan.create({ orgId, day: DAY, lines: [{ variety: 'sorghum', targetKg: 500 }], createdBy: 'm', updatedBy: 'm' })
  await seedProducedRun(orgId, 'sorghum', 300)

  const denied = await as({ roles: ['siever'], orgId }).post('/api/plan/eod-sweep')
  expect(denied.status).toBe(403)

  const manual = await as({ roles: ['plant_manager'], orgId }).post('/api/plan/eod-sweep')
  expect(manual.status).toBe(200)
  expect(manual.body.orgId).toBe(orgId)

  const snap = await MillingDailySnapshot.findOne({ orgId, day: DAY, variety: 'sorghum' }).lean()
  expect(snap).toBeTruthy()
})
