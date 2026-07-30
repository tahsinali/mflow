import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import Challan from './models/Challan'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import MaterialBom from './models/MaterialBom'
import PackingMaterial from './models/PackingMaterial'
import ProductionJob from './models/ProductionJob'
import ClientSkuMapping from './models/ClientSkuMapping'
import WorkerWage from './models/WorkerWage'
import Expense from './models/Expense'
import Organization from './models/Organization'
import { computeMisReport } from './services/mis'

let orgId: string
beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': [
    { key: 'freight', label: 'Freight', costType: 'direct', usableFor: ['expense'], active: true },
    { key: 'rent', label: 'Rent', costType: 'overhead', usableFor: ['expense'], active: true },
  ] } })
})

async function seedMilledSku(sku: string, variety: string, yieldPct: number, grainCost: number, bomCost: number) {
  const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: grainCost, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: grainCost, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-1', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: variety, yieldPct, productType: 'milled', updatedBy: 'u' })
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: bomCost, size: '5kg', category: 'blank_pouch', name: `${sku} pouch`, tracking: 'manual', createdBy: 'u' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 60, gstRate: 0.05, status: 'confirmed' })
}

test('single milled channel builds a correct waterfall', async () => {
  const sku = 'SHARBATI-5KG'
  await seedMilledSku(sku, 'sharbati', 0.9, 40 /* ₹/kg */, 5 /* ₹/unit packing */)
  const job = await ProductionJob.create({ orgId, grainVariety: 'sharbati', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, product: 'Sharbati Flour', productCategory: 'flour', qty: 500, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 500, gstRate: 0.05, unitSellPrice: 60 }],
  })
  await WorkerWage.create({ orgId, workerName: 'Ravi', monthlyWage: 1000, effectiveMonth: '2026-08', createdBy: 'u' })
  await Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified', clientGstin: 'G1', clientName: 'FirstClub',
    lines: [{ categoryKey: 'freight', categoryLabel: 'Freight', amount: 200, expenseDate: new Date('2026-08-12') }] })

  const rep = await computeMisReport(orgId, '2026-08')
  const g1 = rep.channels.find(c => c.channel === 'G1')!
  // revenue = 100 × 60 = 6000
  expect(g1.netRevenue).toBe(6000)
  // raw = 500kg × (1 + (1-0.9)) = 550kg × 40 = 22000  → (loss-making by design, fine for the math check)
  expect(g1.rawMaterial).toBe(22000)
  // packing = 100 × 5 = 500 ; labour = 1000 (only channel) ; channelDirect = 200 (freight)
  expect(g1.packing).toBe(500)
  expect(g1.labour).toBe(1000)
  expect(g1.channelDirect).toBe(200)
})
