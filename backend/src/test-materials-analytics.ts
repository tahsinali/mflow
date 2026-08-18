import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import { evaluateWaste, summarizeKpis, type MaterialAgg } from './services/materialsAnalytics'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import RawMaterial from './models/RawMaterial'
import RawMaterialLedger from './models/RawMaterialLedger'
import GrainLot from './models/GrainLot'
import MaterialPO from './models/MaterialPO'
import Consumable from './models/Consumable'
import ConsumableLedger from './models/ConsumableLedger'

const ORG = 'MA-TEST'
const base: MaterialAgg = {
  materialId: 'm1', name: 'X', category: 'packing', unit: 'pieces', unitCost: 10,
  onHand: 0, purchasedW: 0, consumedW: 0, scrapW: 0, onOrder: 0,
  usageTracked: true, grainDiscrepancies: 0, oldestLotAgeDays: null,
}

// ---------- pure classifier ----------

test('a healthy material (bought ≈ used, low cover) raises no flag', () => {
  const row = evaluateWaste({ ...base, onHand: 100, purchasedW: 300, consumedW: 300 }, 30, true)
  expect(row).toBeNull()
})

test('overbuy fires when cover runs past the threshold, valued at the excess', () => {
  // consumedW 100 over 30d = 3.33/day; onHand 2000 = 600d cover; bought 1000 > used 100.
  const row = evaluateWaste({ ...base, onHand: 2000, purchasedW: 1000, consumedW: 100 }, 30, true)!
  expect(row.flags.map(f => f.type)).toContain('overbuy')
  const f = row.flags.find(f => f.type === 'overbuy')!
  expect(f.qty).toBe(900)          // 1000 bought − 100 used
  expect(f.value).toBe(9000)       // 900 × ₹10
  expect(row.wasteValue).toBe(9000)
})

test('overbuy does NOT fire when there is no run-rate (that is stale, not overbuy)', () => {
  const row = evaluateWaste({ ...base, onHand: 500, purchasedW: 500, consumedW: 0 }, 30, true)!
  expect(row.flags.map(f => f.type)).toEqual(['stale'])
})

test('stale values the idle on-hand and reports grain lot age', () => {
  const row = evaluateWaste({ ...base, category: 'grain', unit: 'kg', onHand: 1850, unitCost: 44, oldestLotAgeDays: 74 }, 30, true)!
  const f = row.flags.find(f => f.type === 'stale')!
  expect(f.qty).toBe(1850)
  expect(f.value).toBe(1850 * 44)
  expect(f.detail).toContain('74d')
})

test('packing over-consumption = scrap/misprint, valued', () => {
  const row = evaluateWaste({ ...base, onHand: 400, purchasedW: 200, consumedW: 300, scrapW: 180, unitCost: 12 }, 30, true)!
  const f = row.flags.find(f => f.type === 'overconsume')!
  expect(f.qty).toBe(180)
  expect(f.value).toBe(2160)
})

test('grain over-consumption surfaces discrepancy flags with no ₹ (no yield standard invented)', () => {
  const row = evaluateWaste({ ...base, category: 'grain', unit: 'kg', onHand: 240, purchasedW: 0, consumedW: 2640, grainDiscrepancies: 2 }, 30, true)!
  const f = row.flags.find(f => f.type === 'overconsume')!
  expect(f.value).toBeNull()
  expect(f.detail).toContain('2 discrepancy')
})

test('money-blind: values are stripped but flags + a quantity rank remain', () => {
  const row = evaluateWaste({ ...base, onHand: 2000, purchasedW: 1000, consumedW: 100 }, 30, false)!
  expect(row.wasteValue).toBeNull()
  expect(row.flags[0].value).toBeNull()
  expect(row.rankQty).toBe(900)
})

test('summarizeKpis rolls flag values into the four tiles', () => {
  const rows = [
    evaluateWaste({ ...base, materialId: 'a', onHand: 2000, purchasedW: 1000, consumedW: 100 }, 30, true)!, // overbuy 9000
    evaluateWaste({ ...base, materialId: 'b', onHand: 500, consumedW: 0, unitCost: 4 }, 30, true)!,          // stale 2000
    evaluateWaste({ ...base, materialId: 'c', onHand: 10, consumedW: 5, scrapW: 100, unitCost: 3 }, 30, true)!, // overconsume 300
  ]
  const k = summarizeKpis(rows, 5000, 500, true)
  expect(k.excessPurchasingValue).toBe(9000)
  expect(k.deadStockValue).toBe(2000)
  expect(k.overConsumeValue).toBe(300)
  expect(k.onOrderValue).toBe(5000)
  expect(k.excessPurchasingCount).toBe(1)
})

// ---------- route contract ----------

