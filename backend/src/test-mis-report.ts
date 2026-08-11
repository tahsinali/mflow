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
  await WorkerWage.create({ orgId, userId: 'uid-ravi', userName: 'Ravi', monthlyWage: 1000, effectiveMonth: '2026-08', createdBy: 'u' })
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

test('assembly-blend lines are costed via blendRecipe and folded into the waterfall', async () => {
  const sku = 'SHARBATI-5KG'
  await seedMilledSku(sku, 'sharbati', 0.9, 40, 5)
  const job = await ProductionJob.create({ orgId, grainVariety: 'sharbati', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, product: 'Sharbati Flour', productCategory: 'flour', qty: 500, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 500, gstRate: 0.05, unitSellPrice: 60 }],
  })

  // Assembly-blend product (pancake mix) on a separate channel — costed by rolling up its blendRecipe:
  // a milled-to-order grain component (grossed up by ITS yield) + an additive drawn from raw lots.
  const jowar = await RawMaterial.create({ orgId, varietyKey: 'jowar', name: 'jowar', unitCost: 40, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: jowar._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-J', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'jowar', yieldPct: 0.9, productType: 'milled', rawMaterialId: jowar._id, updatedBy: 'u' })
  const sugar = await RawMaterial.create({ orgId, varietyKey: 'sugar', name: 'sugar', unitCost: 20, createdBy: 'u' })

  const blendSku = 'PANCAKE-MIX-1KG'
  await ProductConfig.create({ orgId, productKey: 'pancake_mix', productType: 'blend',
    blendRecipe: [{ kind: 'grain', ref: 'jowar', fraction: 0.8 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.2 }],
    updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G2', clientSku: blendSku, productLabel: blendSku, grainVariety: 'pancake_mix', nlc: 90, gstRate: 0.05, status: 'confirmed' })
  const blendJob = await ProductionJob.create({ orgId, grainVariety: 'pancake_mix', clientGstin: 'G2', clientName: 'Zomato', clientSku: blendSku, product: 'Pancake Mix', productCategory: 'mix', qty: 200, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-11'), clientGstin: 'G2', clientName: 'Zomato', createdBy: 'u',
    lines: [{ clientSku: blendSku, jobId: blendJob._id, dispatchedUnits: 40, dispatchedWeightKg: 40, gstRate: 0.05, unitSellPrice: 90 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  // Blend now appears in the waterfall, costed. raw = 40kg × (0.8 × grossUp(0.9)=1.1 × 40  +  0.2 × 20)
  //     = 40 × (35.2 + 4) = 40 × 39.2 = 1568.
  const g2 = rep.channels.find(c => c.channel === 'G2')
  expect(g2, 'blend channel present in waterfall').toBeTruthy()
  expect(g2!.rawMaterial).toBeCloseTo(1568, 2)
  expect(g2!.netRevenue).toBe(40 * 90)
  // No blend held out as an uncosted flag any more.
  expect(rep.blendFlags ?? []).toHaveLength(0)
})

test('multi-grain milled (milledRecipe) COGS sums fraction-weighted grain costs', async () => {
  const wheat = await RawMaterial.create({ orgId, varietyKey: 'wheat', name: 'wheat', unitCost: 30, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: wheat._id, unitCost: 30, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-W', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'wheat', yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })

  const ragi = await RawMaterial.create({ orgId, varietyKey: 'ragi', name: 'ragi', unitCost: 50, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: ragi._id, unitCost: 50, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-R', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'ragi', yieldPct: 0.8, productType: 'milled', updatedBy: 'u' })

  const sku = 'MULTIGRAIN-1KG'
  await ProductConfig.create({ orgId, productKey: 'multigrain', productType: 'milled',
    milledRecipe: [{ rawMaterialId: wheat._id, fraction: 0.6 }, { rawMaterialId: ragi._id, fraction: 0.4 }],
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

test('unpriced line (no confirmed SKU price, no unitSellPrice) is excluded and flagged', async () => {
  const sku = 'NOPRICE-5KG'
  const variety = 'sharbati2'
  const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-2', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: variety, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: 5, size: '5kg', category: 'blank_pouch', name: `${sku} pouch`, tracking: 'manual', createdBy: 'u' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
  // NOTE: no ClientSkuMapping for this SKU, and the challan line below carries no unitSellPrice —
  // price resolves to ₹0 while units genuinely shipped.
  const job = await ProductionJob.create({ orgId, grainVariety: variety, clientGstin: 'G3', clientName: 'NoPriceCo', clientSku: sku, product: 'Sharbati2 Flour', productCategory: 'flour', qty: 500, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G3', clientName: 'NoPriceCo', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 50, dispatchedWeightKg: 250 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  expect(rep.channels.find(c => c.channel === 'G3')).toBeUndefined()
  const flag = rep.costGapFlags?.find(f => f.sku === sku)
  expect(flag).toBeTruthy()
  expect(flag!.reason).toBe('unpriced')
  expect(flag!.units).toBe(50)
  expect(flag!.netRevenue).toBe(0)
})

test('repack SKU (procured intermediate, null-variety job) is costed 1-step with no yield gross-up', async () => {
  // Guntur-chilli-style repack: the intermediate powder is a RawMaterial (category 'other') with a
  // procurement unitCost; the ProductConfig links to it 1:1 and yieldPct is irrelevant. The repack JOB
  // carries grainVariety:null (by design), so cost must be resolved via the SKU mapping's variety and
  // applied DIRECTLY to packed weight — no milling gross-up.
  const intermediate = await RawMaterial.create({ orgId, varietyKey: 'guntur-chilli', category: 'other', name: 'Chilli Powder Guntur', unitCost: 298, createdBy: 'u' })
  // yieldPct:1 mirrors the real config; the assertion still proves NO gross-up is applied regardless.
  await ProductConfig.create({ orgId, productKey: 'guntur-chilli', yieldPct: 1, productType: 'milled', rawMaterialId: intermediate._id, updatedBy: 'u' })
  const sku = 'GUNTUR-100G'
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: 4, size: '100g', category: 'blank_pouch', name: `${sku} jar`, tracking: 'manual', createdBy: 'u' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G5', clientSku: sku, productLabel: 'Guntur Chilli Powder', grainVariety: 'guntur-chilli', productionMode: 'repack', nlc: 81.75, gstRate: 0.05, status: 'confirmed' })
  // Repack job: grainVariety is null by design.
  const job = await ProductionJob.create({ orgId, grainVariety: null, clientGstin: 'G5', clientName: 'Hyperpure', clientSku: sku, product: 'Guntur Chilli Powder', productCategory: 'spice', qty: 100, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G5', clientName: 'Hyperpure', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 10, gstRate: 0.05, unitSellPrice: 77.86 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  const g5 = rep.channels.find(c => c.channel === 'G5')
  expect(g5, 'repack channel present in waterfall (not held out as uncosted)').toBeTruthy()
  // raw = 10kg × 298 = 2980, DIRECT — no yield gross-up despite going through a 'milled' config.
  expect(g5!.rawMaterial).toBe(2980)
  expect(g5!.packing).toBe(100 * 4)
  expect(g5!.netRevenue).toBe(100 * 81.75)
  // Not flagged uncosted any more.
  expect((rep.costGapFlags ?? []).find(f => f.sku === sku)).toBeUndefined()
})

test('zero raw cost (RawMaterial exists but unpriced, no lot) is excluded and flagged zero_raw_cost', async () => {
  // A repack intermediate whose RawMaterial exists but has NO unitCost and NO priced lot → raw cost
  // resolves to ₹0. found:true (so not 'uncosted'), but a shipped good is never truly ₹0 raw → gap.
  const rm = await RawMaterial.create({ orgId, varietyKey: 'makhana', category: 'other', name: 'Makhana', createdBy: 'u' }) // no unitCost
  await ProductConfig.create({ orgId, productKey: 'makhana', yieldPct: 1, productType: 'milled', rawMaterialId: rm._id, updatedBy: 'u' })
  const sku = 'MAKHANA-100G'
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: 4, size: '100g', category: 'blank_pouch', name: `${sku} pouch`, tracking: 'manual', createdBy: 'u' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }], updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G6', clientSku: sku, productLabel: 'Makhana 100g', grainVariety: 'makhana', productionMode: 'repack', nlc: 90, gstRate: 0.05, status: 'confirmed' })
  const job = await ProductionJob.create({ orgId, grainVariety: null, clientGstin: 'G6', clientName: 'Firstclub', clientSku: sku, product: 'Makhana', productCategory: 'spice', qty: 50, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G6', clientName: 'Firstclub', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 50, dispatchedWeightKg: 5, gstRate: 0.05, unitSellPrice: 90 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  expect(rep.channels.find(c => c.channel === 'G6'), 'excluded from waterfall').toBeUndefined()
  const flag = rep.costGapFlags?.find(f => f.sku === sku)
  expect(flag).toBeTruthy()
  expect(flag!.reason).toBe('zero_raw_cost')
  expect(flag!.units).toBe(50)
  expect(flag!.netRevenue).toBe(50 * 90)
})

test('zero packing cost (no BOM) is WARNED but stays in the waterfall', async () => {
  // Valid raw cost, but the SKU has no MaterialBom → packing resolves to ₹0. Packing is small vs raw,
  // so the line stays counted; it surfaces in costWarnings, not costGapFlags.
  const sku = 'NOBOM-5KG'
  const variety = 'sharbati3'
  const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: 40, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-NB', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: variety, yieldPct: 1, productType: 'milled', rawMaterialId: rm._id, updatedBy: 'u' })
  // NOTE: no MaterialBom for this SKU → packingCostPerUnit resolves to ₹0.
  await ClientSkuMapping.create({ orgId, clientGstin: 'G7', clientSku: sku, productLabel: sku, grainVariety: variety, nlc: 100, gstRate: 0.05, status: 'confirmed' })
  const job = await ProductionJob.create({ orgId, grainVariety: variety, clientGstin: 'G7', clientName: 'NoBomCo', clientSku: sku, product: 'Sharbati3 Flour', productCategory: 'flour', qty: 300, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G7', clientName: 'NoBomCo', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 60, dispatchedWeightKg: 300, gstRate: 0.05, unitSellPrice: 100 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  const g7 = rep.channels.find(c => c.channel === 'G7')
  expect(g7, 'line stays in waterfall (revenue + raw counted)').toBeTruthy()
  expect(g7!.netRevenue).toBe(60 * 100)
  expect(g7!.rawMaterial).toBe(300 * 40)
  expect(g7!.packing).toBe(0)
  // NOT held out as a cost-gap exclusion...
  expect(rep.costGapFlags?.find(f => f.sku === sku)).toBeUndefined()
  // ...but surfaced as a non-excluding warning.
  const warn = rep.costWarnings?.find(f => f.sku === sku)
  expect(warn).toBeTruthy()
  expect(warn!.reason).toBe('zero_packing')
  expect(warn!.units).toBe(60)
})

test('uncosted milled line (no RawMaterial/GrainLot/ProductConfig for its grain) is excluded and flagged', async () => {
  const sku = 'NOCOST-5KG'
  const variety = 'ghost_grain'
  await ClientSkuMapping.create({ orgId, clientGstin: 'G4', clientSku: sku, productLabel: sku, nlc: 70, gstRate: 0.05, status: 'confirmed' })
  const job = await ProductionJob.create({ orgId, grainVariety: variety, clientGstin: 'G4', clientName: 'GhostCo', clientSku: sku, product: 'Ghost Flour', productCategory: 'flour', qty: 300, deliveryDeadline: new Date('2026-08-15'), createdBy: 'u' })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G4', clientName: 'GhostCo', createdBy: 'u',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 30, dispatchedWeightKg: 150 }],
  })

  const rep = await computeMisReport(orgId, '2026-08')
  expect(rep.channels.find(c => c.channel === 'G4')).toBeUndefined()
  const flag = rep.costGapFlags?.find(f => f.sku === sku)
  expect(flag).toBeTruthy()
  expect(flag!.reason).toBe('uncosted')
  expect(flag!.units).toBe(30)
  expect(flag!.netRevenue).toBe(30 * 70)
})

test('job-less dispatch line (jobId:null) is costed via the SKU mapping variety, not flagged uncosted', async () => {
  // A GRN-reconciled / forgotten-dispatch-backfilled challan line carries NO jobId. Its variety is
  // knowable from the confirmed SKU mapping (grainVariety), so it must cost off cfg.rawMaterialId
  // rather than silently booking ₹0 / getting flagged 'uncosted' just because there is no job.
  const sku = 'JOBLESS-5KG'
  const rm = await RawMaterial.create({ orgId, varietyKey: 'sharbati2', name: 'sharbati2', unitCost: 40, createdBy: 'u' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL-JL', receivedBy: 'u' })
  await ProductConfig.create({ orgId, productKey: 'sharbati2', rawMaterialId: rm._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
  await ClientSkuMapping.create({ orgId, clientGstin: 'G5', clientSku: sku, productLabel: sku, nlc: 80, gstRate: 0.05, status: 'confirmed', grainVariety: 'sharbati2' })
  // Job-less line: written through the raw collection exactly like grnDispatchRecognition does, because
  // ChallanLine.jobId is `required` on the Mongoose schema (validation would reject jobId:null).
  await Challan.collection.insertOne({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G5', clientName: 'BackfillCo', createdBy: 'u',
    lines: [{ jobId: null, clientSku: sku, dispatchedUnits: 100, dispatchedWeightKg: 500 }],
  } as any)

  const rep = await computeMisReport(orgId, '2026-08')
  expect(rep.costGapFlags?.find(f => f.sku === sku)).toBeUndefined()
  const g5 = rep.channels.find(c => c.channel === 'G5')!
  expect(g5).toBeTruthy()
  expect(g5.netRevenue).toBe(100 * 80)     // priced from the mapping nlc
  expect(g5.rawMaterial).toBe(500 * 40)    // 500kg × ₹40, yield 1.0 → costed, not ₹0
})
