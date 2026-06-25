import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import ProductionJob from './models/ProductionJob'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import MaterialBom from './models/MaterialBom'
import mongoose from 'mongoose'
import { as, anon, expectDenied } from './test/http'

const ORG = 'sku-del-test'
const MGR = { roles: ['plant_manager'], orgId: ORG }

// Minimal ClientSkuMapping seed
function makeSku(clientSku: string, overrides: Record<string, unknown> = {}) {
  return ClientSkuMapping.create({
    orgId: ORG,
    clientGstin: 'TEST-GSTIN',
    clientSku,
    productLabel: `Product ${clientSku}`,
    ...overrides,
  })
}

test('DELETE /sku-catalog/:id — unreferenced → hard delete {deleted:true} & gone', async () => {
  await connectDB()
  const m = await makeSku('UNUSED-SKU')
  const res = await as(MGR).delete(`/api/sku-catalog/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deleted, true)
  assert.equal(await ClientSkuMapping.countDocuments({ _id: m._id }), 0)
})

test('DELETE /sku-catalog/:id — has ProductionJob → deactivated {deactivated:true, active:false}', async () => {
  await connectDB()
  const m = await makeSku('JOB-SKU')
  await ProductionJob.create({
    orgId: ORG, product: 'Test Product', productCategory: 'flour', qty: 100,
    deliveryDeadline: new Date('2026-07-01'), createdBy: 'seed', clientSku: 'JOB-SKU',
  })
  const res = await as(MGR).delete(`/api/sku-catalog/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs !== undefined)
  assert.ok(res.body.refs.jobs >= 1)
  const still = await ClientSkuMapping.findById(m._id).lean()
  assert.equal((still as any).active, false)
})

test('DELETE /sku-catalog/:id — has FinishedGoodsLot → deactivated {deactivated:true}', async () => {
  await connectDB()
  const m = await makeSku('FG-SKU')
  await FinishedGoodsLot.create({
    orgId: ORG, jobId: new mongoose.Types.ObjectId(), clientSku: 'FG-SKU',
    producedQty: 100, createdBy: 'seed',
  })
  const res = await as(MGR).delete(`/api/sku-catalog/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs.fgLots >= 1)
  const still = await ClientSkuMapping.findById(m._id).lean()
  assert.equal((still as any).active, false)
})

test('DELETE /sku-catalog/:id — has MaterialBom (productSku=clientSku) → deactivated {deactivated:true}', async () => {
  await connectDB()
  const m = await makeSku('BOM-SKU')
  await MaterialBom.create({
    orgId: ORG, productSku: 'BOM-SKU', lines: [], updatedBy: 'seed',
  })
  const res = await as(MGR).delete(`/api/sku-catalog/${m._id}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs.boms >= 1)
  const still = await ClientSkuMapping.findById(m._id).lean()
  assert.equal((still as any).active, false)
})

test('POST /sku-catalog/:id/reactivate → active:true', async () => {
  await connectDB()
  const m = await makeSku('INACTIVE-SKU', { active: false })
  const res = await as(MGR).post(`/api/sku-catalog/${m._id}/reactivate`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  const after = await ClientSkuMapping.findById(m._id).lean()
  assert.equal((after as any).active, true)
})

test('DELETE /sku-catalog/:id — wrong role → 403', async () => {
  await connectDB()
  const m = await makeSku('ROLE-CHECK-SKU')
  expectDenied(await anon().delete(`/api/sku-catalog/${m._id}`))
  expectDenied(await as({ roles: ['packer'], orgId: ORG }).delete(`/api/sku-catalog/${m._id}`))
  expectDenied(await as({ roles: ['inventory_manager'], orgId: ORG }).delete(`/api/sku-catalog/${m._id}`))
})

test('GET /sku-catalog — excludes inactive by default, includes with ?includeInactive=1', async () => {
  await connectDB()
  const active = await makeSku('ACTIVE-SKU', { active: true })
  const inactive = await makeSku('INACTIVE-LIST-SKU', { active: false })

  const resDefault = await as(MGR).get('/api/sku-catalog')
  assert.equal(resDefault.status, 200)
  const ids = (resDefault.body as { _id: string }[]).map(i => i._id)
  assert.ok(ids.includes(String(active._id)), 'active item should be in default list')
  assert.ok(!ids.includes(String(inactive._id)), 'inactive item should NOT be in default list')

  const resAll = await as(MGR).get('/api/sku-catalog?includeInactive=1')
  assert.equal(resAll.status, 200)
  const allIds = (resAll.body as { _id: string }[]).map(i => i._id)
  assert.ok(allIds.includes(String(inactive._id)), 'inactive should appear with ?includeInactive=1')
})
