import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { coverageDigestContent, claimCoverageDigestDay, type CoverageDigestLine } from './services/coverageDigest'
import { makeOrg } from './test/http'

const lines: CoverageDigestLine[] = [
  { poNumber: 'PO-1201', dueDate: '2026-08-12T04:00:00.000Z', message: "PO-1201 can't be filled from stock — short 500 Maida (grain) +2 more" },
  { poNumber: 'PO-1188', dueDate: '2026-08-13T04:00:00.000Z', message: "PO-1188 can't be filled from stock — short 120 pouches" },
]

test('subject counts the uncoverable POs and names the org', () => {
  expect(coverageDigestContent('MillStory', lines, 'x').subject).toBe("⚠ 2 POs can't be filled from stock · MillStory")
  expect(coverageDigestContent('MillStory', lines.slice(0, 1), 'x').subject).toBe("⚠ 1 PO can't be filled from stock · MillStory")
})

test('body lists every PO with its due date and shortfall (message prefix stripped)', () => {
  const { html, text } = coverageDigestContent('MillStory', lines, 'https://mflow.web.app/flags')
  expect(html).toContain('PO-1201')
  expect(html).toContain('due 12/08/2026')
  expect(html).toContain('short 500 Maida (grain) +2 more') // the "PO-xxxx can't be filled — " prefix is stripped
  expect(html).not.toContain("PO-1201 can't be filled from stock —") // prefix removed in the row
  expect(text).toContain('PO-1188 · due 13/08/2026 · short 120 pouches')
  expect(html).toContain('/flags')
})

test('escapes HTML in PO fields', () => {
  const { html } = coverageDigestContent('Org', [{ poNumber: 'PO<1>', dueDate: '', message: "x — short & <b>stuff</b>" }], 'x')
  expect(html).toContain('PO&lt;1&gt;')
  expect(html).toContain('short &amp; &lt;b&gt;stuff&lt;/b&gt;')
  expect(html).not.toContain('<b>stuff</b>')
})

test('claimCoverageDigestDay allows one send per org per day, then re-allows the next day', async () => {
  await connectDB()
  const orgId = await makeOrg()
  expect(await claimCoverageDigestDay(orgId, '2026-08-08')).toBe(true)   // first tick today wins
  expect(await claimCoverageDigestDay(orgId, '2026-08-08')).toBe(false)  // every later 10-min tick today is blocked
  expect(await claimCoverageDigestDay(orgId, '2026-08-08')).toBe(false)
  expect(await claimCoverageDigestDay(orgId, '2026-08-09')).toBe(true)   // next day re-opens
})

test('claimCoverageDigestDay is per-org (one org claiming does not block another)', async () => {
  await connectDB()
  const [a, b] = [await makeOrg(), await makeOrg()]
  expect(await claimCoverageDigestDay(a, '2026-08-08')).toBe(true)
  expect(await claimCoverageDigestDay(b, '2026-08-08')).toBe(true)
})

beforeEach(async () => { await connectDB() })
