import { test, expect } from 'vitest'
import {
  financeSnapshot, shouldRemind, internalDigestContent, clientDunningContent,
  type SnapEntry, type DigestLine,
} from './services/financeDigest'
import { sendResendEmail, dedupeEmails } from './services/email'

const NOW = new Date('2026-07-16T06:00:00.000Z') // Thu 16 Jul, 11:30 IST → IST day starts 15 Jul 18:30 UTC

test('financeSnapshot splits open entries into outstanding, next-7-day, and overdue buckets', () => {
  const entries: SnapEntry[] = [
    { type: 'receivable', status: 'open', amount: 100, dueDate: new Date('2026-07-10') }, // overdue in
    { type: 'receivable', status: 'open', amount: 300, dueDate: new Date('2026-07-18') }, // in 7d
    { type: 'receivable', status: 'open', amount: 500, dueDate: new Date('2026-08-30') }, // outstanding only (beyond 7d)
    { type: 'payable',    status: 'open', amount: 40,  dueDate: new Date('2026-07-08') }, // overdue out
    { type: 'payable',    status: 'open', amount: 450, dueDate: new Date('2026-07-19') }, // out 7d
    { type: 'payable',    status: 'committed', amount: 999, dueDate: null },              // committed pipeline
    { type: 'receivable', status: 'settled', amount: 777, dueDate: new Date('2026-07-18') }, // ignored
  ]
  const s = financeSnapshot(entries, NOW)
  expect(s.arOutstanding).toBe(100 + 300 + 500)
  expect(s.apDue).toBe(40 + 450)
  expect(s.committed).toBe(999)
  expect(s.in7).toBe(300)
  expect(s.out7).toBe(450)
  expect(s.overdueIn).toBe(100)
  expect(s.overdueOut).toBe(40)
})

test('financeSnapshot treats an invoice due today as upcoming, not overdue', () => {
  // Due 16 Jul 00:00 UTC — falls inside the current IST day (started 15 Jul 18:30 UTC), so upcoming.
  const s = financeSnapshot([{ type: 'receivable', status: 'open', amount: 50, dueDate: new Date('2026-07-16T00:00:00Z') }], NOW)
  expect(s.overdueIn).toBe(0)
  expect(s.in7).toBe(50)
})

test('shouldRemind gates on the anti-spam window', () => {
  expect(shouldRemind(null, NOW)).toBe(true)
  expect(shouldRemind(new Date('2026-07-14T06:00:00Z'), NOW)).toBe(false)      // 2 days ago → too soon
  expect(shouldRemind(new Date('2026-07-10T06:00:00Z'), NOW)).toBe(true)       // 6 days ago → ok
  expect(shouldRemind(new Date('2026-07-11T06:00:00Z'), NOW, 5)).toBe(true)    // exactly 5 days → ok
})

test('internalDigestContent renders totals, projected balance, and line tables', () => {
  const snapshot = financeSnapshot([
    { type: 'receivable', status: 'open', amount: 300, dueDate: new Date('2026-07-18') },
    { type: 'payable', status: 'open', amount: 450, dueDate: new Date('2026-07-19') },
    { type: 'payable', status: 'committed', amount: 999, dueDate: null },
  ], NOW)
  const line: DigestLine = { party: 'Acme <Foods>', ref: 'CH-1', amount: 300, dueDate: new Date('2026-07-18') }
  const { subject, html, text } = internalDigestContent({
    orgName: 'MillStory', snapshot, projectedBalance: 12345, appUrl: 'https://mflow.web.app/accounts',
    overdueIn: [], dueSoonIn: [line], overdueOut: [], dueSoonOut: [],
  })
  expect(subject).toContain('Cash digest')
  expect(html).toContain('Projected balance')
  expect(html).toContain('Acme &lt;Foods&gt;')           // HTML-escaped party name
  expect(html).toContain('/accounts')
  expect(text).toContain('Projected balance once dues clear')
  expect(text).toContain('CH-1')
})

test('internalDigestContent omits projected balance when no opening balance is set', () => {
  const snapshot = financeSnapshot([], NOW)
  const { html } = internalDigestContent({
    orgName: 'MillStory', snapshot, projectedBalance: null, appUrl: 'x',
    overdueIn: [], dueSoonIn: [], overdueOut: [], dueSoonOut: [],
  })
  expect(html).not.toContain('Projected balance')
})

test('clientDunningContent lists invoices, flags overdue, totals the amount', () => {
  const lines: DigestLine[] = [
    { party: 'Acme', ref: 'CH-1', amount: 300, dueDate: new Date('2026-07-10') }, // overdue
    { party: 'Acme', ref: 'CH-2', amount: 200, dueDate: new Date('2026-07-25') }, // upcoming
  ]
  const { subject, html, text } = clientDunningContent('Acme Foods', 'MillStory', lines, NOW)
  expect(subject).toContain('₹500')
  expect(html).toContain('(overdue)')
  expect(html).toContain('CH-1')
  expect(html).toContain('CH-2')
  expect(text).toContain('Total outstanding: ₹500')
})

test('sendResendEmail is a no-op (returns false) without RESEND_API_KEY', async () => {
  const prev = process.env.RESEND_API_KEY
  delete process.env.RESEND_API_KEY
  expect(await sendResendEmail(['a@b.com'], 's', 'h', 't')).toBe(false)
  if (prev) process.env.RESEND_API_KEY = prev
})

test('dedupeEmails validates + de-duplicates case-insensitively', () => {
  expect(dedupeEmails(['A@B.com', 'a@b.com', 'bad', '', undefined, 'c@d.io'])).toEqual(['a@b.com', 'c@d.io'])
})
