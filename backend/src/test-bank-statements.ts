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
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'xfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
    },
  })
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.incomeCategories[0].key).toBe('client_receipts')
  expect(org.settings.expenseCategories[0].isTransfer).toBe(true)
})
