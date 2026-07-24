import { test, expect } from 'vitest'
import { selectDueNudges, nudgeContent, istDayKey, type NudgeCandidate } from './services/dueReminders'

// Thu 16 Jul, 11:30 IST → "today" (IST) = 16 Jul.
const NOW = new Date('2026-07-16T06:00:00.000Z')

const mk = (over: Partial<NudgeCandidate>): NudgeCandidate => ({
  _id: 'x', type: 'payable', amount: 1000, dueDate: null,
  party: { name: 'Rainier' }, source: { ref: 'PO-1' }, lastDueNudgeAt: null, dueNudgeCount: 0, ...over,
})

test('istDayKey buckets a late-evening IST instant into the correct IST calendar day', () => {
  expect(istDayKey(new Date('2026-07-16T17:30:00.000Z'))).toBe('2026-07-16') // 23:00 IST, same day
  expect(istDayKey(new Date('2026-07-16T19:00:00.000Z'))).toBe('2026-07-17') // 00:30 IST, next day
})

test('payables nudge from T-1 onward; receivables only from T+2 (2 days overdue)', () => {
  const entries = [
    mk({ _id: 'ap-overdue', type: 'payable', dueDate: new Date('2026-07-13T04:00:00.000Z') }),      // 3d overdue → yes
    mk({ _id: 'ar-2overdue', type: 'receivable', dueDate: new Date('2026-07-14T04:00:00.000Z') }),  // 2d overdue → T+2, yes
    mk({ _id: 'ar-1overdue', type: 'receivable', dueDate: new Date('2026-07-15T04:00:00.000Z') }),  // 1d overdue → no (grace)
    mk({ _id: 'ar-today', type: 'receivable', dueDate: new Date('2026-07-16T04:00:00.000Z') }),      // due today → no
    mk({ _id: 'ap-tomorrow', type: 'payable', dueDate: new Date('2026-07-17T04:00:00.000Z') }),      // due tomorrow → T-1, yes
    mk({ _id: 'twoOut', type: 'payable', dueDate: new Date('2026-07-18T04:00:00.000Z') }),           // 2 days out → no
    mk({ _id: 'nodue', dueDate: null }),                                                             // undated → no
  ]
  // most-overdue-first: 13 Jul (ap), 14 Jul (ar), 17 Jul (ap)
  expect(selectDueNudges(entries, NOW).map(e => e._id)).toEqual(['ap-overdue', 'ar-2overdue', 'ap-tomorrow'])
})

test('sends at most one nudge per item per IST day', () => {
  const nudgedToday = mk({ _id: 'a', dueDate: new Date('2026-07-13T04:00:00.000Z'), lastDueNudgeAt: new Date('2026-07-16T02:00:00.000Z') })
  expect(selectDueNudges([nudgedToday], NOW)).toEqual([]) // already nudged 16 Jul IST

  const nudgedYesterday = mk({ _id: 'a', dueDate: new Date('2026-07-13T04:00:00.000Z'), lastDueNudgeAt: new Date('2026-07-15T02:00:00.000Z') })
  expect(selectDueNudges([nudgedYesterday], NOW).map(e => e._id)).toEqual(['a']) // yesterday → fires again
})

test('orders most-overdue-first', () => {
  const entries = [
    mk({ _id: 'newer', dueDate: new Date('2026-07-15T04:00:00.000Z') }),
    mk({ _id: 'older', dueDate: new Date('2026-07-10T04:00:00.000Z') }),
  ]
  expect(selectDueNudges(entries, NOW).map(e => e._id)).toEqual(['older', 'newer'])
})

test('payable content: "Payable to", pay wording, days overdue, amount', () => {
  const e = mk({ type: 'payable', amount: 42000, dueDate: new Date('2026-07-13T04:00:00.000Z'), party: { name: 'ABC Traders' }, source: { ref: 'PO-118' } })
  const { subject, html, text } = nudgeContent('MillStory', e, NOW, 'https://mflow.web.app/accounts')
  expect(subject).toContain('Payable to ABC Traders')
  expect(subject).toContain('₹42,000')
  expect(subject).toContain('3 days overdue')
  expect(subject).toContain('PO-118')
  expect(html).toContain('it needs paying')
  expect(text).toContain('Vendor: ABC Traders')
})

test('receivable content: "Receivable from", collect wording, days overdue (fires at T+2)', () => {
  const e = mk({ type: 'receivable', amount: 120000, dueDate: new Date('2026-07-14T04:00:00.000Z'), party: { name: 'FirstClub' }, source: { ref: 'CH-204' } })
  const { subject, html } = nudgeContent('MillStory', e, NOW, 'x')
  expect(subject).toContain('Receivable from FirstClub')
  expect(subject).toContain('2 days overdue')
  expect(html).toContain('follow up with the customer')
})

test('T-1 content is a "due tomorrow" heads-up for payables, not a settle/chase nudge', () => {
  const ap = mk({ type: 'payable', dueDate: new Date('2026-07-17T04:00:00.000Z'), party: { name: 'ABC Traders' } })
  const { subject, html } = nudgeContent('MillStory', ap, NOW, 'x')
  expect(subject).toContain('due tomorrow')
  expect(html).toContain('make sure it is scheduled')
  expect(html).not.toContain('it needs paying') // overdue-only wording absent on T-1
})

test('shows the running reminder number once past the first', () => {
  const first = mk({ dueDate: new Date('2026-07-15T04:00:00.000Z'), dueNudgeCount: 0 })
  expect(nudgeContent('MillStory', first, NOW, 'x').text).not.toContain('Reminder #')
  const fourth = mk({ dueDate: new Date('2026-07-15T04:00:00.000Z'), dueNudgeCount: 3 })
  expect(nudgeContent('MillStory', fourth, NOW, 'x').text).toContain('Reminder #4')
})