async function seed() {
  await Promise.all([
    PackingMaterial.deleteMany({ orgId: ORG }), MaterialLedger.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }), RawMaterialLedger.deleteMany({ orgId: ORG }),
    GrainLot.deleteMany({ orgId: ORG }), MaterialPO.deleteMany({ orgId: ORG }),
    Consumable.deleteMany({ orgId: ORG }), ConsumableLedger.deleteMany({ orgId: ORG }),
  ])
  // A consumable with purchases only — no auto-deduction, so it belongs in the purchases view, never 'all'.
  const gloves = await Consumable.create({ orgId: ORG, name: 'Nitrile gloves', unit: 'pieces', unitCost: 5, createdBy: 's' })
  await ConsumableLedger.create({ orgId: ORG, consumableId: gloves._id, delta: 400, reason: 'receipt', createdBy: 's' })
  // A packing pouch heavily overbought: +1000 received, −100 consumed → 900 on-hand, 270d cover.
  const pouch = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: '1kg Ragi pouch', tracking: 'derived', unit: 'pieces', unitCost: 12, createdBy: 's' })
  await MaterialLedger.create({ orgId: ORG, materialId: pouch._id, delta: 1000, reason: 'receipt', createdBy: 's' })
  await MaterialLedger.create({ orgId: ORG, materialId: pouch._id, delta: -100, reason: 'consumption', createdBy: 's' })
  // A stale grain: +1850 received, never consumed → stale, oldest lot age ~0d.
  const grain = await RawMaterial.create({ orgId: ORG, name: 'Foxtail millet', varietyKey: 'foxtail', category: 'grain', unit: 'kg', unitCost: 44, createdBy: 's' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: grain._id, lotId: 'L1', delta: 1850, reason: 'receipt', createdBy: 's' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: grain._id, lotId: 'L1', qtyReceived: 1850, status: 'open', receivedBy: 's' })
  return { pouch, grain }
}

test("'all' view excludes consumables (they have no waste to flag)", async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['plant_manager'], orgId: ORG }).get('/api/materials-analytics?category=all')
  expect(res.status).toBe(200)
  expect(res.body.view).toBe('waste')
  expect(res.body.rows.some((r: any) => r.category === 'consumable')).toBe(false)
})

test('consumable view is a purchases summary — spend + on order, no flags', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['plant_manager'], orgId: ORG }).get('/api/materials-analytics?category=consumable')
  expect(res.status).toBe(200)
  expect(res.body.view).toBe('purchases')
  const gloves = res.body.rows.find((r: any) => r.name === 'Nitrile gloves')
  expect(gloves).toBeTruthy()
  expect(gloves.flags).toEqual([])
  expect(gloves.purchased).toBe(400)
  expect(gloves.purchaseValue).toBe(400 * 5)
  expect(res.body.kpis.totalPurchasedValue).toBe(400 * 5)
  // The waste tiles are inert in this view.
  expect(res.body.kpis.deadStockValue).toBeNull()
  expect(res.body.kpis.staleCount).toBe(0)
})

test('consumable purchases view strips ₹ for money-blind roles', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['ops_manager'], orgId: ORG }).get('/api/materials-analytics?category=consumable')
  expect(res.status).toBe(200)
  const gloves = res.body.rows.find((r: any) => r.name === 'Nitrile gloves')
  expect(gloves.purchased).toBe(400)
  expect(gloves.purchaseValue).toBeNull()
  expect(res.body.kpis.totalPurchasedValue).toBeNull()
})

test('report requires an authorised role', async () => {
  await connectDB()
  expectDenied(await anon().get('/api/materials-analytics'))
  expectDenied(await as({ roles: ['packer'], orgId: ORG }).get('/api/materials-analytics'))
})

test('plant_manager sees flags AND ₹ impact', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['plant_manager'], orgId: ORG }).get('/api/materials-analytics?windowDays=30')
  expect(res.status).toBe(200)
  expect(res.body.moneyVisible).toBe(true)
  const pouch = res.body.rows.find((r: any) => r.name === '1kg Ragi pouch')
  expect(pouch.flags.some((f: any) => f.type === 'overbuy')).toBe(true)
  expect(pouch.wasteValue).toBeGreaterThan(0)
  const grain = res.body.rows.find((r: any) => r.name === 'Foxtail millet')
  expect(grain.flags.some((f: any) => f.type === 'stale')).toBe(true)
  expect(res.body.kpis.deadStockValue).toBe(1850 * 44)
})

// Every ₹ figure on this page is a cost (waste/purchase/on-order value), never revenue, so analyst's
// income/expense split shows it in full (2026-08-19) — same moneyVisible as plant_manager/accountant.
test('analyst sees the same flags AND ₹ — every figure here is a cost, not revenue', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['analyst'], orgId: ORG }).get('/api/materials-analytics')
  expect(res.status).toBe(200)
  expect(res.body.moneyVisible).toBe(true)
  const grain = res.body.rows.find((r: any) => r.name === 'Foxtail millet')
  expect(grain.flags.some((f: any) => f.type === 'stale')).toBe(true)
  expect(grain.wasteValue).not.toBeNull()
  expect(res.body.kpis.deadStockValue).not.toBeNull()
})

test('category filter narrows the scan to one material family', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['plant_manager'], orgId: ORG }).get('/api/materials-analytics?category=grain')
  expect(res.status).toBe(200)
  expect(res.body.rows.every((r: any) => r.category === 'grain')).toBe(true)
  expect(res.body.rows.some((r: any) => r.name === '1kg Ragi pouch')).toBe(false)
})

test('report is org-scoped — another org sees none of these rows', async () => {
  await connectDB(); await seed()
  const res = await as({ roles: ['plant_manager'], orgId: 'OTHER-ORG' }).get('/api/materials-analytics')
  expect(res.status).toBe(200)
  expect(res.body.rows.find((r: any) => r.name === 'Foxtail millet')).toBeUndefined()
})

test('trend returns weekly cumulative purchase-vs-consumption for one material', async () => {
  await connectDB(); const { pouch } = await seed()
  const res = await as({ roles: ['plant_manager'], orgId: ORG }).get(`/api/materials-analytics/trend/${pouch._id}?weeks=12`)
  expect(res.status).toBe(200)
  expect(res.body.buckets).toHaveLength(12)
  const last = res.body.buckets[res.body.buckets.length - 1]
  expect(last.cumPurchased).toBe(1000)   // all activity landed this week
  expect(last.cumConsumed).toBe(100)
})

beforeEach(async () => { await connectDB() })
