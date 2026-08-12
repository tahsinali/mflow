import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'
import Organization from './models/Organization'
import BankStatement from './models/BankStatement'
import { computeCashFlowStatement } from './services/cashFlowStatement'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seed() {
  await Organization.updateOne({ slug: orgId }, { $set: {
    'settings.expenseCategories': [
      { key: 'rent', label: 'Rent', costType: 'overhead', activity: 'operating' },
      { key: 'capex', label: 'Capex', costType: 'excluded', activity: 'investing' },
      { key: 'loan_repayment', label: 'Loan repayment', costType: 'excluded', activity: 'financing' },
    ],
    'settings.incomeCategories': [
      { key: 'client_receipts', label: 'Client receipts', activity: 'operating' },
    ],
    'settings.bankAccounts': [{ label: 'HDFC Current', active: true }, { label: 'ICICI', active: true }],
  } })
  await BankStatement.create({
    orgId, month: '2026-08', accountLabel: 'HDFC Current', status: 'committed',
    openingBalance: 0, closingBalance: 4000, uploadedBy: 'u',
    lines: [
      { direction: 'in', amount: 10000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts' },
      { direction: 'out', amount: 3000, categoryKey: 'rent', categoryLabel: 'Rent' },
      { direction: 'out', amount: 2000, categoryKey: 'capex', categoryLabel: 'Capex' },
      { direction: 'out', amount: 1000, categoryKey: 'loan_repayment', categoryLabel: 'Loan repayment' },
      { direction: 'out', amount: 500, categoryKey: null, categoryLabel: '', description: 'UPI/9876/UNKNOWN', counterparty: 'PhonePe' }, // untagged → operating + flag (carries narration)
      { direction: 'in', amount: 999, categoryKey: 'xfer', categoryLabel: 'Xfer', isTransfer: true }, // excluded
    ],
  })
}

test('cash-flow is money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/cash-flow?month=2026-08'))
})

test('builds OCF/FCF/sections, excludes transfers, flags untagged, ties out', async () => {
  await seed()
  const rep = await computeCashFlowStatement(orgId, '2026-08')
  // operating: in 10000, out 3000 (rent) + 500 (untagged) = 3500 → net 6500
  expect(rep.ocf).toBe(6500)
  expect(rep.capex).toBe(2000)
  expect(rep.fcf).toBe(4500)
  expect(rep.financing.net).toBe(-1000)
  expect(rep.netChange).toBe(3500)          // 6500 - 2000 - 1000
  expect(rep.balanceDelta).toBe(4000)        // 4000 - 0
  expect(rep.discrepancy).toBe(-500)         // 3500 - 4000 (the untagged/misc gap is visible)
  expect(rep.flags).toHaveLength(1)
  expect(rep.flags[0].description).toBe('UPI/9876/UNKNOWN')   // bank narration carried through
  expect(rep.flags[0].counterparty).toBe('PhonePe')
  expect(rep.accountsMissing).toContain('ICICI')
})

test('route returns the statement for a money role', async () => {
  await seed()
  const res = await pm().get('/api/reports/cash-flow?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.fcf).toBe(4500)
  expect(res.body.month).toBe('2026-08')
})
