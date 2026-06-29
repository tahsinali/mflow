import mongoose from 'mongoose'
import { beforeAll, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import Vendor from './models/Vendor'
import { recordWhiteLabelReceipt } from './services/finishedGoods'

const ORG = 'org-wl-receipt'
beforeAll(async () => { await connectDB() })

it('mints a white-label lot + a received ledger row', async () => {
  const lot = await recordWhiteLabelReceipt(ORG, { clientSku: 'MK-200', productLabel: 'Makhana 200g', qty: 1000, batchCode: 'VEND-MK-1', supplierBatchRef: 'SBR-9' }, 'u')
  expect(lot.get('source')).toBe('white_label')
  const rows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot._id }).lean()
  expect(rows).toHaveLength(1)
  expect(rows[0].reason).toBe('received')
  expect(rows[0].delta).toBe(1000)
})

it('same-org vendor is stored on the lot', async () => {
  const ORG2 = 'org-wl-receipt-vendor'
  const vendor = await Vendor.create({ orgId: ORG2, name: 'Good Vendor', createdBy: 'seed' })
  const lot = await recordWhiteLabelReceipt(ORG2, { clientSku: 'MK-200', productLabel: 'Makhana 200g', qty: 100, batchCode: 'V-001', vendorId: String(vendor._id) }, 'u')
  expect(String(lot.get('vendorId'))).toBe(String(vendor._id))
})

it('cross-org vendorId is silently dropped — lot stores no vendorId', async () => {
  const ORG3 = 'org-wl-receipt-xorg'
  const OTHER_ORG = 'org-other-vendor'
  const foreignVendor = await Vendor.create({ orgId: OTHER_ORG, name: 'Foreign Vendor', createdBy: 'seed' })
  const lot = await recordWhiteLabelReceipt(ORG3, { clientSku: 'MK-200', productLabel: 'Makhana 200g', qty: 100, batchCode: 'V-002', vendorId: String(foreignVendor._id) }, 'u')
  expect(lot.get('vendorId')).toBeUndefined()
})
