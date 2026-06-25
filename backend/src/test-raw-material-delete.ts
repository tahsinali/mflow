import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import mongoose from 'mongoose'
import { as, anon, expectDenied } from './test/http'

const ORG = 'rm-del-test'
const INV = { roles: ['inventory_manager'], orgId: ORG }

// Minimal GrainLot seed — just enough to satisfy required fields
function makeLot(rawMaterialId: mongoose.Types.ObjectId) {
  return GrainLot.create({
    orgId: ORG,
    rawMaterialId,
    lotId: `LOT-${Date.now()}-${Math.random()}`,
    qtyReceived: 100,
    receivedBy: 'seed',
  })
}

test('DELETE /raw-materials/:id — unreferenced → hard delete {deleted:true}', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Test Wheat', varietyKey: 'wheat', createdBy: 'seed' })
  const res = await as(INV).delete(`/api/raw-materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deleted, true)
  assert.equal(await RawMaterial.countDocuments({ _id: m._id }), 0)
})

test('DELETE /raw-materials/:id — has GrainLot → deactivated {deactivated:true, active:false}', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Barley', varietyKey: 'barley', createdBy: 'seed' })
  await makeLot(m._id)
  const res = await as(INV).delete(`/api/raw-materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs !== undefined)
  const still = await RawMaterial.findById(m._id).lean()
  assert.equal(still!.active, false)
})

test('DELETE /raw-materials/:id — referenced by ProductConfig.grainRecipe.rawMaterialId → deactivated', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Ragi', varietyKey: 'ragi', createdBy: 'seed' })
  await ProductConfig.create({
    orgId: ORG, productKey: 'ragi-flour', kgPerDrum: 25, updatedBy: 'seed',
    grainRecipe: [{ rawMaterialId: m._id, fraction: 1 }],
  })
  const res = await as(INV).delete(`/api/raw-materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deactivated, true)
  const still = await RawMaterial.findById(m._id).lean()
  assert.equal(still!.active, false)
})

test('DELETE /raw-materials/:id — referenced as blendRecipe additive → deactivated', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Salt', varietyKey: 'salt', createdBy: 'seed' })
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake-mix', kgPerDrum: 20, productType: 'blend', updatedBy: 'seed',
    blendRecipe: [{ kind: 'additive', ref: String(m._id), fraction: 0.1 },
                  { kind: 'intermediate', ref: 'ragi-flour', fraction: 0.9 }],
  })
  const res = await as(INV).delete(`/api/raw-materials/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deactivated, true)
  const still = await RawMaterial.findById(m._id).lean()
  assert.equal(still!.active, false)
})

test('POST /raw-materials/:id/reactivate → active:true', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Moong', varietyKey: 'moong', active: false, createdBy: 'seed' })
  const res = await as(INV).post(`/api/raw-materials/${m._id}/reactivate`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  const after = await RawMaterial.findById(m._id).lean()
  assert.equal(after!.active, true)
})

test('DELETE /raw-materials/:id — wrong role → 403', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: ORG, name: 'Corn', varietyKey: 'corn', createdBy: 'seed' })
  expectDenied(await anon().delete(`/api/raw-materials/${m._id}`))
  expectDenied(await as({ roles: ['packer'], orgId: ORG }).delete(`/api/raw-materials/${m._id}`))
  expectDenied(await as({ roles: ['quality_manager'], orgId: ORG }).delete(`/api/raw-materials/${m._id}`))
})

test('GET /raw-materials — excludes inactive by default, includes with ?includeInactive=1', async () => {
  await connectDB()
  const active = await RawMaterial.create({ orgId: ORG, name: 'Active Wheat', varietyKey: 'wheat-a', createdBy: 'seed', active: true })
  const inactive = await RawMaterial.create({ orgId: ORG, name: 'Old Wheat', varietyKey: 'wheat-b', createdBy: 'seed', active: false })

  const resDefault = await as(INV).get('/api/raw-materials')
  assert.equal(resDefault.status, 200)
  const ids = (resDefault.body.items as { _id: string }[]).map(i => i._id)
  assert.ok(ids.includes(String(active._id)), 'active item should be in default list')
  assert.ok(!ids.includes(String(inactive._id)), 'inactive item should NOT be in default list')

  const resAll = await as(INV).get('/api/raw-materials?includeInactive=1')
  assert.equal(resAll.status, 200)
  const allIds = (resAll.body.items as { _id: string }[]).map(i => i._id)
  assert.ok(allIds.includes(String(inactive._id)), 'inactive should appear with ?includeInactive=1')
})
