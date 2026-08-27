import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { requiredGrainKg, requiredFlourKg, capacityUnits, evaluateTask, scanInventory } from './services/availability'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import StockAdjustment from './models/StockAdjustment'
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

// 0.96 since 2026-08-27: the 0.92 blanket had never been tuned, and measured yield across 49 milling
// runs is median 96.5%. Must stay in step with DEFAULT_YIELD_PCT in services/mis.ts.
test('ProductConfig.yieldPct defaults to 0.96', async () => {
  await connectDB()
  const c = await ProductConfig.create({ orgId: 'yp', productKey: 'sharbati', kgPerDrum: 25, updatedBy: 'qa' })
  assert.equal(c.get('yieldPct'), 0.96)
})

test('evaluateTask(fill): maxUnits is min(pouch, flour); shortages list both deficits', async () => {
  await connectDB()
  const orgId = 'ev-fill'
  const SKU = 'NOICE-SHARBATI-1KG'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: '1kg pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 200, reason: 'stock_in', createdBy: 'qa' }) // 200 pouches
  await StockAdjustment.create({ orgId, grainVariety: 'sharbati', deltaKg: 250, reason: 'found_stock', createdBy: 'qa' }) // 250kg flour

  const job = { _id: new mongoose.Types.ObjectId(), clientSku: SKU, targetUnits: 300, grainVariety: 'sharbati', packSizeGrams: 1000 }
  const a = await evaluateTask(orgId, job, 'packer_fill_pouches')

  assert.equal(a.remaining, 300)
  assert.equal(a.maxUnits, 200)   // min(floor(200/1), floor(250/1))
  const pouchShort = a.shortages.find(s => s.kind === 'packing')
  const flourShort = a.shortages.find(s => s.kind === 'flour')
  assert.deepEqual([pouchShort!.required, pouchShort!.onHand, pouchShort!.deficit], [300, 200, 100])
  assert.deepEqual([flourShort!.required, flourShort!.onHand, flourShort!.deficit], [300, 250, 50])
})

test('evaluateTask: fully stocked → maxUnits ≥ remaining, no shortages', async () => {
  await connectDB()
  const orgId = 'ev-ok'
  const SKU = 'OK-SKU'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'p', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 500, reason: 'stock_in', createdBy: 'qa' })
  await StockAdjustment.create({ orgId, grainVariety: 'ragi', deltaKg: 500, reason: 'found_stock', createdBy: 'qa' })

  const job = { _id: new mongoose.Types.ObjectId(), clientSku: SKU, targetUnits: 100, grainVariety: 'ragi', packSizeGrams: 1000 }
  const a = await evaluateTask(orgId, job, 'packer_fill_pouches')
  assert.ok(a.maxUnits >= a.remaining)
  assert.equal(a.shortages.length, 0)
})

test('scanInventory: packing reactive (≤ amber) + projected (demand > on-hand)', async () => {
  await connectDB()
  const orgId = 'scan-pack'
  const SKU = 'SCAN-1KG'
  // amber threshold 100, on-hand 50 → reactive. Upcoming job needs 300 → projected.
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'p', tracking: 'derived', amberThreshold: 100, redThreshold: 40, createdBy: 'qa' })
  await MaterialBom.create({ orgId, productSku: SKU, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 50, reason: 'stock_in', createdBy: 'qa' })
  await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 300, clientSku: SKU, targetUnits: 300, grainVariety: 'sharbati', packSizeGrams: 1000, deliveryDeadline: new Date(Date.now() + 864e5), createdBy: 'qa' })

  const items = await scanInventory(orgId)
  const p = items.find(i => i.kind === 'packing' && i.refId === String(pouch._id))
  assert.ok(p, 'packing item present')
  assert.equal(p!.onHand, 50)
  assert.equal(p!.reactiveShort, true)   // 50 ≤ amber 100
  assert.equal(p!.projectedShort, true)  // demand 300 > 50
})

test('scanInventory: intermediate flour reactive below minStockKg floor', async () => {
  await connectDB()
  const orgId = 'scan-int'
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 25, minStockKg: 100, updatedBy: 'qa' })
  await StockAdjustment.create({ orgId, grainVariety: 'ragi', deltaKg: 30, reason: 'found_stock', createdBy: 'qa' }) // 30 < 100

  const items = await scanInventory(orgId)
  const v = items.find(i => i.kind === 'intermediate' && i.refId === 'ragi')
  assert.ok(v, 'intermediate ragi present')
  assert.equal(v!.onHand, 30)
  assert.equal(v!.reactiveShort, true)
})
