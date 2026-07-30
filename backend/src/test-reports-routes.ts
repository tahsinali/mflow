import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('reports are money-gated', async () => {
  // Verify non-money roles get 403 forbidden
  const res = await as({ roles: ['packer'], orgId }).get('/api/reports/mis?month=2026-08')
  expect(res.status).toBe(403)
  expect(res.body.error).toBe('forbidden')

  expectDenied(await as({ roles: ['siever'], orgId }).get('/api/reports/income-statement?month=2026-08'))
})

test('empty month returns a zeroed company row and empty channels', async () => {
  const res = await pm().get('/api/reports/mis?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.channels).toEqual([])
  expect(res.body.company.netRevenue).toBe(0)
})

test('income-statement returns only the company column', async () => {
  const res = await pm().get('/api/reports/income-statement?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.company).toBeDefined()
  expect(res.body.company.channel).toBe('__company__')
  expect(res.body.month).toBe('2026-08')
  expect(res.body.channels).toBeUndefined()
})

test('month fallback uses current IST month when omitted or malformed', async () => {
  // No month param — should use current IST month
  const resNoMonth = await pm().get('/api/reports/mis')
  expect(resNoMonth.status).toBe(200)
  expect(resNoMonth.body.company).toBeDefined()
  expect(Array.isArray(resNoMonth.body.channels)).toBe(true)

  // Malformed month param — should fall back to current IST month
  const resBadMonth = await pm().get('/api/reports/mis?month=bad')
  expect(resBadMonth.status).toBe(200)
  expect(resBadMonth.body.company).toBeDefined()
  expect(Array.isArray(resBadMonth.body.channels)).toBe(true)
})
