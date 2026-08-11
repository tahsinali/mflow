import { test, expect } from 'vitest'
import { computeCashFlow, type CashFlowInputs, type ResolvedCashLine } from './services/cashFlowStatement'

const L = (o: Partial<ResolvedCashLine>): ResolvedCashLine => ({
  categoryKey: 'x', categoryLabel: 'X', activity: 'operating', direction: 'in', amount: 0, tagged: true, ...o,
})

test('sections, OCF, capex, FCF, net change, tie-out', () => {
  const inp: CashFlowInputs = {
    balanceDelta: 5000,
    lines: [
      L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 10000 }),
      L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 3000 }),
      L({ categoryKey: 'capex', categoryLabel: 'Capex', activity: 'investing', direction: 'out', amount: 2000 }),
      L({ categoryKey: 'capital_loan_in', categoryLabel: 'Loan in', activity: 'financing', direction: 'in', amount: 1000 }),
      L({ categoryKey: 'loan_repayment', categoryLabel: 'Loan repayment', activity: 'financing', direction: 'out', amount: 1000 }),
    ],
  }
  const r = computeCashFlow(inp)
  expect(r.ocf).toBe(7000)        // 10000 - 3000
  expect(r.capex).toBe(2000)
  expect(r.fcf).toBe(5000)        // 7000 - 2000
  expect(r.financing.net).toBe(0) // 1000 - 1000
  expect(r.netChange).toBe(5000)  // 7000 - 2000 + 0
  expect(r.discrepancy).toBe(0)   // 5000 - 5000
})

test('interest paid tagged operating lands in OCF (US-GAAP)', () => {
  const r = computeCashFlow({ balanceDelta: 0, lines: [
    L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 5000 }),
    L({ categoryKey: 'interest_paid', categoryLabel: 'Interest paid', activity: 'operating', direction: 'out', amount: 800 }),
  ] })
  expect(r.ocf).toBe(4200)          // interest paid reduces OCF, not financing
  expect(r.financing.net).toBe(0)
})

test('same-category lines aggregate; untagged counts as operating and is flagged', () => {
  const r = computeCashFlow({ balanceDelta: 0, lines: [
    L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 100 }),
    L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 50 }),
    L({ categoryKey: null, categoryLabel: '(untagged)', activity: 'operating', direction: 'in', amount: 200, tagged: false }),
  ] })
  const rentOut = r.operating.outflows.find(o => o.label === 'Rent')!
  expect(rentOut.amount).toBe(150) // aggregated
  expect(r.operating.totalIn).toBe(200) // untagged inflow counted in operating
  expect(r.flags).toHaveLength(1)
  expect(r.flags[0]).toMatchObject({ reason: 'untagged', amount: 200 })
})

test('discrepancy surfaces a mis-tag', () => {
  const r = computeCashFlow({ balanceDelta: 999, lines: [
    L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 100 }),
  ] })
  expect(r.netChange).toBe(100)
  expect(r.discrepancy).toBe(-899) // 100 - 999
})
