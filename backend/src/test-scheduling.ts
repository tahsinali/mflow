import { test } from 'vitest'
import assert from 'assert'
import { subtractWorkingDays, computeStageDueDates } from './services/scheduling'

test('scheduling helper pure-function assertions', () => {
  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const sunOff = { weeklyOffDays: [0], holidays: [] as string[] }

  // 2026-06-17 is a Wednesday. 2 working days back (Sun off) = Mon 2026-06-15.
  assert.equal(iso(subtractWorkingDays('2026-06-17', 2, sunOff)), '2026-06-15')

  // Crossing a Sunday: Mon 2026-06-22 minus 1 working day -> Sat 2026-06-20 (Sun skipped; Sat works).
  assert.equal(iso(subtractWorkingDays('2026-06-22', 1, sunOff)), '2026-06-20')

  // Holiday skip: 2026-06-16 (Tue) is a holiday; 06-17 minus 1 wd -> 06-15.
  assert.equal(iso(subtractWorkingDays('2026-06-17', 1, { weeklyOffDays: [0], holidays: ['2026-06-16'] })), '2026-06-15')

  // Offset 0 returns the dispatch date unchanged.
  assert.equal(iso(subtractWorkingDays('2026-06-21', 0, sunOff)), '2026-06-21') // even a Sunday

  const settings = { leadTimeOffsetDays: { milling: 2, sieving: 2, packing: 1, dispatch: 0 }, weeklyOffDays: [0], holidays: [] as string[] }

  // Rush: dispatch today (06-17), mill -2 -> would be in the past -> clamps to today + rushClamped.
  const rush = computeStageDueDates('2026-06-17', settings, '2026-06-17')
  assert.equal(rush.rushClamped, true)
  assert.equal(iso(rush.dueByStage.milling), '2026-06-17')
  assert.equal(iso(rush.dueByStage.dispatch), '2026-06-17')

  // Normal: dispatch Fri 2026-06-26; mill -2 wd = Wed 06-24, pack -1 wd = Thu 06-25, dispatch = 06-26.
  const normal = computeStageDueDates('2026-06-26', settings, '2026-06-17')
  assert.equal(normal.rushClamped, false)
  assert.equal(iso(normal.dueByStage.milling), '2026-06-24')
  assert.equal(iso(normal.dueByStage.packing), '2026-06-25')
  assert.equal(iso(normal.dueByStage.dispatch), '2026-06-26')
})
