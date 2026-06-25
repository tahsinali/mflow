import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { as, anon, expectDenied } from './test/http'

const INV = { roles: ['inventory_manager'], orgId: 'mat-del' }

test('DELETE hard-removes a packing material with no history', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'mat-del', category: 'consumable', name: 'Tape', tracking: 'manual', createdBy: 'qa' })
  const res = await as(INV).delete(`/api/materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deleted, true)
  assert.equal(await PackingMaterial.countDocuments({ _id: m._id }), 0)
})

test('DELETE deactivates (not removes) a material with ledger history', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'mat-del', category: 'blank_pouch', name: 'Old pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialLedger.create({ orgId: 'mat-del', materialId: m._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  const res = await as(INV).delete(`/api/materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deleted, false)
  assert.equal(res.body.deactivated, true)
  const still = await PackingMaterial.findById(m._id).lean()
  assert.equal(still!.active, false)   // preserved but deactivated
})

test('DELETE deactivates a material referenced by a BOM', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'mat-del', category: 'front_label', name: 'Old label', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId: 'mat-del', productSku: 'SKU-X', lines: [{ materialId: m._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  const res = await as(INV).delete(`/api/materials/${m._id}`)
  assert.equal(res.body.deactivated, true)
  assert.equal((await PackingMaterial.findById(m._id).lean())!.active, false)
})

test('DELETE is auth + inventory-role gated', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'mat-del', category: 'consumable', name: 'X', tracking: 'manual', createdBy: 'qa' })
  expectDenied(await anon().delete(`/api/materials/${m._id}`))
  expectDenied(await as({ roles: ['packer'], orgId: 'mat-del' }).delete(`/api/materials/${m._id}`))
})
