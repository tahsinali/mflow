// Inventory Valuation v1 — values the two PURCHASED categories on-demand:
//   raw = Σ(open-lot remaining × that lot's unitCost);  packing = on-hand × standard unitCost.
// Missing cost → 0 value + a missingCost entry; quarantined lots (no ledger rows) excluded.
import { test } from 'vitest'
import mongoose from 'mongoose'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import MaterialPO from './models/MaterialPO'
import { computeInventoryValuation } from './services/inventoryValuation'
import { as, anon, expectDenied } from './test/http'

// Backdate a ledger row's createdAt past mongoose's timestamps default (set to "now" on insert).
async function backdate(model: any, id: any, date: Date) {
  await model.collection.updateOne({ _id: id }, { $set: { createdAt: date } })
}

async function seedRawLot(orgId: string, rmId: any, lotId: string, qty: number, unitCost: number | undefined, consume = 0, status: 'open' | 'exhausted' | 'closed' | 'quarantined' = 'open') {
  await GrainLot.create({ orgId, rawMaterialId: rmId, lotId, qtyReceived: qty, unitCost, status, receivedBy: 'qa' })
  if (status === 'open') {
    await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
    if (consume > 0) await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: -consume, reason: 'consumption', createdBy: 'qa' })
  }
}

test('additive lots are valued under INTERMEDIATE goods, not raw', async () => {
  await connectDB()
  const orgId = 'val-additive'
  const wheat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', category: 'grain', createdBy: 'qa' })
  const sugar = await RawMaterial.create({ orgId, name: 'Sugar', varietyKey: 'sugar', category: 'additive', createdBy: 'qa' })
  await seedRawLot(orgId, wheat._id, 'W1', 100, 50, 0)   // 100 @ 50 = 5000 → raw
  await seedRawLot(orgId, sugar._id, 'S1', 20, 30, 0)    // 20 @ 30 = 600 → intermediate

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 5000, 'grain stays raw')
  assert.equal(v.categories.intermediate.total, 600, 'additive → intermediate bucket')
  assert.ok(!v.categories.raw.items.some(i => i.name === 'Sugar'), 'sugar not counted as raw')
  assert.ok(v.categories.intermediate.items.some(i => i.name === 'Sugar'), 'sugar appears under intermediate')
  assert.equal(v.grandTotal, 5600)
})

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

test('lot with no cost falls back to the material set price; basis reports where value came from', async () => {
  await connectDB()
  const orgId = 'val-standard'
  const ragi = await RawMaterial.create({ orgId, name: 'Ragi', varietyKey: 'ragi', unitCost: 50, createdBy: 'qa' })
  await seedRawLot(orgId, ragi._id, 'LR', 100, undefined, 0)   // no lot cost → 100 @ set 50 = 5000

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 5000, 'valued at the material set price')
  assert.equal(v.missingCost.length, 0, 'a set price means it is no longer "missing cost"')
  assert.equal(v.categories.raw.items.find(i => i.name === 'Ragi')?.basis, 'standard')
})

test('a lot that recorded its own cost is never overridden by the set price', async () => {
  await connectDB()
  const orgId = 'val-actual-wins'
  // Mirrors prod Arrowroot: paid 222, catalog says 910. Using the catalog would overstate 4x.
  const arrow = await RawMaterial.create({ orgId, name: 'Arrowroot', varietyKey: 'arrowroot', unitCost: 910, createdBy: 'qa' })
  await seedRawLot(orgId, arrow._id, 'LA', 10, 222, 0)

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 2220, 'actual purchase cost wins over the set price')
  assert.equal(v.categories.raw.items[0].basis, 'actual')
})

test('mixed basis: one lot priced, one falling back to the set price', async () => {
  await connectDB()
  const orgId = 'val-mixed'
  const wheat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', unitCost: 80, createdBy: 'qa' })
  await seedRawLot(orgId, wheat._id, 'M1', 10, 100, 0)          // 10 @ actual 100 = 1000
  await seedRawLot(orgId, wheat._id, 'M2', 10, undefined, 0)    // 10 @ set 80    =  800

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 1800)
  assert.equal(v.categories.raw.items[0].basis, 'mixed')
  assert.equal(v.missingCost.length, 0)
})

test('no lot cost and no set price → still missing, not silently zero-valued', async () => {
  await connectDB()
  const orgId = 'val-no-basis'
  const moong = await RawMaterial.create({ orgId, name: 'Sprouted Green Moong', varietyKey: 'moong', createdBy: 'qa' })
  await seedRawLot(orgId, moong._id, 'LM', 15, undefined, 0)

  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.raw.total, 0)
  assert.ok(v.missingCost.some(m => m.category === 'raw' && m.name === 'Sprouted Green Moong' && m.onHand === 15))
  assert.equal(v.categories.raw.items[0].basis, undefined)
})

test('a cost-less lot picks up the price from the PO it was received against', async () => {
  await connectDB()
  const orgId = 'val-po-price'
  // Mirrors prod Cane Sugar: paid ₹247.62 on the PO, no cost on the lot, no set price on the master.
  const sugar = await RawMaterial.create({ orgId, name: 'Cane Sugar Powder', varietyKey: 'sugar', createdBy: 'qa' })
  const po = await MaterialPO.create({ orgId, vendorId: new mongoose.Types.ObjectId(), kind: 'raw', poNumber: 'PO-VAL-1', status: 'received',
    lines: [{ materialId: sugar._id, qtyOrdered: 10, unitCost: 247.62 }], createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: sugar._id, lotId: 'LP', qtyReceived: 10, status: 'open', receivedBy: 'qa', poId: po._id })
  await RawMaterialLedger.create({ orgId, rawMaterialId: sugar._id, lotId: 'LP', delta: 10, reason: 'receipt', createdBy: 'qa' })

  const v = await computeInventoryValuation(orgId)
  assert.equal(Math.round(v.categories.raw.total), 2476, 'valued at the PO line price')
  assert.equal(v.missingCost.length, 0)
  assert.equal(v.categories.raw.items[0].basis, 'actual', 'a PO price is a real paid price, not a catalog estimate')
})

