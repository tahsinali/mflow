import { test, expect } from 'vitest'
import { resolvePlanRange, addDaysToYmd } from './services/planHistory'

// Anchor "now" mid-day IST so istDayKey resolves to 2026-08-14 regardless of the UTC/IST offset —
// same anchoring idiom test-demand-dashboard.ts uses for resolveRange.
const NOW = new Date('2026-08-14T10:00:00Z')

test('resolvePlanRange: today/yesterday are single-day', () => {
  const t = resolvePlanRange('today', null, null, NOW)
  expect(t.days).toEqual(['2026-08-14'])
  expect(t.isSingleDay).toBe(true)

  const y = resolvePlanRange('yesterday', null, null, NOW)
  expect(y.days).toEqual(['2026-08-13'])
  expect(y.isSingleDay).toBe(true)
})

test('resolvePlanRange: last7/last30 are ascending, inclusive of today, and not single-day', () => {
  const last7 = resolvePlanRange('last7', null, null, NOW)
  expect(last7.days.length).toBe(7)
  expect(last7.days[0]).toBe('2026-08-08')
  expect(last7.days[6]).toBe('2026-08-14')
  expect(last7.isSingleDay).toBe(false)

  const last30 = resolvePlanRange('last30', null, null, NOW)
  expect(last30.days.length).toBe(30)
  expect(last30.days[0]).toBe('2026-07-16')
  expect(last30.days[29]).toBe('2026-08-14')
})

test('resolvePlanRange: custom range is inclusive both ends; a single-day custom range counts as single-day', () => {
  const multi = resolvePlanRange('custom', '2026-08-01', '2026-08-03', NOW)
  expect(multi.days).toEqual(['2026-08-01', '2026-08-02', '2026-08-03'])
  expect(multi.isSingleDay).toBe(false)

  const single = resolvePlanRange('custom', '2026-08-05', '2026-08-05', NOW)
  expect(single.days).toEqual(['2026-08-05'])
  expect(single.isSingleDay).toBe(true)
})

test('resolvePlanRange: malformed custom (missing/reversed/garbage) falls back to the default (yesterday)', () => {
  expect(resolvePlanRange('custom', null, null, NOW).range).toBe('yesterday')
  expect(resolvePlanRange('custom', '2026-08-05', '2026-08-01', NOW).range).toBe('yesterday') // reversed
  expect(resolvePlanRange('custom', 'garbage', '2026-08-05', NOW).range).toBe('yesterday')
  expect(resolvePlanRange('nonsense', null, null, NOW).range).toBe('yesterday')
})

test('addDaysToYmd crosses month/year boundaries correctly', () => {
  expect(addDaysToYmd('2026-08-01', -1)).toBe('2026-07-31')
  expect(addDaysToYmd('2026-12-31', 1)).toBe('2027-01-01')
})
