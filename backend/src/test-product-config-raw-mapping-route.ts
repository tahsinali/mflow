import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import { as } from './test/http'

// L2 route-contract tests for productConfig raw-mapping routes (Task 6, M5 Slice 4a).
// Decision (b): GET / list stays bare array (CreateJobPage depends on it); unmatchedVarieties
// surfaced via a separate GET /unmatched endpoint to avoid breaking that caller.

const pmA = { roles: ['plant_manager'], orgId: 'qa-c6-blend', uid: 'pm-a' }
const omA = { roles: ['ops_manager'], orgId: 'qa-c6-blend', uid: 'om-a' }
const millerA = { roles: ['miller'], orgId: 'qa-c6-role', uid: 'miller-a' }
const pmRole = { roles: ['plant_manager'], orgId: 'qa-c6-role', uid: 'pm-role' }
const pmUnmatched = { roles: ['plant_manager'], orgId: 'qa-c6-unmatched', uid: 'pm-unmatched' }

beforeAll(async () => {
  await connectDB()
})

describe('POST /api/product-config/:productKey/raw-mapping — blend recipe', () => {
  it('saves a blend recipe with fractions summing to 1 (200)', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa' })
    const a = String(new mongoose.Types.ObjectId())
    const b = String(new mongoose.Types.ObjectId())
    const res = await as(pmA)
      .post('/api/product-config/multigrain/raw-mapping')
      .send({ milledRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'multigrain' }).lean()
    expect(cfg!.milledRecipe!.length).toBe(2)
    expect(cfg!.rawMaterialId).toBeUndefined()
  })

  it('saves a 1:1 rawMaterialId and clears milledRecipe (200)', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'wheat-direct', kgPerDrum: 50, updatedBy: 'qa',
      milledRecipe: [{ rawMaterialId: new mongoose.Types.ObjectId(), fraction: 1 }] })
    const rmId = String(new mongoose.Types.ObjectId())
    const res = await as(pmA)
      .post('/api/product-config/wheat-direct/raw-mapping')
      .send({ rawMaterialId: rmId })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'wheat-direct' }).lean()
    expect(String(cfg!.rawMaterialId)).toBe(rmId)
    expect(cfg!.milledRecipe ?? []).toHaveLength(0)
  })

  it('clears both fields when body is {} (200)', async () => {
    const rmId = new mongoose.Types.ObjectId()
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'barley-clear', kgPerDrum: 60, updatedBy: 'qa',
      rawMaterialId: rmId })
    const res = await as(omA)
      .post('/api/product-config/barley-clear/raw-mapping')
      .send({})
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'barley-clear' }).lean()
    expect(cfg!.rawMaterialId).toBeUndefined()
    expect(cfg!.milledRecipe ?? []).toHaveLength(0)
  })

  it('blend fractions not summing to 1 → 400', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'bad-sum', kgPerDrum: 70, updatedBy: 'qa' })
    const a = String(new mongoose.Types.ObjectId())
    const res = await as(pmA)
      .post('/api/product-config/bad-sum/raw-mapping')
      .send({ milledRecipe: [{ rawMaterialId: a, fraction: 0.5 }] })
    expect(res.status).toBe(400)
  })

  it('fraction ≤ 0 → 400', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'bad-fraction', kgPerDrum: 70, updatedBy: 'qa' })
    const a = String(new mongoose.Types.ObjectId())
    const b = String(new mongoose.Types.ObjectId())
    const res = await as(pmA)
      .post('/api/product-config/bad-fraction/raw-mapping')
      .send({ milledRecipe: [{ rawMaterialId: a, fraction: 0 }, { rawMaterialId: b, fraction: 1 }] })
    expect(res.status).toBe(400)
  })

  it('invalid ObjectId for rawMaterialId → 400', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'bad-id', kgPerDrum: 70, updatedBy: 'qa' })
    const res = await as(pmA)
      .post('/api/product-config/bad-id/raw-mapping')
      .send({ rawMaterialId: 'not-an-objectid' })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/product-config/:productKey/raw-mapping — role gating', () => {
  it('non-manager role → 403', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-role', productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })
    const res = await as(millerA)
      .post('/api/product-config/ragi/raw-mapping')
      .send({ rawMaterialId: String(new mongoose.Types.ObjectId()) })
    expect(res.status).toBe(403)
  })

  it('plant_manager is allowed (200)', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-role', productKey: 'oats', kgPerDrum: 60, updatedBy: 'qa' })
    const res = await as(pmRole)
      .post('/api/product-config/oats/raw-mapping')
      .send({})
    expect(res.status).toBe(200)
  })

  it('ops_manager is allowed (200)', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'sorghum-om', kgPerDrum: 55, updatedBy: 'qa' })
    const rmId = String(new mongoose.Types.ObjectId())
    const res = await as(omA)
      .post('/api/product-config/sorghum-om/raw-mapping')
      .send({ rawMaterialId: rmId })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'sorghum-om' }).lean()
    expect(String(cfg!.rawMaterialId)).toBe(rmId)
  })

  it('unknown productKey → 404', async () => {
    const res = await as(pmRole)
      .post('/api/product-config/no-such-product/raw-mapping')
      .send({})
    expect(res.status).toBe(404)
  })
})

