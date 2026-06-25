import { test } from 'vitest'
import assert from 'assert'
import { requiredGrainKg, requiredFlourKg, capacityUnits } from './services/availability'
import ProductConfig from './models/ProductConfig'
import { connectDB } from './db'

test('requiredGrainKg uses markup form (0.92 yield → ×1.08)', () => {
  assert.equal(requiredGrainKg(1000, 0.92), 1080)
  assert.equal(requiredGrainKg(500, 0.9), 550)   // ×1.10
})

test('requiredFlourKg = units × packSize/1000', () => {
  assert.equal(requiredFlourKg(250, 1000), 250)
  assert.equal(requiredFlourKg(16, 5000), 80)
})

test('capacityUnits is the binding constraint (floor per input, min across)', () => {
  // 200 pouches @1/unit → 200; flour 100kg @1kg/unit → 100; bind = 100
  assert.equal(capacityUnits([{ onHand: 200, perUnit: 1 }, { onHand: 100, perUnit: 1 }]), 100)
  assert.equal(capacityUnits([{ onHand: 5, perUnit: 2 }]), 2)   // floor(5/2)
  assert.equal(capacityUnits([]), 0)
  assert.equal(capacityUnits([{ onHand: 0, perUnit: 1 }]), 0)
})

test('ProductConfig.yieldPct defaults to 0.92', async () => {
  await connectDB()
  const c = await ProductConfig.create({ orgId: 'yp', productKey: 'sharbati', kgPerDrum: 25, updatedBy: 'qa' })
  assert.equal(c.get('yieldPct'), 0.92)
})
