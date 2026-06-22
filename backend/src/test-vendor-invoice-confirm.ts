// backend/src/test-vendor-invoice-confirm.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as, expectDenied } from './test/http'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

async function seedDraft() {
  const existing = await RawMaterial.create({ orgId: 'A', name: 'Wheat Sharbati', varietyKey: 'sharbati', unitCost: 30, createdBy: 'seed' })
  return VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-7', status: 'review', createdBy: 'seed',
    lines: [
      { description: 'Sharbati 50kg', qty: 500, unit: 'kg', unitCost: 34, gstRate: 5, batchRef: 'B-1',
        rawMaterialId: existing._id, proposedName: 'Wheat Sharbati', proposedVarietyKey: 'sharbati', proposedCategory: 'grain', isNewMaterial: false },
      { description: 'Turmeric bulk', qty: 200, unit: 'kg', unitCost: 90, gstRate: 5, batchRef: 'B-2',
        rawMaterialId: null, proposedName: 'Turmeric', proposedVarietyKey: 'turmeric', proposedCategory: 'additive', isNewMaterial: true },
    ],
  })
}

test('confirm upserts materials+price and creates quarantined lots with unitCost (no ledger row)', async () => {
  await connectDB()
  const d = await seedDraft()
  const res = await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({})
  assert.equal(res.status, 200)
  assert.equal(res.body.lots, 2)

  // existing material price updated; new material created with price
  const sharbati = await RawMaterial.findOne({ orgId: 'A', varietyKey: 'sharbati' }).lean()
  assert.equal(sharbati!.unitCost, 34)
  const turmeric = await RawMaterial.findOne({ orgId: 'A', varietyKey: 'turmeric' }).lean()
  assert.ok(turmeric, 'new material created')
  assert.equal(turmeric!.category, 'additive')

  // two quarantined lots, each carrying its unitCost; NO ledger rows (pending QC)
  const lots = await GrainLot.find({ orgId: 'A' }).lean()
  assert.equal(lots.length, 2)
  assert.ok(lots.every(l => l.status === 'quarantined'))
  assert.deepEqual(lots.map(l => l.unitCost).sort((a, b) => (a! - b!)), [34, 90])
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: 'A' }), 0)

  const fresh = await VendorInvoiceDraft.findById(d._id).lean()
  assert.equal(fresh!.status, 'confirmed')
  assert.ok(fresh!.lines.every(l => l.lotId))
})

test('confirm twice is rejected (draft no longer in review)', async () => {
  await connectDB()
  const d = await seedDraft()
  await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({})
  expectDenied(await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({}), [404])
})
