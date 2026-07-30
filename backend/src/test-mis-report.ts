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

test('untagged direct expense falls back to overhead instead of vanishing', async () => {
  const sku = 'SHARBATI-5KG'
  await seedMilledSku(sku, 'sharbati', 0.9, 40, 5)
  const job = await ProductionJob.create({ orgId, grainVariety: 'sharbati', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, product: 'Sharbati Flour', productCategory: 'flour', qty: 500, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 500, gstRate: 0.05, unitSellPrice: 60 }],
  })
  // 'freight' is costType:'direct', but this expense carries no clientGstin — must fall to overhead,
  // not disappear (no channel to attribute it to, and no else-branch previously to catch it).
  await Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified',
    lines: [{ categoryKey: 'freight', categoryLabel: 'Freight', amount: 150, expenseDate: new Date('2026-08-12') }] })

  const rep = await computeMisReport(orgId, '2026-08')
  const g1 = rep.channels.find(c => c.channel === 'G1')!
  expect(g1.channelDirect).toBe(0)
  expect(rep.company.overhead).toBe(150)
})

test('assembly-blend lines are excluded from the waterfall and surfaced as flags', async () => {
  const sku = 'SHARBATI-5KG'
  await seedMilledSku(sku, 'sharbati', 0.9, 40, 5)
  const job = await ProductionJob.create({ orgId, grainVariety: 'sharbati', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, product: 'Sharbati Flour', productCategory: 'flour', qty: 500, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 500, gstRate: 0.05, unitSellPrice: 60 }],
  })

  // Assembly-blend product (pancake mix) on a separate channel — no grainRecipe, has blendRecipe.
  const blendSku = 'PANCAKE-MIX-1KG'
  await ProductConfig.create({ orgId, productKey: 'pancake_mix', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'sharbati', fraction: 0.8 }, { kind: 'additive', ref: 'sugar', fraction: 0.2 }],
    updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G2', clientSku: blendSku, productLabel: blendSku, grainVariety: 'pancake_mix', nlc: 90, gstRate: 0.05, status: 'confirmed' })
  const blendJob = await ProductionJob.create({ orgId, grainVariety: 'pancake_mix', clientGstin: 'G2', clientName: 'Zomato', clientSku: blendSku, product: 'Pancake Mix', productCategory: 'mix', qty: 200, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-11'), clientGstin: 'G2', clientName: 'Zomato', createdBy: 'u',
    lines: [{ clientSku: blendSku, jobId: blendJob._id, dispatchedUnits: 40, dispatchedWeightKg: 40, gstRate: 0.05, unitSellPrice: 90 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  // Blend channel never appears in the margin waterfall at all.
  expect(rep.channels.find(c => c.channel === 'G2')).toBeUndefined()
  const flag = rep.blendFlags?.find(f => f.sku === blendSku)
  expect(flag).toBeTruthy()
  expect(flag!.channel).toBe('G2')
  expect(flag!.units).toBe(40)
  expect(flag!.netRevenue).toBe(40 * 90)
  // Company CM1 reflects only the non-blend channel (G1) — the blend line contributes nothing.
  const g1 = rep.channels.find(c => c.channel === 'G1')!
  expect(rep.company.cm1).toBe(g1.cm1)
})

test('multi-grain milled (grainRecipe) COGS sums fraction-weighted grain costs', async () => {
  const wheat = await RawMaterial.create({ orgId, varietyKey: 'wheat', name: 'wheat', unitCost: 30, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: wheat._id, unitCost: 30, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-W', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'wheat', yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })

  const ragi = await RawMaterial.create({ orgId, varietyKey: 'ragi', name: 'ragi', unitCost: 50, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: ragi._id, unitCost: 50, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-R', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'ragi', yieldPct: 0.8, productType: 'milled', updatedBy: 'u' })

  const sku = 'MULTIGRAIN-1KG'
  await ProductConfig.create({ orgId, productKey: 'multigrain', productType: 'milled',
    grainRecipe: [{ rawMaterialId: wheat._id, fraction: 0.6 }, { rawMaterialId: ragi._id, fraction: 0.4 }],
    updatedBy: 'u' })
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: 3, size: '1kg', category: 'blank_pouch', name: `${sku} pouch`, tracking: 'manual', createdBy: 'u' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: sku, productLabel: sku, nlc: 100, gstRate: 0.05, status: 'confirmed' })

  const job = await ProductionJob.create({ orgId, grainVariety: 'multigrain', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, product: 'Multigrain Flour', productCategory: 'flour', qty: 400, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 400, gstRate: 0.05, unitSellPrice: 100 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  const g1 = rep.channels.find(c => c.channel === 'G1')!
  // raw = 400kg × (0.6 × (1+(1-0.9)) × 30 + 0.4 × (1+(1-0.8)) × 50) = 400 × (0.6×1.1×30 + 0.4×1.2×50)
  //     = 400 × (19.8 + 24) = 400 × 43.8 = 17520
  expect(g1.rawMaterial).toBe(17520)
})
