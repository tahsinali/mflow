import { expect, test } from 'vitest'
import { cellKey, parseCellKey } from './view'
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
