import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'

test('ProductConfig persists rawMaterialId + milledRecipe', async () => {
  await connectDB()
  const a = new mongoose.Types.ObjectId(), b = new mongoose.Types.ObjectId()
  await ProductConfig.create({ orgId: 'qa', productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa',
    milledRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })
  await ProductConfig.create({ orgId: 'qa', productKey: 'turmeric', kgPerDrum: 50, updatedBy: 'qa',
    rawMaterialId: a })
  const blend = await ProductConfig.findOne({ orgId: 'qa', productKey: 'multigrain' }).lean()
  assert.equal(blend!.milledRecipe!.length, 2)
  assert.equal(blend!.milledRecipe![0].fraction, 0.6)
  const direct = await ProductConfig.findOne({ orgId: 'qa', productKey: 'turmeric' }).lean()
  assert.equal(String(direct!.rawMaterialId), String(a))
})
