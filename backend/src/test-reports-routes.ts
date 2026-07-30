import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('reports are money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/mis?month=2026-08'))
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
})
