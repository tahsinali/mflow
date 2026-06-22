import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as } from './test/http'
import RawMaterial from './models/RawMaterial'
import PackingMaterial from './models/PackingMaterial'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

test('raw-material PATCH persists leadTimeDays', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'A', name: 'Rajgira', varietyKey: 'rajgira', createdBy: 'seed' })
  const res = await as(INV).patch(`/api/raw-materials/${m._id}`).send({ leadTimeDays: 10 })
  assert.equal(res.status, 200)
  const fresh = await RawMaterial.findById(m._id).lean()
  assert.equal(fresh!.leadTimeDays, 10)
})

test('packing-material PATCH persists leadTimeDays', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'A', category: 'consumable', name: 'Stitching thread', tracking: 'manual', createdBy: 'seed' })
  const res = await as(INV).patch(`/api/materials/${m._id}`).send({ leadTimeDays: 4 })
  assert.equal(res.status, 200)
  const fresh = await PackingMaterial.findById(m._id).lean()
  assert.equal(fresh!.leadTimeDays, 4)
})
