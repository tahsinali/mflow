import { test, expect } from 'vitest'
import { stepCoverage, behindUnits, missingActuals, isDateKey, windowDates, fmtDay, isOptionalStep, daysBetween, normalizeGuest } from './services/plannerMath'

const T = '2026-10-15'
const cell = (date: string, plannedUnits: number, doneUnits: number | null = null) => ({ date, plannedUnits, doneUnits })
const noCredit = { from: null, alreadyDispatched: 0 }

test('cumulative coverage in target order, plan from today on', () => {
  const targets = [{ key: 'b', date: '2026-10-18', units: 400 }, { key: 'a', date: '2026-10-16', units: 200 }]
  const r = stepCoverage('filling_casing', targets, [cell('2026-10-15', 300), cell('2026-10-17', 200)], T, noCredit)
  expect(r).toEqual([
    { key: 'a', date: '2026-10-16', need: 200, covered: 300, short: 0 },
    { key: 'b', date: '2026-10-18', need: 600, covered: 500, short: 100 },
  ])
})

test('past days count the actual once entered, the plan otherwise; credit nets already-dispatched', () => {
  const targets = [{ key: 'a', date: '2026-10-17', units: 300 }]
  const cells = [cell('2026-10-13', 200, 150), cell('2026-10-14', 100), cell('2026-10-16', 100)]
  // past = 150 + 100 = 250, minus 50 dispatched = 200; + 100 ahead = 300
  expect(stepCoverage('stickering', targets, cells, T, { from: '2026-10-01', alreadyDispatched: 50 })[0].short).toBe(0)
  // a past cell before the credit window is ignored
  expect(stepCoverage('stickering', targets, cells, T, { from: '2026-10-14', alreadyDispatched: 0 })[0].covered).toBe(200)
})

test('dispatch never counts past days, so a passed target with remaining is short', () => {
  const r = stepCoverage('dispatch', [{ key: 'a', date: '2026-10-14', units: 160 }], [cell('2026-10-14', 160, 160)], T, noCredit)
  expect(r[0].short).toBe(160)
})

test('undated targets are not checked', () => {
  expect(stepCoverage('dispatch', [{ key: 'a', date: null, units: 10 }], [], T, noCredit)).toEqual([])
})

test('behind and missing actuals look only at past days', () => {
  const cells = [cell('2026-10-13', 200, 150), cell('2026-10-14', 100), cell('2026-10-14', 0), cell('2026-10-15', 50, 0)]
  expect(behindUnits(cells, T)).toBe(50)
  expect(missingActuals(cells, T)).toEqual([cell('2026-10-14', 100)])
})

test('date keys and helpers', () => {
  expect(isDateKey('2026-10-15')).toBe(true)
  expect(isDateKey('2026-02-30')).toBe(false)
  expect(isDateKey('15-10-2026')).toBe(false)
  expect(isDateKey(20261015)).toBe(false)
  expect(windowDates('2026-10-30')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'])
  expect(fmtDay('2026-10-16')).toBe('Fri 16')
  expect(daysBetween('2026-10-26', '2026-11-02')).toBe(7)
  expect(daysBetween('2026-10-15', '2026-10-08')).toBe(-7)
  expect(isOptionalStep('mixing')).toBe(true)
  expect(isOptionalStep('grinding')).toBe(true)
  expect(normalizeGuest('name:  ravi   kumar ')).toBe('name:ravi kumar')
  expect(normalizeGuest('name:  ')).toBeNull()
  expect(normalizeGuest('name:' + 'x'.repeat(41))).toBeNull()
  expect(isOptionalStep('dispatch')).toBe(false)
})
