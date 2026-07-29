import { test, expect } from 'vitest'
import { addDays, computeExpiry, parseExpiryDate, notExpiredMatch } from './services/expiry'

// Lot-expiry compute rules (spec 2026-07-29): one expiresAt field, two feeders — a manually-entered
// printed date always wins; otherwise (production/receipt date + shelfLifeDays); else no expiry.

const RECEIVED = new Date('2026-07-01T12:00:00.000Z')

test('manual printed date wins over the shelf-life fallback', () => {
  const manual = new Date('2026-09-15T12:00:00.000Z')
  const out = computeExpiry({ manual, from: RECEIVED, shelfLifeDays: 30 })
  expect(out).toEqual(manual)
})

test('no manual date → received date + shelfLifeDays', () => {
  const out = computeExpiry({ from: RECEIVED, shelfLifeDays: 30 })
  expect(out).toEqual(new Date('2026-07-31T12:00:00.000Z'))
})

test('no manual date and no shelf life → undefined (never expires)', () => {
  expect(computeExpiry({ from: RECEIVED })).toBeUndefined()
  expect(computeExpiry({ from: RECEIVED, shelfLifeDays: null })).toBeUndefined()
  expect(computeExpiry({ from: RECEIVED, shelfLifeDays: 0 })).toBeUndefined()
})

test('an invalid manual date is ignored and falls back to shelf life', () => {
  const out = computeExpiry({ manual: new Date('nonsense'), from: RECEIVED, shelfLifeDays: 10 })
  expect(out).toEqual(new Date('2026-07-11T12:00:00.000Z'))
})

test('addDays does UTC date math (no tz/DST drift across a day boundary)', () => {
  expect(addDays(new Date('2026-03-08T12:00:00.000Z'), 1)).toEqual(new Date('2026-03-09T12:00:00.000Z'))
  expect(addDays(new Date('2026-12-31T12:00:00.000Z'), 1)).toEqual(new Date('2027-01-01T12:00:00.000Z'))
})

test('parseExpiryDate anchors a date-only string at UTC noon and rejects junk', () => {
  expect(parseExpiryDate('2026-08-20')).toEqual(new Date('2026-08-20T12:00:00.000Z'))
  expect(parseExpiryDate('')).toBeUndefined()
  expect(parseExpiryDate(null)).toBeUndefined()
  expect(parseExpiryDate('not-a-date')).toBeUndefined()
})

test('notExpiredMatch keeps unset/null/future and would exclude a past expiry', () => {
  const now = new Date('2026-07-15T12:00:00.000Z')
  const m = notExpiredMatch(now) as { $or: Record<string, unknown>[] }
  // matches lots with no expiry field, null expiry, or an expiry strictly after now
  expect(m.$or).toContainEqual({ expiresAt: { $exists: false } })
  expect(m.$or).toContainEqual({ expiresAt: null })
  expect(m.$or).toContainEqual({ expiresAt: { $gt: now } })
})