describe('POST /api/product-config/:productKey/raw-mapping — clear: true', () => {
  it('{ clear: true } on a config with a mapping unsets rawMaterialId and milledRecipe (200)', async () => {
    const rmId = new mongoose.Types.ObjectId()
    await ProductConfig.create({
      orgId: 'qa-c6-blend', productKey: 'barley-clear-explicit', kgPerDrum: 60, updatedBy: 'qa',
      rawMaterialId: rmId,
    })
    const res = await as(pmA)
      .post('/api/product-config/barley-clear-explicit/raw-mapping')
      .send({ clear: true })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'barley-clear-explicit' }).lean()
    expect(cfg!.rawMaterialId).toBeUndefined()
    expect(cfg!.milledRecipe ?? []).toHaveLength(0)
  })
})

describe('milled ⊕ blend mutual-exclusivity invariant', () => {
  it('POST /blend-recipe cross-clears a pre-existing milled mapping (rawMaterialId → gone, productType → blend)', async () => {
    const add = await RawMaterial.create({ orgId: 'qa-c6-blend', name: 'Cocoa', varietyKey: 'cocoa', category: 'additive', createdBy: 'qa' })
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'was-milled-now-blend', kgPerDrum: 70, updatedBy: 'qa',
      rawMaterialId: new mongoose.Types.ObjectId() })   // starts as a 1:1 milled product
    const res = await as(pmA)
      .post('/api/product-config/was-milled-now-blend/blend-recipe')
      .send({ blendRecipe: [{ kind: 'additive', ref: String(add._id), fraction: 1 }] })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'was-milled-now-blend' }).lean()
    expect(cfg!.rawMaterialId).toBeUndefined()          // milled side cleared
    expect(cfg!.milledRecipe ?? []).toHaveLength(0)
    expect(cfg!.productType).toBe('blend')
    expect(cfg!.blendRecipe).toHaveLength(1)
  })

  it('POST /raw-mapping cross-clears a pre-existing blendRecipe (blend → gone, productType → milled)', async () => {
    const add = await RawMaterial.create({ orgId: 'qa-c6-blend', name: 'Vanilla', varietyKey: 'vanilla', category: 'additive', createdBy: 'qa' })
    await ProductConfig.create({ orgId: 'qa-c6-blend', productKey: 'was-blend-now-milled', kgPerDrum: 70, updatedBy: 'qa',
      productType: 'blend', blendRecipe: [{ kind: 'additive', ref: String(add._id), fraction: 1 }] })
    const rmId = String(new mongoose.Types.ObjectId())
    const res = await as(pmA)
      .post('/api/product-config/was-blend-now-milled/raw-mapping')
      .send({ rawMaterialId: rmId })
    expect(res.status).toBe(200)
    const cfg = await ProductConfig.findOne({ orgId: 'qa-c6-blend', productKey: 'was-blend-now-milled' }).lean()
    expect(String(cfg!.rawMaterialId)).toBe(rmId)
    expect(cfg!.blendRecipe ?? []).toHaveLength(0)      // blend side cleared
    expect(cfg!.productType).toBe('milled')
  })

  it('model pre-validate hook rejects a direct create carrying both a milled mapping and a blendRecipe', async () => {
    await expect(ProductConfig.create({
      orgId: 'qa-c6-blend', productKey: 'illegal-both', kgPerDrum: 70, updatedBy: 'qa',
      rawMaterialId: new mongoose.Types.ObjectId(),
      blendRecipe: [{ kind: 'additive', ref: String(new mongoose.Types.ObjectId()), fraction: 1 }],
    })).rejects.toThrow(/at most one of/)
  })
})

describe('GET /api/product-config/unmatched — unmatchedVarieties', () => {
  it('flags single-grain products with no matching RawMaterial as unmatched', async () => {
    await ProductConfig.create({ orgId: 'qa-c6-unmatched', productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })       // no raw material → unmatched
    await ProductConfig.create({ orgId: 'qa-c6-unmatched', productKey: 'wheat', kgPerDrum: 70, updatedBy: 'qa' })
    await RawMaterial.create({ orgId: 'qa-c6-unmatched', name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })         // wheat matched by varietyKey
    const res = await as(pmUnmatched).get('/api/product-config/unmatched')
    expect(res.status).toBe(200)
    expect(res.body.unmatchedVarieties).toContain('ragi')
    expect(res.body.unmatchedVarieties).not.toContain('wheat')
  })

  it('does not flag a product that has rawMaterialId set', async () => {
    const rmId = new mongoose.Types.ObjectId()
    await ProductConfig.create({ orgId: 'qa-c6-unmatched', productKey: 'corn', kgPerDrum: 65, updatedBy: 'qa', rawMaterialId: rmId })
    const res = await as(pmUnmatched).get('/api/product-config/unmatched')
    expect(res.status).toBe(200)
    expect(res.body.unmatchedVarieties).not.toContain('corn')
  })

  it('does not flag a product with a milledRecipe set', async () => {
    const rmId = new mongoose.Types.ObjectId()
    await ProductConfig.create({ orgId: 'qa-c6-unmatched', productKey: 'mixed', kgPerDrum: 65, updatedBy: 'qa',
      milledRecipe: [{ rawMaterialId: rmId, fraction: 1 }] })
    const res = await as(pmUnmatched).get('/api/product-config/unmatched')
    expect(res.status).toBe(200)
    expect(res.body.unmatchedVarieties).not.toContain('mixed')
  })
})
