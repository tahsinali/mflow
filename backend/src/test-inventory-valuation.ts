// Inventory Valuation v1 — values the two PURCHASED categories on-demand:
//   raw = Σ(open-lot remaining × that lot's unitCost);  packing = on-hand × standard unitCost.
// Missing cost → 0 value + a missingCost entry; quarantined lots (no ledger rows) excluded.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import { computeInventoryValuation } from './services/inventoryValuation'
import { as, anon, expectDenied } from './test/http'

async function seedRawLot(orgId: string, rmId: any, lotId: string, qty: number, unitCost: number | undefined, consume = 0, status: 'open' | 'exhausted' | 'closed' | 'quarantined' = 'open') {
  await GrainLot.create({ orgId, rawMaterialId: rmId, lotId, qtyReceived: qty, unitCost, status, receivedBy: 'qa' })
  if (status === 'open') {
    await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
    if (consume > 0) await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: -consume, reason: 'consumption', createdBy: 'qa' })
  }
}

test('raw materials valued at actual lot cost; exhausted lot contributes 0', async () => {
  await connectDB()
  const orgId = 'val-raw'
  const wheat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })
  await seedRawLot(orgId, wheat._id, 'L1', 100, 50, 40)   // remaining 60 @ 50 = 3000
  await seedRawLot(orgId, wheat._id, 'L2', 50, 80, 0)     // remaining 50 @ 80 = 4000
  await seedRawLot(orgId, wheat._id, 'L3', 30, 50, 30)    // exhausted → 0

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 7000)
  assert.equal(v.grandTotal, 7000)
  const wheatItem = v.categories.raw.items.find(i => i.name === 'Wheat')
  assert.equal(wheatItem!.onHand, 110)   // 60 + 50 (exhausted L3 excluded)
  assert.equal(wheatItem!.value, 7000)
})

test('packing materials valued at standard catalog cost', async () => {
  await connectDB()
  const orgId = 'val-pack'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: '500g pouch', tracking: 'derived', unitCost: 2, createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 300, reason: 'stock_in', createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: -100, reason: 'consumption', createdBy: 'qa' })

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.packing.total, 400)   // 200 on-hand × 2
  const item = v.categories.packing.items.find(i => i.name === '500g pouch')
  assert.equal(item!.onHand, 200)
  assert.equal(item!.unitCost, 2)
  assert.equal(item!.value, 400)
})

test('missing cost → 0 value + a missingCost entry (raw + packing)', async () => {
  await connectDB()
  const orgId = 'val-missing'
  const ragi = await RawMaterial.create({ orgId, name: 'Ragi', varietyKey: 'ragi', createdBy: 'qa' })
  await seedRawLot(orgId, ragi._id, 'LR', 100, undefined, 0)   // no unitCost
  const label = await PackingMaterial.create({ orgId, category: 'front_label', name: 'Front label', tracking: 'derived', createdBy: 'qa' }) // no unitCost
  await MaterialLedger.create({ orgId, materialId: label._id, delta: 500, reason: 'stock_in', createdBy: 'qa' })

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 0)
  assert.equal(v.categories.packing.total, 0)
  assert.ok(v.missingCost.some(m => m.category === 'raw' && m.name === 'Ragi' && m.onHand === 100))
  assert.ok(v.missingCost.some(m => m.category === 'packing' && m.name === 'Front label' && m.onHand === 500))
})

test('quarantined lots (no ledger rows) are excluded', async () => {
  await connectDB()
  const orgId = 'val-quar'
  const rm = await RawMaterial.create({ orgId, name: 'Jowar', varietyKey: 'jowar', createdBy: 'qa' })
  await seedRawLot(orgId, rm._id, 'LQ', 200, 40, 0, 'quarantined')  // no ledger rows written

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 0)
  assert.equal(v.missingCost.length, 0)  // not counted at all (no remaining)
})

test('tenancy: another org\'s stock never appears', async () => {
  await connectDB()
  const a = await RawMaterial.create({ orgId: 'val-A', name: 'A-grain', varietyKey: 'ag', createdBy: 'qa' })
  await seedRawLot('val-A', a._id, 'LA', 100, 10, 0)
  const b = await RawMaterial.create({ orgId: 'val-B', name: 'B-grain', varietyKey: 'bg', createdBy: 'qa' })
  await seedRawLot('val-B', b._id, 'LB', 100, 99, 0)

  const v = await computeInventoryValuation('val-A')
  assert.equal(v.categories.raw.total, 1000)  // only A's 100×10
  assert.ok(!v.categories.raw.items.some(i => i.name === 'B-grain'))
})

// ── L2 route contract ──
const MGR = { roles: ['plant_manager'], orgId: 'val-route' }

test('GET /inventory/valuation is auth + manager gated', async () => {
  await connectDB()
  expectDenied(await anon().get('/api/inventory/valuation'))
  expectDenied(await as({ roles: ['inventory_manager'], orgId: 'val-route' }).get('/api/inventory/valuation'))
  expectDenied(await as({ roles: ['packer'], orgId: 'val-route' }).get('/api/inventory/valuation'))
})

test('GET /inventory/valuation returns the computed shape for a manager', async () => {
  await connectDB()
  const rm = await RawMaterial.create({ orgId: 'val-route', name: 'RouteGrain', varietyKey: 'rg', createdBy: 'qa' })
  await seedRawLot('val-route', rm._id, 'LRT', 100, 12, 0)
  const res = await as(MGR).get('/api/inventory/valuation')
  assert.equal(res.status, 200)
  assert.equal(res.body.categories.raw.total, 1200)
  assert.ok('grandTotal' in res.body && 'missingCost' in res.body && 'asOf' in res.body)
})
