import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'

test('RawMaterial defaults: grain/kg/active, isTest false, price fields optional', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'qa', name: 'Wheat (Sharbati)', varietyKey: 'wheat', createdBy: 'qa' })
  assert.equal(m.get('category'), 'grain')
  assert.equal(m.get('unit'), 'kg')
  assert.equal(m.get('active'), true)
  assert.equal(m.get('isTest'), false)
  assert.equal(m.get('orderMultiple'), 1)
  assert.equal(m.get('unitCost'), undefined)
})