test('PO price outranks the set price, and the lot cost outranks both', async () => {
  await connectDB()
  const orgId = 'val-po-vs-set'
  // Mirrors prod Arrowroot: paid ₹222 on the PO, catalog says ₹910. Catalog would overstate 4x.
  const arrow = await RawMaterial.create({ orgId, name: 'Arrowroot', varietyKey: 'arrowroot', unitCost: 910, createdBy: 'qa' })
  const po = await MaterialPO.create({ orgId, vendorId: new mongoose.Types.ObjectId(), kind: 'raw', poNumber: 'PO-VAL-2', status: 'received',
    lines: [{ materialId: arrow._id, qtyOrdered: 20, unitCost: 222 }], createdBy: 'qa' })
  for (const [lotId, cost] of [['LX', undefined], ['LY', 200]] as const) {
    await GrainLot.create({ orgId, rawMaterialId: arrow._id, lotId, qtyReceived: 10, unitCost: cost, status: 'open', receivedBy: 'qa', poId: po._id })
    await RawMaterialLedger.create({ orgId, rawMaterialId: arrow._id, lotId, delta: 10, reason: 'receipt', createdBy: 'qa' })
  }

  const v = await computeInventoryValuation(orgId)
  // LX has no cost → PO ₹222 (not catalog ₹910); LY keeps its own ₹200.
  assert.equal(v.categories.raw.total, 10 * 222 + 10 * 200)
  assert.equal(v.categories.raw.items[0].basis, 'actual', 'both slices rest on a real paid price')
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

// ── asOf: point-in-time reconstruction ──

test('asOf reconstructs on-hand as of a past IST day (later movements excluded)', async () => {
  await connectDB()
  const orgId = 'val-asof'
  const wheat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', qtyReceived: 100, unitCost: 50, status: 'open', receivedBy: 'qa' })
  const receipt = await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'qa' })
  await backdate(RawMaterialLedger, receipt._id, new Date('2026-06-10T04:00:00Z'))   // IST Jun 10
  const consume = await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: -40, reason: 'consumption', createdBy: 'qa' })
  await backdate(RawMaterialLedger, consume._id, new Date('2026-06-15T04:00:00Z'))   // IST Jun 15

  // As of Jun 12 → only the receipt has happened → 100 @ 50 = 5000.
  const v1 = await computeInventoryValuation(orgId, new Date('2026-06-12T12:00:00Z'))
  assert.equal(v1.categories.raw.total, 5000)
  assert.equal(v1.categories.raw.items.find(i => i.name === 'Wheat')!.onHand, 100)

  // As of Jun 20 → receipt + consumption → 60 @ 50 = 3000.
  const v2 = await computeInventoryValuation(orgId, new Date('2026-06-20T12:00:00Z'))
  assert.equal(v2.categories.raw.total, 3000)
  assert.equal(v2.categories.raw.items.find(i => i.name === 'Wheat')!.onHand, 60)
})

test('asOf IST end-of-day boundary is inclusive of that IST calendar day', async () => {
  await connectDB()
  const orgId = 'val-ist'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'P', tracking: 'derived', unitCost: 2, createdBy: 'qa' })
  // 22:30 IST on Jun 20 (17:00Z) → within IST Jun 20 → included for asOf=Jun 20.
  const inDay = await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  await backdate(MaterialLedger, inDay._id, new Date('2026-06-20T17:00:00Z'))
  // 01:30 IST on Jun 21 (20:00Z) → already next IST day → excluded for asOf=Jun 20.
  const nextDay = await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 50, reason: 'stock_in', createdBy: 'qa' })
  await backdate(MaterialLedger, nextDay._id, new Date('2026-06-20T20:00:00Z'))

  const v = await computeInventoryValuation(orgId, new Date('2026-06-20T12:00:00Z'))
  assert.equal(v.categories.packing.items.find(i => i.name === 'P')!.onHand, 100)
})

test('no asOf → values as of now (all movements counted, asOf returned)', async () => {
  await connectDB()
  const orgId = 'val-now'
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'P', tracking: 'derived', unitCost: 2, createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: pouch._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  const v = await computeInventoryValuation(orgId)
  assert.equal(v.categories.packing.total, 200)
  assert.ok(v.asOf instanceof Date)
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

test('GET /inventory/valuation?asOf=YYYY-MM-DD date-bounds the result', async () => {
  await connectDB()
  const pouch = await PackingMaterial.create({ orgId: 'val-route', category: 'blank_pouch', name: 'RoutePouch', tracking: 'derived', unitCost: 2, createdBy: 'qa' })
  const old = await MaterialLedger.create({ orgId: 'val-route', materialId: pouch._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  await backdate(MaterialLedger, old._id, new Date('2026-06-10T04:00:00Z'))
  const recent = await MaterialLedger.create({ orgId: 'val-route', materialId: pouch._id, delta: 50, reason: 'stock_in', createdBy: 'qa' })
  await backdate(MaterialLedger, recent._id, new Date('2026-06-18T04:00:00Z'))

  const res = await as(MGR).get('/api/inventory/valuation?asOf=2026-06-12')
  assert.equal(res.status, 200)
  assert.equal(res.body.categories.packing.total, 200)   // only the Jun 10 stock_in (100 × 2)

  const bad = await as(MGR).get('/api/inventory/valuation?asOf=not-a-date')
  assert.equal(bad.status, 400)
})
