import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import { makeLocals, isReadOnlyBlocked } from './middleware/auth'

// The CA's view-only login (auditor): reads what accountant reads, writes nothing, and is kept off
// Cash Flow Statement and Profit Contribution.

let orgId: string
const auditor = () => as({ roles: ['auditor'], orgId })
const accountant = () => as({ roles: ['accountant'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('auditor reads as accountant and is read-only', () => {
  const l = makeLocals({ roles: ['auditor'], orgId: 'x' })
  expect(l.roles).toEqual(['auditor', 'accountant'])
  expect(l.role).toBe('auditor')
  expect(l.readOnly).toBe(true)
  expect(makeLocals({ roles: ['accountant'], orgId: 'x' }).readOnly).toBe(false)
})

test('only reads and the allowlisted writes get through', () => {
  expect(isReadOnlyBlocked('GET', '/api/payments')).toBe(false)
  expect(isReadOnlyBlocked('POST', '/api/payments/confirm')).toBe(true)
  expect(isReadOnlyBlocked('PATCH', '/api/reimbursements/abc/approve')).toBe(true)
  expect(isReadOnlyBlocked('DELETE', '/api/expenses/abc')).toBe(true)
  expect(isReadOnlyBlocked('PATCH', '/api/users/me/password')).toBe(false)
  expect(isReadOnlyBlocked('POST', '/api/credit-notes/export')).toBe(false)
  expect(isReadOnlyBlocked('POST', '/api/credit-notes/upload')).toBe(true)
})

test('auditor sees the ledger but every write is refused', async () => {
  expect((await auditor().get('/api/accounts/cashflow')).status).toBe(200)
  const w = await auditor().patch('/api/accounts/opening-balance').send({ cashOnHand: 1 })
  expect(w.status).toBe(403)
  expect(w.body.error).toBe('read_only')
  expect((await auditor().post('/api/bank-statements/commit').send({})).body.error).toBe('read_only')
  expect((await auditor().post('/api/reimbursements').send({})).body.error).toBe('read_only')
})

test('auditor is kept off Cash Flow Statement and Profit Contribution; accountant is not', async () => {
  expect((await auditor().get('/api/reports/cash-flow')).status).toBe(403)
  expect((await auditor().get('/api/reports/sku-profit')).status).toBe(403)
  expect((await accountant().get('/api/reports/cash-flow')).status).not.toBe(403)
})
