import { test } from 'vitest'
import assert from 'assert'
import { normalizeInvoice } from './services/vendorInvoiceParse'

test('normalizeInvoice drops junk lines and coerces numbers', () => {
  const out = normalizeInvoice({
    vendorName: 'Rainier Foods', vendorGstin: '29ABCDE1234F1Z5', invoiceNumber: 'INV-7', date: '2026-06-20',
    lines: [
      { description: 'Sharbati Wheat 50kg bag', qty: 10, unit: 'bag', unitCost: 1600, hsn: '1001', gstRate: 5, batchRef: 'B-1' },
      { description: '', qty: 5, unit: 'kg', unitCost: 10, gstRate: 5 },        // no description → dropped
      { description: 'Turmeric', qty: NaN as unknown as number, unit: 'kg', unitCost: 200, gstRate: 5 }, // bad qty → dropped
      { description: 'Coriander', qty: 20, unit: 'kg', unitCost: -3, gstRate: null }, // negative cost → null
    ],
  })
  assert.equal(out.lines.length, 2)
  assert.equal(out.lines[0].unitCost, 1600)
  assert.equal(out.lines[1].unitCost, null)   // negative coerced to null
})
