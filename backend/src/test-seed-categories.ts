import { test, expect } from 'vitest'
import { CHART } from './seed-expense-categories'
import { INCOME } from './seed-income-categories'

const VALID = ['operating', 'investing', 'financing']

test('every seeded category has a valid activity', () => {
  for (const c of [...CHART, ...INCOME]) expect(VALID).toContain((c as any).activity)
})

test('new expense categories present with correct tags (US-GAAP: interest paid → operating)', () => {
  const byKey = Object.fromEntries(CHART.map(c => [c.key, c as any]))
  expect(byKey.capex).toMatchObject({ activity: 'investing', costType: 'excluded' })
  // Principal repayment + owner drawings are financing; interest paid is OPERATING under US GAAP.
  for (const k of ['loan_repayment', 'owner_drawings']) expect(byKey[k]).toMatchObject({ activity: 'financing', costType: 'excluded' })
  expect(byKey.interest_paid).toMatchObject({ activity: 'operating', costType: 'excluded' })
  expect(byKey.gst_taxes).toMatchObject({ activity: 'operating', costType: 'excluded' })
})

test('new income categories present with correct tags', () => {
  const byKey = Object.fromEntries(INCOME.map(c => [c.key, c as any]))
  expect(byKey.asset_sale.activity).toBe('investing')
  expect(byKey.owner_capital_in.activity).toBe('financing')
  expect(byKey.capital_loan_in.activity).toBe('financing')
  expect(byKey.client_receipts.activity).toBe('operating')
  expect(byKey.interest.activity).toBe('operating') // interest RECEIVED → operating
})
