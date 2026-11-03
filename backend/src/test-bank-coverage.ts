import { test, expect } from 'vitest'
import { monthCoverage, dayEnds } from './services/bankStatementCoverage'

const L = (date: string, direction: 'in' | 'out', amount: number, balanceAfter: number | null) =>
  ({ date: new Date(`${date}T00:00:00.000Z`), direction, amount, balanceAfter })

test('dayEnds is order-independent (newest-first export)', () => {
  // 1000 → +200 → 1200 → -50 → 1150, listed newest first
  const rows = [L('2026-10-02', 'out', 50, 1150), L('2026-10-02', 'in', 200, 1200)]
  expect(dayEnds(rows)).toEqual({ start: 1000, end: 1150 })
})

test('contiguous days: no breaks; empty days are not gaps', () => {
  const c = monthCoverage([
    L('2026-10-01', 'in', 100, 1100),
    L('2026-10-05', 'out', 100, 1000), // 2–4 empty but balance connects
  ], 1000)
  expect(c.days).toEqual({ '2026-10-01': 1, '2026-10-05': 1 })
  expect(c.breaks).toEqual([])
  expect(c.firstDay).toBe('2026-10-01'); expect(c.lastDay).toBe('2026-10-05')
})

test('balance jump between days = missing transactions', () => {
  const c = monthCoverage([
    L('2026-10-01', 'in', 100, 1100),
    L('2026-10-09', 'out', 100, 4900), // starts from 5000, not 1100
  ], 1000)
  expect(c.breaks).toEqual([{ day: '2026-10-09', after: '2026-10-01', expected: 1100, found: 5000 }])
})

test('month starting mid-way breaks against the opening balance', () => {
  const c = monthCoverage([L('2026-10-08', 'in', 100, 2100)], 1000)
  expect(c.breaks[0]).toMatchObject({ day: '2026-10-08', after: null, expected: 1000, found: 2000 })
})

test('no running balance: no gap detection, days still listed', () => {
  const c = monthCoverage([L('2026-10-01', 'in', 100, null)], 1000)
  expect(c.balanceChecked).toBe(false)
  expect(c.breaks).toEqual([])
  expect(c.days['2026-10-01']).toBe(1)
})
