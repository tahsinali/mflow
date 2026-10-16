import { expect, test } from 'vitest'
import { cellKey, parseCellKey, withPatches } from './view'
import type { PlannerResponse } from './types'
import { addDays, fmtDay } from './dates'
import { cellTone } from './cellTone'

test('cell keys round-trip, including unmapped keys with colons', () => {
  expect(parseCellKey(cellKey('unmapped:29AB:SKU 1', 'dispatch', '2026-10-15'))).toEqual({ ourSku: 'unmapped:29AB:SKU 1', step: 'dispatch', date: '2026-10-15' })
})
test('dates are timezone-proof', () => {
  expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
  expect(fmtDay('2026-10-15')).toBe('Thu 15')
})
test('cell tones', () => {
  const c = (date: string, plannedUnits: number, doneUnits: number | null) => ({ date, plannedUnits, doneUnits, assignees: [] })
  expect(cellTone(c('2026-10-14', 10, null), '2026-10-15')).toBe('nodone')
  expect(cellTone(c('2026-10-14', 10, 10), '2026-10-15')).toBe('met')
  expect(cellTone(c('2026-10-15', 10, 4), '2026-10-15')).toBe('under')
  expect(cellTone(c('2026-10-15', 10, 0), '2026-10-15')).toBe('zero')
  expect(cellTone(c('2026-10-16', 10, null), '2026-10-15')).toBe('planned')
  expect(cellTone(undefined, '2026-10-15')).toBe('empty')
})

test('withPatches: shows an edit at once and leaves other products untouched', () => {
  const cell = (date: string, plannedUnits: number, assignees: string[] = []) => ({ date, plannedUnits, doneUnits: null, assignees })
  const row = (ourSku: string, cells = [cell('2026-10-15', 10, ['u1'])]) => ({
    ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, sos: [], shortSteps: [],
    firstTarget: null, lastTarget: null, behind: false, familyId: null, onRolls: false,
    steps: [{ step: 'dispatch' as const, on: true, short: false, behindUnits: 0, missingActuals: 0, cells }],
  })
  const data: PlannerResponse = { today: '2026-10-15', start: '2026-10-15', dates: [], people: [], guests: [], lastWeekHasPlan: false, products: [row('A'), row('B')],
    families: [], teams: [], buffer: { teamId: null, weekday: 2, hours: 4 }, hasRhythm: false,
    hours: { people: [], ffs: { hours: [], runs: [], changeovers: [] }, small: { hours: [], units: [], dailyMax: 0 } }, tasks: [], short: [], prepShort: [] }
  const next = withPatches(data, [
    { ourSku: 'A', step: 'dispatch', date: '2026-10-15', assignees: ['u2', 'u1'], addAssignees: true },
    { ourSku: 'A', step: 'dispatch', date: '2026-10-16', plannedUnits: 5 },
  ])
  expect(next.products[1]).toBe(data.products[1])
  expect(next.products[0].steps[0].cells).toEqual([cell('2026-10-15', 10, ['u1', 'u2']), cell('2026-10-16', 5)])
  expect(data.products[0].steps[0].cells).toHaveLength(1)   // the old plan is not mutated (undo diffs it)
})
