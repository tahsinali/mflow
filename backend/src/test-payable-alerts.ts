import { test, expect } from 'vitest'
import { selectDueAlerts, payableAlertContent, istDayKey, type AlertCandidate } from './services/payableAlerts'

// Thu 16 Jul, 11:30 IST. "today" = 16 Jul IST, "tomorrow" = 17 Jul IST.
const NOW = new Date('2026-07-16T06:00:00.000Z')

const mk = (over: Partial<AlertCandidate>): AlertCandidate => ({
  _id: 'x', amount: 1000, dueDate: null, party: { name: 'Rainier' }, source: { ref: 'PO-1' }, dueAlerts: null, ...over,
})

test('istDayKey buckets a late-evening IST instant into the correct IST calendar day', () => {
  // 16 Jul 23:00 IST = 16 Jul 17:30 UTC → still 16 Jul in IST
  expect(istDayKey(new Date('2026-07-16T17:30:00.000Z'))).toBe('2026-07-16')
  // 16 Jul 19:00 UTC = 17 Jul 00:30 IST → next IST day
  expect(istDayKey(new Date('2026-07-16T19:00:00.000Z'))).toBe('2026-07-17')
})

test('selects T-1 for a payable due tomorrow (IST) and T-0 for one due today', () => {
  const entries = [
    mk({ _id: 'a', dueDate: new Date('2026-07-17T04:00:00.000Z') }), // due 17 Jul IST = tomorrow → dayBefore
    mk({ _id: 'b', dueDate: new Date('2026-07-16T20:00:00.000Z') }), // due 17 Jul IST too (20:00 UTC = 01:30 IST next day)
    mk({ _id: 'c', dueDate: new Date('2026-07-16T04:00:00.000Z') }), // due 16 Jul IST = today → dayOf
  ]
  const got = selectDueAlerts(entries, NOW)
  expect(got.map(g => [g.entry._id, g.milestone])).toEqual([['a', 'dayBefore'], ['b', 'dayBefore'], ['c', 'dayOf']])
})

test('does not select payables due in 2+ days or already overdue', () => {
  const entries = [
    mk({ _id: 'future', dueDate: new Date('2026-07-19T04:00:00.000Z') }), // 3 days out
    mk({ _id: 'overdue', dueDate: new Date('2026-07-14T04:00:00.000Z') }), // past
    mk({ _id: 'nodue', dueDate: null }),
  ]
  expect(selectDueAlerts(entries, NOW)).toEqual([])
})

test('does not re-select a milestone already stamped, but the other milestone still fires', () => {
  const alreadyT1 = mk({ _id: 'a', dueDate: new Date('2026-07-17T04:00:00.000Z'), dueAlerts: { dayBefore: new Date('2026-07-16T03:00:00.000Z') } })
  expect(selectDueAlerts([alreadyT1], NOW)).toEqual([]) // T-1 already sent, not yet T-0

  // Same entry a day later (now = 17 Jul): due today, T-0 not yet stamped → fires
  const nextDay = new Date('2026-07-17T06:00:00.000Z')
  const got = selectDueAlerts([alreadyT1], nextDay)
  expect(got.map(g => [g.entry._id, g.milestone])).toEqual([['a', 'dayOf']])

  // If both stamped, nothing fires
  const bothDone = mk({ _id: 'a', dueDate: new Date('2026-07-17T04:00:00.000Z'), dueAlerts: { dayBefore: new Date(), dayOf: new Date() } })
  expect(selectDueAlerts([bothDone], nextDay)).toEqual([])
})

test('content reads "due tomorrow" for T-1 and "due today" for T-0, with vendor/amount/ref', () => {
  const e = mk({ dueDate: new Date('2026-07-17T04:00:00.000Z') })
  const t1 = payableAlertContent('MillStory', e, 'dayBefore', 'https://mflow.web.app/accounts')
  expect(t1.subject).toContain('due tomorrow')
  expect(t1.subject).toContain('Rainier')
  expect(t1.subject).toContain('PO-1')
  expect(t1.html).toContain('₹1,000')
  const t0 = payableAlertContent('MillStory', e, 'dayOf', 'https://mflow.web.app/accounts')
  expect(t0.subject).toContain('due today')
})
