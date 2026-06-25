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

  // non-manager forbidden
  const forbidden = await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 1.0 }],
  })
  assert.equal(forbidden.status, 403)

  await cleanup()
})
