import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'

const ORG = 'org-blend-model'

test('ProductConfig defaults productType=milled; blendRecipe round-trips', async () => {
  await connectDB()
  await ProductConfig.deleteMany({ orgId: ORG })

  const milled = await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  assert.equal(milled.get('productType'), 'milled', 'defaults to milled')

  const blend = await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 70, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: '64b2f0000000000000000001', fraction: 0.3 },
    ],
  })
  const reread = await ProductConfig.findById(blend._id).lean() as any
  assert.equal(reread.productType, 'blend')
  assert.equal(reread.blendRecipe.length, 2)
  assert.equal(reread.blendRecipe[0].kind, 'intermediate')
  assert.equal(reread.blendRecipe[0].ref, 'wheat_sharbati')
  assert.equal(reread.blendRecipe[1].fraction, 0.3)

  await ProductConfig.deleteMany({ orgId: ORG })
})
