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

// Fix #2 — existing material name must not be overwritten; price must be updated.
test('confirm does not overwrite existing material name (Fix #2)', async () => {
  await connectDB()
  const existing = await RawMaterial.create({
    orgId: 'A', name: 'Wheat Sharbati', varietyKey: 'sharbati-fix2', unitCost: 30, createdBy: 'seed',
  })
  const draft = await VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-F2', status: 'review', createdBy: 'seed',
    lines: [
      { description: 'Sharbati 50kg bag', qty: 100, unit: 'kg', unitCost: 34, gstRate: 5, batchRef: 'B-F2',
        rawMaterialId: existing._id, proposedName: 'Sharbati 50kg bag', proposedVarietyKey: 'sharbati-fix2',
        proposedCategory: 'grain', isNewMaterial: false },
    ],
  })
  const res = await as(INV).post(`/api/vendor-invoices/${draft._id}/confirm`).send({})
  assert.equal(res.status, 200)
  const mat = await RawMaterial.findById(existing._id).lean()
  assert.equal(mat!.name, 'Wheat Sharbati', 'name must not be overwritten')
  assert.equal(mat!.unitCost, 34, 'price must be updated')
})

// Fix #1 — rawMaterialId is authoritative; proposedVarietyKey must not create a stray material.
test('confirm uses rawMaterialId over proposedVarietyKey (Fix #1)', async () => {
  await connectDB()
  const matA = await RawMaterial.create({
    orgId: 'A', name: 'Wheat Sharbati', varietyKey: 'sharbati-fix1', unitCost: 30, createdBy: 'seed',
  })
  const draft = await VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-F1', status: 'review', createdBy: 'seed',
    lines: [
      { description: 'Sharbati bulk', qty: 200, unit: 'kg', unitCost: 38, gstRate: 5, batchRef: 'B-F1',
        rawMaterialId: matA._id, proposedName: 'Wheat Sharbati', proposedVarietyKey: 'somethingelse',
        proposedCategory: 'grain', isNewMaterial: false },
    ],
  })
  const res = await as(INV).post(`/api/vendor-invoices/${draft._id}/confirm`).send({})
  assert.equal(res.status, 200)
  // Price updated on material A
  const updated = await RawMaterial.findById(matA._id).lean()
  assert.equal(updated!.unitCost, 38)
  // Lot resolves to material A
  const lots = await GrainLot.find({ orgId: 'A', rawMaterialId: matA._id }).lean()
  assert.equal(lots.length, 1)
  // No stray material created for 'somethingelse'
  const stray = await RawMaterial.findOne({ orgId: 'A', varietyKey: 'somethingelse' }).lean()
  assert.equal(stray, null, 'no stray material for proposedVarietyKey')
})

// Fix #3 — empty proposedVarietyKey on new-material line → 400, nothing written.
test('confirm rejects empty varietyKey for new-material line (Fix #3)', async () => {
  await connectDB()
  const draft = await VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-F3', status: 'review', createdBy: 'seed',
    lines: [
      { description: 'Unknown item', qty: 100, unit: 'kg', unitCost: 50, gstRate: 5,
        rawMaterialId: null, proposedName: 'Unknown', proposedVarietyKey: '', proposedCategory: 'other', isNewMaterial: true },
    ],
  })
  const res = await as(INV).post(`/api/vendor-invoices/${draft._id}/confirm`).send({})
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'variety_key_required')
  // All-or-nothing: no lots created, no new materials, draft still in review
  assert.equal(await GrainLot.countDocuments({ orgId: 'A' }), 0)
  assert.equal(await RawMaterial.countDocuments({ orgId: 'A' }), 0)
  const fresh = await VendorInvoiceDraft.findById(draft._id).lean()
  assert.equal(fresh!.status, 'review')
})
