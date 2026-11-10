// backend/src/test-blend-recipe-route.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import { as } from './test/http'

const ORG = 'org-blend-route'
async function cleanup() {
  await Promise.all([ProductConfig.deleteMany({ orgId: ORG }), RawMaterial.deleteMany({ orgId: ORG })])
}

test('blend-recipe route sets productType+blendRecipe; validates fractions and refs', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa' }) // stub, milled by default
  const sugar = await RawMaterial.create({ orgId: ORG, name: 'sugar', varietyKey: 'sugar', category: 'additive', createdBy: 'qa' })

  const mgr = () => as({ roles: ['ops_manager'], orgId: ORG, uid: 'mgr' })

  // happy path
  const ok = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: String(sugar._id), fraction: 0.3 },
    ],
  })
  assert.equal(ok.status, 200)
  const saved = await ProductConfig.findOne({ orgId: ORG, productKey: 'pancake' }).lean() as any
  assert.equal(saved.productType, 'blend')
  assert.equal(saved.blendRecipe.length, 2)

  // fractions don't sum to 1
  const badSum = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.5 }],
  })
  assert.equal(badSum.status, 400)

  // unknown intermediate variety
  const badVar = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'nonexistent', fraction: 1.0 }],
  })
  assert.equal(badVar.status, 400)

  // grain refs are milled flour productKeys, which can differ from the raw grain's varietyKey
  const chana = await RawMaterial.create({ orgId: ORG, name: 'Roasted Chana', varietyKey: 'roasted-chana', category: 'grain', createdBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'sattu', rawMaterialId: chana._id, updatedBy: 'qa' })
  const grainOk = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'grain', ref: 'sattu', fraction: 0.9 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.1 }],
  })
  assert.equal(grainOk.status, 200)
  for (const ref of ['roasted-chana', 'pancake']) { // a bare grain key; the product itself
    const r = await mgr().post('/api/product-config/pancake/blend-recipe').send({ blendRecipe: [{ kind: 'grain', ref, fraction: 1.0 }] })
    assert.equal(r.status, 400, ref)
  }

  // frying fat: process lines sit on top of a recipe that still adds up to 1
  const oil = await RawMaterial.create({ orgId: ORG, name: 'Rice Bran Oil', varietyKey: 'rbo', category: 'other', createdBy: 'qa' })
  const fry = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [
      { kind: 'grain', ref: 'sattu', fraction: 0.9 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.1 },
      { kind: 'repack', ref: String(oil._id), fraction: 0.18, process: true },
    ],
  })
  assert.equal(fry.status, 200)
  const fried = await ProductConfig.findOne({ orgId: ORG, productKey: 'pancake' }).lean() as any
  assert.equal(fried.blendRecipe[2].process, true)
  assert.equal(fried.blendRecipe[0].process, undefined)
  // the same 118 without the process flag is refused — an over-100 typo is still caught
  const over = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [
      { kind: 'grain', ref: 'sattu', fraction: 0.9 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.1 },
      { kind: 'repack', ref: String(oil._id), fraction: 0.18 },
    ],
  })
  assert.equal(over.status, 400)
  // process lines don't count toward the 1 — a recipe of only frying fat is refused
  const onlyFat = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'repack', ref: String(oil._id), fraction: 1.0, process: true }],
  })
  assert.equal(onlyFat.status, 400)
  // a grain can't be a process line
  const grainProc = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'grain', ref: 'sattu', fraction: 1.0 }, { kind: 'grain', ref: 'sattu', fraction: 0.1, process: true }],
  })
  assert.equal(grainProc.status, 400)

  // non-manager forbidden
  const forbidden = await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 1.0 }],
  })
  assert.equal(forbidden.status, 403)

  await cleanup()
})
