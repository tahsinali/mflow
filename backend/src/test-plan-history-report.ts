import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import { ProductionPlan } from './models/ProductionPlan'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import MillingDailySnapshot from './models/MillingDailySnapshot'
import { buildHistoryReport } from './services/planHistory'

beforeEach(async () => { await connectDB() })

const NOW = new Date('2026-08-14T10:00:00Z') // istDayKey -> 2026-08-14
const TODAY = '2026-08-14'
const YESTERDAY = '2026-08-13'

let lotSeq = 0
async function seedRun(orgId: string, variety: string, day: string, flourKg: number, opts: { reversed?: boolean } = {}) {
  await SubLot.create({
    orgId, index: lotSeq++, variety, kg: flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: day, qcPassed: true, status: 'released', createdBy: 'qa',
    ...(opts.reversed ? { reversedAt: new Date(), reversedBy: 'qa' } : {}),
  })
}

test('buildHistoryReport (single past day): Target from ProductionPlan, Actual from SubLot, Demand/Stock from the snapshot', async () => {
  const orgId = await makeOrg()
  await ProductionPlan.create({ orgId, day: YESTERDAY, lines: [{ variety: 'ragi', targetKg: 1000 }], createdBy: 'm', updatedBy: 'm' })
  await seedRun(orgId, 'ragi', YESTERDAY, 750) // 25% short, 250kg — past both the default 10% threshold and the 100kg floor
  await MillingDailySnapshot.create({ orgId, day: YESTERDAY, variety: 'ragi', demandKg: 900, poolKg: 150 })

  const report = await buildHistoryReport(orgId, 'yesterday', null, null, NOW)
  expect(report.isSingleDay).toBe(true)
  expect(report.days).toEqual([YESTERDAY])
  expect(report.rows.length).toBe(1)
  const row = report.rows[0]
  expect(row.variety).toBe('ragi')
  expect(row.targetKg).toBe(1000)
  expect(row.actualKg).toBe(750)
  expect(row.demandKg).toBe(900)
  expect(row.stockKg).toBe(150)
  expect(row.status).toBe('shortfall')
})

test('buildHistoryReport (single day = TODAY): Demand/Stock come from LIVE computeMillingPlan, not the snapshot table (none exists yet)', async () => {
  const orgId = await makeOrg()
  await ProductConfig.create({ orgId, productKey: 'wheat', productType: 'milled', updatedBy: 'qa' })
  await ProductionPlan.create({ orgId, day: TODAY, lines: [{ variety: 'wheat', targetKg: 1000 }], createdBy: 'm', updatedBy: 'm' })
  await seedRun(orgId, 'wheat', TODAY, 1000)
  // Deliberately no MillingDailySnapshot row for today — must not be needed.

  const report = await buildHistoryReport(orgId, 'today', null, null, NOW)
  expect(report.isSingleDay).toBe(true)
  const row = report.rows.find(r => r.variety === 'wheat')
  expect(row).toBeTruthy()
  expect(row!.demandKg).toBeGreaterThanOrEqual(0) // live-computed, not undefined/crash
  expect(row!.status).toBe('on_target')
})

test('buildHistoryReport (range): Target/Actual SUM across days; Demand/Stock are OMITTED (not summed, not shown)', async () => {
  const orgId = await makeOrg()
  const day1 = '2026-08-08', day2 = '2026-08-09'
  await ProductionPlan.create({ orgId, day: day1, lines: [{ variety: 'bajra', targetKg: 300 }], createdBy: 'm', updatedBy: 'm' })
  await ProductionPlan.create({ orgId, day: day2, lines: [{ variety: 'bajra', targetKg: 400 }], createdBy: 'm', updatedBy: 'm' })
  await seedRun(orgId, 'bajra', day1, 280)
  await seedRun(orgId, 'bajra', day2, 390)

  const report = await buildHistoryReport(orgId, 'custom', day1, '2026-08-14', NOW)
  expect(report.isSingleDay).toBe(false)
  const row = report.rows.find(r => r.variety === 'bajra')
  expect(row).toBeTruthy()
  expect(row!.targetKg).toBe(700)
  expect(row!.actualKg).toBe(670)
  expect(row!.demandKg).toBeUndefined()
  expect(row!.stockKg).toBeUndefined()
})

test('buildHistoryReport excludes reversed (corrected-away) SubLots from Actual', async () => {
  const orgId = await makeOrg()
  await ProductionPlan.create({ orgId, day: YESTERDAY, lines: [{ variety: 'jowar', targetKg: 200 }], createdBy: 'm', updatedBy: 'm' })
  await seedRun(orgId, 'jowar', YESTERDAY, 150)
  await seedRun(orgId, 'jowar', YESTERDAY, 999, { reversed: true }) // must not count

  const report = await buildHistoryReport(orgId, 'yesterday', null, null, NOW)
  const row = report.rows.find(r => r.variety === 'jowar')
  expect(row!.actualKg).toBe(150)
})

test('buildHistoryReport variance status matches the SAME threshold+floor the EOD alert uses', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await ProductionPlan.create({ orgId, day: YESTERDAY, lines: [{ variety: 'small-grain', targetKg: 100 }], createdBy: 'm', updatedBy: 'm' })
  await seedRun(orgId, 'small-grain', YESTERDAY, 50) // 50% short by percent, but only 50kg absolute — under the 100kg floor

  const report = await buildHistoryReport(orgId, 'yesterday', null, null, NOW)
  const row = report.rows.find(r => r.variety === 'small-grain')
  expect(row!.status).toBe('on_target') // floor protects it, same as the alert would
})

test('GET /plan/history is role-gated the same as /plan/demand (siever denied)', async () => {
  const orgId = await makeOrg()
  const denied = await as({ roles: ['siever'], orgId }).get('/api/plan/history?range=yesterday')
  expect(denied.status).toBe(403)

  const allowed = await as({ roles: ['plant_manager'], orgId }).get('/api/plan/history?range=yesterday')
  expect(allowed.status).toBe(200)
  expect(allowed.body.range).toBe('yesterday')
})

test('buildHistoryReport totals sum the rows and derive Δ% from the summed target, not an average', async () => {
  const orgId = await makeOrg(undefined, { settings: { millingVarianceThresholdPct: 10 } })
  await ProductionPlan.create({
    orgId, day: YESTERDAY,
    lines: [{ variety: 'ragi', targetKg: 5000 }, { variety: 'jowar', targetKg: 100 }],
    createdBy: 'm', updatedBy: 'm',
  })
  await seedRun(orgId, 'ragi', YESTERDAY, 5000)   // on target
  await seedRun(orgId, 'jowar', YESTERDAY, 50)    // -50% on a tiny line

  const report = await buildHistoryReport(orgId, 'yesterday', null, null, NOW)
  expect(report.totals.targetKg).toBe(5100)
  expect(report.totals.actualKg).toBe(5050)
  // Averaging the two rows' percentages would give ~-25%; weighting by volume is the truth: -50/5100.
  expect(report.totals.deltaPct).toBeCloseTo(-0.98, 1)
  // ...and the small absolute miss stays on_target, using the same threshold+floor as every row.
  expect(report.totals.status).toBe('on_target')
})
