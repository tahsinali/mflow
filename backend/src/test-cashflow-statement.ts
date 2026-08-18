import { test, expect } from 'vitest'
import { computeCashFlow, redactIncome, type CashFlowInputs, type ResolvedCashLine } from './services/cashFlowStatement'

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

test('redactIncome strips inflows/income-mixed metrics, keeps outflows real (2026-08-19 analyst split)', () => {
  const inp: CashFlowInputs = {
    balanceDelta: 5000,
    lines: [
      L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 10000, tagged: true }),
      L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 3000 }),
      L({ categoryKey: 'capex', categoryLabel: 'Capex', activity: 'investing', direction: 'out', amount: 2000 }),
      L({ categoryKey: null, categoryLabel: '', activity: 'operating', direction: 'in', amount: 500, tagged: false }),
      L({ categoryKey: null, categoryLabel: '', activity: 'operating', direction: 'out', amount: 250, tagged: false }),
    ],
  }
  const full = computeCashFlow(inp)
  const r = redactIncome(full)
  expect(r.redacted).toBe(true)
  // outflows survive untouched — an expense, not income.
  expect(r.operating.outflows).toEqual(full.operating.outflows)
  expect(r.operating.totalOut).toBe(3250) // rent 3000 + untagged out 250
  expect(r.capex).toBe(2000) // investing.totalOut — a pure outflow, never touched
  // income stripped — no inflow line, no inflow total, no figure that mixes both directions.
  expect(r.operating.inflows).toEqual([])
  expect(r.operating.totalIn).toBe(0)
  expect(r.operating.net).toBe(-r.operating.totalOut)
  expect(r.ocf).toBe(0)
  expect(r.fcf).toBe(0)
  expect(r.netChange).toBe(0)
  expect(r.balanceDelta).toBe(0)
  expect(r.discrepancy).toBe(0)
  // only the outflow-direction untagged flag survives — an inflow flag would carry an income amount.
  expect(r.flags).toHaveLength(1)
  expect(r.flags[0].direction).toBe('out')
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
