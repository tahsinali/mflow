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

test('empty month returns a zeroed report with only the DTC column', async () => {
  const res = await pm().get('/api/reports/pnl?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.channels).toEqual([{ key: 'dtc', name: 'DTC' }])   // no B2B revenue; DTC is always there to type into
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

test('sku-profit accepts a basis and refuses an unknown one', async () => {
  const asked = await pm().get('/api/reports/sku-profit?basis=dispatched')
  expect(asked.status).toBe(200)
  expect(asked.body.basis).toBe('dispatched')
  expect((await pm().get('/api/reports/sku-profit')).body.basis).toBe('ordered')
  expect((await pm().get('/api/reports/sku-profit?basis=nope')).status).toBe(400)
})

// analyst does NOT get MIS or sku-profit — both are revenue/profit reports with nothing left to
// show once income is hidden (2026-08-19, see services/roles.ts / navItems.ts for the reasoning).
test('analyst is denied the MIS and sku-profit — no partial view makes sense for a profit report', async () => {
  expectDenied(await as({ roles: ['analyst'], orgId }).get('/api/reports/pnl?month=2026-08'), [403])
  expectDenied(await as({ roles: ['analyst'], orgId }).get('/api/reports/sku-profit'), [403])
})

// Cash Flow Statement DOES extend to analyst — outflows are an expense, so the redacted view is
// coherent (unlike MIS/sku-profit above). money() roles get the real, un-redacted statement.
test('cash-flow: money roles get the real statement, analyst gets it income-redacted, others denied', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/cash-flow?month=2026-08'), [403])

  const full = await pm().get('/api/reports/cash-flow?month=2026-08')
  expect(full.status).toBe(200)
  expect(full.body.redacted).toBeUndefined()

  const redacted = await as({ roles: ['analyst'], orgId }).get('/api/reports/cash-flow?month=2026-08')
  expect(redacted.status).toBe(200)
  expect(redacted.body.redacted).toBe(true)
  expect(redacted.body.operating.inflows).toEqual([])
  expect(redacted.body.ocf).toBe(0)
  expect(redacted.body.fcf).toBe(0)
  expect(redacted.body.netChange).toBe(0)
  expect(redacted.body.balanceDelta).toBe(0)
})

test('MIS Excel: money-gated, a workbook with a Summary and a sheet per month, range validated', async () => {
  expect((await as({ roles: ['packer'], orgId }).get('/api/reports/pnl/xlsx?from=2026-08&to=2026-09')).status).toBe(403)

  const res = await pm().get('/api/reports/pnl/xlsx?from=2026-11&to=2027-01').buffer(true)
    .parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (c: Buffer) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))) })
  expect(res.status).toBe(200)
  expect(res.headers['content-type']).toContain('spreadsheetml')
  expect(res.headers['content-disposition']).toContain('MIS 2026-11 to 2027-01.xlsx')
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(res.body)
  expect(wb.worksheets.map(w => w.name)).toEqual(['Summary', 'Nov 2026', 'Dec 2026', 'Jan 2027'])   // crosses the year
  expect([5, 6, 7, 8].map(i => wb.worksheets[0].getCell(i, 1).value)).toEqual(['Product Sales (incl. GST)', 'Less: GST', 'By-Product Sales', 'Revenue'])

  expect((await pm().get('/api/reports/pnl/xlsx?from=2026-09&to=2026-08')).status).toBe(400)
  expect((await pm().get('/api/reports/pnl/xlsx?from=2025-01&to=2026-01')).body.error).toBe('too_many_months')
})
