import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

// Route-contract for the MIS endpoint. The report itself is covered by test-pnl.ts / smoke-pnl.ts;
// this file locks the HTTP surface: money-gating, the empty-month shape, and month fallback. The old
// `/reports/mis` + `/reports/income-statement` paths (and their single `company` column) were removed
// when the MIS became the per-channel `/reports/pnl` waterfall — this suite tracks the live route.
let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('the MIS is money-gated', async () => {
  const res = await as({ roles: ['packer'], orgId }).get('/api/reports/pnl?month=2026-08')
  expect(res.status).toBe(403)
  expect(res.body.error).toBe('forbidden')

  expectDenied(await as({ roles: ['siever'], orgId }).get('/api/reports/pnl?month=2026-08'), [403])
})

test('empty month returns a zeroed report with no channels', async () => {
  const res = await pm().get('/api/reports/pnl?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.channels).toEqual([])        // no production/revenue → no revenue channels
  expect(res.body.revenue.combined).toBe(0)
  expect(res.body.month).toBe('2026-08')
})

test('month fallback uses current IST month when omitted or malformed', async () => {
  // No month param — falls back to the current IST month (monthOf in routes/reports.ts).
  const resNoMonth = await pm().get('/api/reports/pnl')
  expect(resNoMonth.status).toBe(200)
  expect(Array.isArray(resNoMonth.body.channels)).toBe(true)
  expect(resNoMonth.body.month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)

  // Malformed month param — same fallback, never a 400.
  const resBadMonth = await pm().get('/api/reports/pnl?month=bad')
  expect(resBadMonth.status).toBe(200)
  expect(Array.isArray(resBadMonth.body.channels)).toBe(true)
  expect(resBadMonth.body.month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)
})

test('sku-profit is money-gated and returns a zeroed shape with no demand', async () => {
  const res = await as({ roles: ['packer'], orgId }).get('/api/reports/sku-profit')
  expect(res.status).toBe(403)
  expect(res.body.error).toBe('forbidden')

  const ok = await pm().get('/api/reports/sku-profit?range=last7')
  expect(ok.status).toBe(200)
  expect(ok.body.skus).toEqual([])
  expect(ok.body.totals.profit).toBe(0)
  expect(ok.body.range).toBe('last7')
  expect(typeof ok.body.from).toBe('string')
  expect(typeof ok.body.to).toBe('string')
})

test('sku-profit defaults to last7 when range is omitted', async () => {
  const res = await pm().get('/api/reports/sku-profit')
  expect(res.status).toBe(200)
  expect(res.body.range).toBe('last7')
})
