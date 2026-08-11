import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('activity persists on expense + income categories; invalid coerced to operating', async () => {
  await pm().patch('/api/admin/scheduling-config').send({
    expenseCategories: [
      { key: 'capex', label: 'Capex', costType: 'excluded', activity: 'investing' },
      { key: 'rent', label: 'Rent', costType: 'overhead', activity: 'bogus' }, // → operating
    ],
    incomeCategories: [
      { key: 'capital_loan_in', label: 'Capital / Loan in', activity: 'financing' },
      { key: 'client_receipts', label: 'Client receipts' }, // default operating
    ],
  })
  const cfg = (await pm().get('/api/admin/scheduling-config')).body
  const exp = Object.fromEntries(cfg.expenseCategories.map((c: any) => [c.key, c.activity]))
  const inc = Object.fromEntries(cfg.incomeCategories.map((c: any) => [c.key, c.activity]))
  expect(exp.capex).toBe('investing')
  expect(exp.rent).toBe('operating')       // invalid coerced
  expect(inc.capital_loan_in).toBe('financing')
  expect(inc.client_receipts).toBe('operating') // default
})

test('scheduling-config category write is admin/money gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).patch('/api/admin/scheduling-config').send({ incomeCategories: [] }))
})
