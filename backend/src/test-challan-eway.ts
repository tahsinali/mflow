import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'

test('Challan stores ewayBillNo + externalInvoiceNo', async () => {
  await connectDB()
  await Challan.deleteMany({ orgId: 'eway-test' })
  const c = await Challan.create({
    orgId: 'eway-test', clientGstin: 'G1', createdBy: 'seed', status: 'draft', lines: [],
    ewayBillNo: 'EWB123456789012', externalInvoiceNo: 'ACME/2026/42',
  })
  const reloaded = await Challan.findById(c._id).lean()
  expect(reloaded!.ewayBillNo).toBe('EWB123456789012')
  expect(reloaded!.externalInvoiceNo).toBe('ACME/2026/42')
})
