import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import { as, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const acc = () => as({ uid: 'acc', roles: ['accountant'], orgId, displayName: 'Accountant' })
const miller = () => as({ uid: 'm', roles: ['miller'], orgId, displayName: 'Mel' })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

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
