// backend/src/test-vendor-invoice-draft-model.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'

test('VendorInvoiceDraft round-trips header + lines', async () => {
  await connectDB()
  const d = await VendorInvoiceDraft.create({
    orgId: 'qa', contentHash: 'h1', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-7',
    createdBy: 'qa',
    lines: [{ description: 'Sharbati 50kg', qty: 10, unit: 'bag', unitCost: 1600, gstRate: 5,
      proposedName: 'Wheat Sharbati', proposedVarietyKey: 'wheat', proposedCategory: 'grain', isNewMaterial: true }],
  })
  const fresh = await VendorInvoiceDraft.findById(d._id).lean()
  assert.equal(fresh!.status, 'review')           // default
  assert.equal(fresh!.lines[0].proposedVarietyKey, 'wheat')
  assert.equal(fresh!.lines[0].isNewMaterial, true)
})
