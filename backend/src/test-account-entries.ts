import { test, expect } from 'vitest'
import { resolveTermsDays, dueFrom } from './services/accountEntries'

// Pure term-resolution + due-date helpers (DB generation is covered in test-accounts-hooks).

test('resolveTermsDays prefers the party term, falls back to the org default', () => {
  const defaults = { receivable: 7, payable: 30 }
  expect(resolveTermsDays('receivable', 15, defaults)).toBe(15)
  expect(resolveTermsDays('receivable', null, defaults)).toBe(7)
  expect(resolveTermsDays('payable', undefined, defaults)).toBe(30)
  expect(resolveTermsDays('payable', 0, defaults)).toBe(0) // explicit 0 = pay on receipt, not "unset"
})

test('dueFrom adds whole days', () => {
  expect(dueFrom(new Date('2026-07-01T00:00:00Z'), 15).toISOString()).toBe('2026-07-16T00:00:00.000Z')
})
