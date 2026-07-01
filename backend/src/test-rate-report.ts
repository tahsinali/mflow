import { test } from 'vitest'
import assert from 'assert'
import { aggregateRates, RateTaskInput } from './services/rateReport'
import { DEFAULT_DURATION_MODEL } from './services/durations'

// Fixed reference "now": 2026-07-01 12:00 IST (06:30 UTC).
const NOW = new Date('2026-07-01T06:30:00.000Z')
const at = (isoUtc: string) => new Date(isoUtc)

function millTask(volume: number, durationMinutes: number, completedAt: Date): RateTaskInput {
  return { taskType: 'miller_milling', unitBasis: 'kg', volume, durationMinutes, completedAt }
}

test('aggregateRates: weighted observed per-unit over total volume', () => {
  const tasks = [
    millTask(1000, 180, at('2026-07-01T04:00:00Z')), // today
    millTask(500, 60, at('2026-07-01T05:00:00Z')),   // today
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const today = rep.windows.find(w => w.key === 'today')!
  const row = today.rows.find(r => r.taskType === 'miller_milling')!
  assert.equal(row.n, 2)
  assert.equal(row.totalVolume, 1500)
  assert.equal(row.totalDurationMinutes, 240)
  assert.equal(row.observedPerUnit, 240 / 1500) // 0.16 weighted, NOT mean of (0.18, 0.12)
  assert.equal(row.configuredPerUnitMinutes, 0.15)
})

test('aggregateRates: a task appears in every window that contains it', () => {
  // completed 3 days ago → in last7/last30/last90 but not today/yesterday
  const tasks = [millTask(1000, 200, at('2026-06-28T04:00:00Z'))]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const has = (k: string) => rep.windows.find(w => w.key === k)!.rows.some(r => r.taskType === 'miller_milling')
  assert.equal(has('today'), false)
  assert.equal(has('yesterday'), false)
  assert.equal(has('last7'), true)
  assert.equal(has('last30'), true)
  assert.equal(has('last90'), true)
})

test('aggregateRates: fixed (none) tasks get null observedPerUnit + median duration', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 10, completedAt: at('2026-07-01T04:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 30, completedAt: at('2026-07-01T05:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 20, completedAt: at('2026-07-01T05:30:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const row = rep.windows.find(w => w.key === 'today')!.rows.find(r => r.taskType === 'qm_grain_inspection')!
  assert.equal(row.observedPerUnit, null)
  assert.equal(row.medianDurationMinutes, 20) // median of 10,20,30
  assert.equal(row.totalVolume, 0) // fixed-basis buckets report zero rated volume
})

test('aggregateRates: median duration on an even-length sample rounds the middle average', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 10, completedAt: at('2026-07-01T04:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 20, completedAt: at('2026-07-01T04:30:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 30, completedAt: at('2026-07-01T05:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 40, completedAt: at('2026-07-01T05:30:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const row = rep.windows.find(w => w.key === 'today')!.rows.find(r => r.taskType === 'qm_grain_inspection')!
  assert.equal(row.medianDurationMinutes, 25) // median of 10,20,30,40 → round((20+30)/2)
})

test('aggregateRates: custom window included and inclusive of both end days', () => {
  const tasks = [millTask(1000, 180, at('2026-06-20T04:00:00Z'))]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW, { from: at('2026-06-20T00:00:00Z'), to: at('2026-06-20T00:00:00Z') })
  const custom = rep.windows.find(w => w.key === 'custom')!
  assert.ok(custom.rows.some(r => r.taskType === 'miller_milling'))
})

test('aggregateRates: legacy volume-0 tasks excluded from observed per-unit rate', () => {
  const tasks: RateTaskInput[] = [
    // LEGACY: pre-feature completed task, volume defaulted to 0 but a real duration.
    { taskType: 'miller_milling', unitBasis: 'kg', volume: 0, durationMinutes: 200, completedAt: at('2026-07-01T04:00:00Z') },
    // NEW: post-feature task with real volume tracking.
    { taskType: 'miller_milling', unitBasis: 'kg', volume: 1000, durationMinutes: 180, completedAt: at('2026-07-01T04:00:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const row = rep.windows.find(w => w.key === 'today')!.rows.find(r => r.taskType === 'miller_milling')!
  assert.equal(row.observedPerUnit, 0.18) // 180/1000, NOT (200+180)/1000 = 0.38
  assert.equal(row.n, 2)
  assert.equal(row.totalVolume, 1000)
  assert.equal(row.medianDurationMinutes, 190) // median of [180, 200]
})

test('aggregateRates: rows sorted by n desc within a window', () => {
  const tasks: RateTaskInput[] = [
    millTask(1000, 180, at('2026-07-01T04:00:00Z')),
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 10, completedAt: at('2026-07-01T04:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 12, completedAt: at('2026-07-01T04:10:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const rows = rep.windows.find(w => w.key === 'today')!.rows
  assert.equal(rows[0].taskType, 'qm_grain_inspection') // n=2 first
})
