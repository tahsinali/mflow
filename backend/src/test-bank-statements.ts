import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import { as, makeOrg } from './test/http'
import { normalizeParsedStatement } from './services/bankStatementParse'
import BankStatement from './models/BankStatement'
import CounterpartyMapping from './models/CounterpartyMapping'

let orgId: string
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const acc = () => as({ uid: 'acc', roles: ['accountant'], orgId, displayName: 'Accountant' })
const miller = () => as({ uid: 'm', roles: ['miller'], orgId, displayName: 'Mel' })

beforeEach(async () => {
  await connectDB(); orgId = await makeOrg()
  await BankStatement.syncIndexes()  // ensure the unique (orgId, month, accountLabel) index enforces the reject
})

test('Organization accepts incomeCategories + expense isTransfer', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [
        { key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false },
        { key: 'other_income', label: 'Other income' }, // omit active/isTransfer -> should default
      ],
      'settings.expenseCategories': [{ key: 'xfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
    },
  })
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  const [receipts, other] = org.settings.incomeCategories
  expect(receipts.key).toBe('client_receipts')
  expect(org.settings.expenseCategories[0].isTransfer).toBe(true)

  // Defaults apply when active/isTransfer are omitted on insert.
  expect(other.key).toBe('other_income')
  expect(other.active).toBe(true)
  expect(other.isTransfer).toBe(false)

  // Income category subdocs must not carry an implicit _id (schema declared with { _id: false }).
  expect(receipts._id).toBeUndefined()
  expect(other._id).toBeUndefined()
})

test('normalizeParsedStatement shapes and cleans raw Claude output', () => {
  const out = normalizeParsedStatement({
    month: ' 2026-07 ', accountLabel: 'HDFC Current',
    openingBalance: '1000', closingBalance: 2500,
    lines: [
      { date: '2026-07-05', description: 'NEFT ACME', counterparty: ' Acme Foods ', direction: 'credit', amount: '420000', suggestedCategory: 'Client receipts' }, // valid direction, lowercase 'credit' -> in
      { date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'DEBIT', amount: 45000 }, // valid direction, uppercase 'DEBIT' -> out
      { description: 'no amount', direction: 'out' },                                                            // dropped: missing amount
      { date: '2026-07-09', description: 'x', direction: 'out', amount: -22000 },                                // abs()
      { date: '2026-07-10', description: 'sideways payment', direction: 'sideways', amount: 100 },               // dropped: unmappable direction
      { date: '2026-07-11', description: 'no direction field', amount: 200 },                                    // dropped: missing direction
    ],
  })
  expect(out.month).toBe('2026-07')
  expect(out.openingBalance).toBe(1000)
  expect(out.lines).toHaveLength(3)
  expect(out.lines[0].direction).toBe('in')  // credit → in (case-insensitive)
  expect(out.lines[0].counterparty).toBe('Acme Foods')
  expect(out.lines[1].direction).toBe('out') // DEBIT → out (case-insensitive)
  expect(out.lines[2].amount).toBe(22000)    // abs
})

test('normalizeParsedStatement nulls a malformed or absent month', () => {
  expect(normalizeParsedStatement({ month: '2026/07', lines: [] }).month).toBeNull()   // wrong separator
  expect(normalizeParsedStatement({ month: 'July 2026', lines: [] }).month).toBeNull() // not YYYY-MM shape
  expect(normalizeParsedStatement({ lines: [] }).month).toBeNull()                     // absent
})

test('BankStatement persists embedded lines + unique on (org,month,account)', async () => {
  await BankStatement.create({
    orgId, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 2000,
    status: 'committed', uploadedBy: 'pm',
    lines: [{ date: new Date('2026-07-05'), description: 'x', direction: 'in', amount: 420000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false, source: 'parsed' }],
  })
  await expect(BankStatement.create({ orgId, month: '2026-07', accountLabel: 'HDFC', uploadedBy: 'pm' }))
    .rejects.toThrow() // duplicate key
  await CounterpartyMapping.updateOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' },
    { $set: { categoryKey: 'client_receipts', categoryLabel: 'Client receipts', updatedBy: 'pm' } }, { upsert: true })
  const m = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' }).lean() as any
  expect(m.categoryKey).toBe('client_receipts')
})
