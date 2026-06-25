import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import StockAdjustment from './models/StockAdjustment'
import { as } from './test/http'

const ORG = 'pc-del-test'
const MGR = { roles: ['ops_manager'], orgId: ORG }

// Seed a minimal ProductConfig directly
function makeConfig(productKey: string, extra: Record<string, unknown> = {}) {
  return ProductConfig.create({
    orgId: ORG, productKey, kgPerDrum: 25, updatedBy: 'seed', ...extra,
  })
}

test('DELETE hard-removes a variety with no references', async () => {
  await connectDB()
  await makeConfig('grain-unused')
  const res = await as(MGR).delete(`/api/product-config/grain-unused`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deleted, true)
  assert.equal(await ProductConfig.countDocuments({ orgId: ORG, productKey: 'grain-unused' }), 0)
})

test('DELETE deactivates a variety referenced by a ProductionJob', async () => {
  await connectDB()
  await makeConfig('grain-job-ref')
  await ProductionJob.create({
    orgId: ORG,
    product: 'Grain Flour',
    productCategory: 'flour',
    qty: 100,
    unit: 'kg',
    grainVariety: 'grain-job-ref',
    productionMode: 'in_house',
    deliveryDeadline: new Date('2026-08-01'),
    createdBy: 'seed',
  })
  const res = await as(MGR).delete(`/api/product-config/grain-job-ref`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs)
  assert.ok(res.body.refs.jobs >= 1)
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: 'grain-job-ref' }).lean()
  assert.ok(cfg, 'config should still exist')
  assert.equal(cfg!.active, false)
})

test('DELETE deactivates a variety used as a blend component', async () => {
  await connectDB()
  await makeConfig('grain-component')
  await makeConfig('grain-blend', {
    productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'grain-component', fraction: 1.0 }],
  })
  const res = await as(MGR).delete(`/api/product-config/grain-component`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs.blendUses >= 1)
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: 'grain-component' }).lean()
  assert.equal(cfg!.active, false)
})

test('DELETE deactivates a variety referenced by a StockAdjustment', async () => {
  await connectDB()
  await makeConfig('grain-stock-ref')
  await StockAdjustment.create({
    orgId: ORG,
    grainVariety: 'grain-stock-ref',
    deltaKg: 50,
    reason: 'intake',
    createdBy: 'seed',
  })
  const res = await as(MGR).delete(`/api/product-config/grain-stock-ref`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.deactivated, true)
  assert.ok(res.body.refs.adjustments >= 1)
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: 'grain-stock-ref' }).lean()
  assert.equal(cfg!.active, false)
})

test('POST /reactivate sets active:true on a deactivated config', async () => {
  await connectDB()
  await makeConfig('grain-to-reactivate')
  // First deactivate via a job reference
  await ProductionJob.create({
    orgId: ORG,
    product: 'Grain Flour',
    productCategory: 'flour',
    qty: 100,
    grainVariety: 'grain-to-reactivate',
    deliveryDeadline: new Date('2026-08-01'),
    createdBy: 'seed',
  })
  const delRes = await as(MGR).delete(`/api/product-config/grain-to-reactivate`)
  assert.equal(delRes.body.deactivated, true)

  const reactivateRes = await as(MGR).post(`/api/product-config/grain-to-reactivate/reactivate`).send({})
  assert.equal(reactivateRes.status, 200, JSON.stringify(reactivateRes.body))
  assert.equal(reactivateRes.body.ok, true)
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: 'grain-to-reactivate' }).lean()
  assert.equal(cfg!.active, true)
})

test('DELETE returns 404 for a non-existent productKey', async () => {
  await connectDB()
  const res = await as(MGR).delete(`/api/product-config/does-not-exist-xyz`)
  assert.equal(res.status, 404)
})

test('DELETE is role-gated (packer → 403)', async () => {
  await connectDB()
  await makeConfig('grain-role-gate')
  const res = await as({ roles: ['packer'], orgId: ORG }).delete(`/api/product-config/grain-role-gate`)
  assert.equal(res.status, 403)
})

test('GET / excludes inactive configs by default and includes with ?includeInactive=1', async () => {
  await connectDB()
  await makeConfig('grain-active')
  const cfg = await makeConfig('grain-inactive')
  // Force inactive directly (routes not built yet; this test verifies list-filter separately)
  await ProductConfig.findByIdAndUpdate(cfg._id, { active: false })

  const listRes = await as(MGR).get(`/api/product-config`)
  const keys = (listRes.body as Array<{ productKey: string }>).map(c => c.productKey)
  assert.ok(keys.includes('grain-active'), 'active variety should appear')
  assert.ok(!keys.includes('grain-inactive'), 'inactive variety should be excluded by default')

  const allRes = await as(MGR).get(`/api/product-config?includeInactive=1`)
  const allKeys = (allRes.body as Array<{ productKey: string }>).map(c => c.productKey)
  assert.ok(allKeys.includes('grain-inactive'), 'inactive variety should appear with includeInactive=1')
})
