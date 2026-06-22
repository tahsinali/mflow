import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import Vendor from './models/Vendor'
import { determineRawMaterialLine, ensureVendor } from './services/rawMaterialDetermination'

test('determineRawMaterialLine matches an existing material by varietyKey', async () => {
  await connectDB()
  await RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'sharbati', createdBy: 'qa' })
  const hit = await determineRawMaterialLine('qa', 'Sharbati Wheat 50kg bag')
  assert.ok(hit.rawMaterialId)              // matched the seeded material
  assert.equal(hit.isNew, false)
  assert.equal(hit.proposed.varietyKey, 'sharbati')

  const miss = await determineRawMaterialLine('qa', 'Cardamom whole 5kg')
  assert.equal(miss.rawMaterialId, null)
  assert.equal(miss.isNew, true)
})

test('ensureVendor is find-or-create (no duplicate on same gstin)', async () => {
  await connectDB()
  const a = await ensureVendor('qa', 'Rainier Foods', '29ABCDE1234F1Z5', 'qa')
  const b = await ensureVendor('qa', 'Rainier Foods (Pvt)', '29ABCDE1234F1Z5', 'qa')
  assert.equal(a._id, b._id)                // same gstin → same vendor
  assert.equal(await Vendor.countDocuments({ orgId: 'qa' }), 1)
})
