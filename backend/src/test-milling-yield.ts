import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import SubLot from './models/SubLot'
import { aggregateYield, aggregateAllGrains, computeYieldReport, type YieldRunInput } from './services/millingYield'

beforeEach(async () => { await connectDB() })

const NOW = new Date('2026-08-14T10:00:00Z') // istDayKey -> 2026-08-14

test('aggregateYield: yield%/byproduct% are ratio-of-TOTALS, not average of per-run ratios', () => {
  const current: YieldRunInput[] = [
    { variety: 'ragi', grainUsedKg: 100, flourKg: 84, chokerKg: 13 },
    { variety: 'ragi', grainUsedKg: 900, flourKg: 774, chokerKg: 117 }, // dominant run, slightly different ratio
  ]
  const rows = aggregateYield(current, [])
  expect(rows.length).toBe(1)
  const r = rows[0]
  expect(r.grainInKg).toBe(1000)
  expect(r.flourOutKg).toBe(858)
  expect(r.chokerOutKg).toBe(130)
  expect(r.yieldPct).toBeCloseTo(85.8, 5) // 858/1000, not (84%+86%)/2
  expect(r.byproductPct).toBeCloseTo(13.0, 5)
  expect(r.runs).toBe(2)
  expect(r.avgKgPerRun).toBe(500) // grain-input basis: 1000/2
})

test('aggregateYield: bps trend vs the previous period; null when the previous period has no volume', () => {
  const current: YieldRunInput[] = [{ variety: 'wheat', grainUsedKg: 1000, flourKg: 860, chokerKg: 120 }] // 86.0%
  const previous: YieldRunInput[] = [{ variety: 'wheat', grainUsedKg: 1000, flourKg: 840, chokerKg: 140 }] // 84.0%
  const rows = aggregateYield(current, previous)
  const r = rows.find(x => x.variety === 'wheat')!
  expect(r.yieldTrendBps).toBe(200) // (86.0 - 84.0) * 100 = 200bps

  const noPrior = aggregateYield(current, [])
  expect(noPrior[0].yieldTrendBps).toBeNull()
})

test('aggregateAllGrains: combines every grain by SUM of totals, not average of percentages', () => {
  const rows = aggregateYield([
    { variety: 'ragi', grainUsedKg: 100, flourKg: 90, chokerKg: 5 },   // 90% yield, tiny volume
    { variety: 'wheat', grainUsedKg: 9900, flourKg: 8000, chokerKg: 1500 }, // ~80.8% yield, huge volume
  ], [])
  const agg = aggregateAllGrains(rows)
  expect(agg.grainInKg).toBe(10000)
  expect(agg.flourOutKg).toBe(8090)
  // A naive average of 90% and 80.8% would read ~85.4% — the volume-weighted true figure is ~80.9%.
  expect(agg.yieldPct).toBeCloseTo(80.9, 1)
})

let lotSeq = 0
async function seedRun(orgId: string, day: string, variety: string, grainUsedKg: number, flourKg: number, chokerKg: number, opts: { reversed?: boolean } = {}) {
  await SubLot.create({
    orgId, index: lotSeq++, variety, grainUsedKg, kg: flourKg, chokerKg, quality: 'normal',
    plannedForDay: day, qcPassed: true, status: 'released', createdBy: 'qa',
    ...(opts.reversed ? { reversedAt: new Date(), reversedBy: 'qa' } : {}),
  })
}

test('computeYieldReport (DB wiring): aggregates SubLot over the selected range, excludes reversed runs, compares vs the preceding equal-length period', async () => {
  const orgId = await makeOrg()
  // Selected range: last7 anchored at 2026-08-14 -> 2026-08-08..2026-08-14. Previous period (same
  // length, immediately preceding): 2026-08-01..2026-08-07.
  await seedRun(orgId, '2026-08-10', 'bajra', 500, 430, 60)
  await seedRun(orgId, '2026-08-11', 'bajra', 500, 420, 65)
  await seedRun(orgId, '2026-08-10', 'bajra', 9999, 9999, 9999, { reversed: true }) // must be excluded
  await seedRun(orgId, '2026-08-03', 'bajra', 1000, 800, 150) // previous-period run

  const report = await computeYieldReport(orgId, 'last7', null, null, NOW)
  expect(report.range).toBe('last7')
  expect(report.days.length).toBe(7)
  const row = report.rows.find(r => r.variety === 'bajra')!
  expect(row.grainInKg).toBe(1000)
  expect(row.flourOutKg).toBe(850)
  expect(row.runs).toBe(2)
  expect(row.yieldTrendBps).not.toBeNull() // previous period had volume, so a real comparison exists
  expect(report.aggregate.grainInKg).toBe(1000) // only one grain in this org
})

test('GET /plan/yield defaults to last7 and is role-gated the same as /plan/history', async () => {
  const orgId = await makeOrg()
  await seedRun(orgId, '2026-08-12', 'oats', 200, 170, 25)

  const denied = await as({ roles: ['siever'], orgId }).get('/api/plan/yield')
  expect(denied.status).toBe(403)

  const res = await as({ roles: ['ops_manager'], orgId }).get('/api/plan/yield')
  expect(res.status).toBe(200)
  expect(res.body.range).toBe('last7')
  expect(res.body.rows.some((r: any) => r.variety === 'oats')).toBe(true)
})
