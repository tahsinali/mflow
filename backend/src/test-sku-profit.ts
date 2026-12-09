import { test, expect, describe } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import ProductConfig from './models/ProductConfig'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import ProductionJob from './models/ProductionJob'
import PlannerProduct from './models/PlannerProduct'
import PlannerFamily from './models/PlannerFamily'
import { computeSkuProfitReport } from './services/skuProfit'
import { skuCategory, OTHER_CATEGORY } from './services/skuCategory'

const ORG = 'sku-profit-test'

async function wipe() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }),
    GrainLot.deleteMany({ orgId: ORG }),
    ProductConfig.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }),
    MaterialBom.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }),
    ClientSkuMapping.deleteMany({ orgId: ORG }),
    FinishedGoodsLot.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    PlannerProduct.deleteMany({ orgId: ORG }),
    PlannerFamily.deleteMany({ orgId: ORG }),
  ])
}

describe('computeSkuProfitReport', () => {
  test('rolls up by SKU and by client, flags gaps, filters by status + date range', async () => {
    await connectDB(); await wipe()

    // Ragi Atta: milled, ₹40/kg raw, yield 0.9 → grossUp factor 1/0.9 → raw cost ₹44.44/kg flour.
    // Expressed as `40 / 0.9` rather than a literal so it pins the FORMULA, not an arithmetic result.
    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'RAGI-1KG', lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })

    // Besan: a repack SKU (procured ready — no yield gross-up), ₹50/kg.
    const besan = await RawMaterial.create({ orgId: ORG, varietyKey: 'besan', name: 'Besan', unitCost: 50, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: besan._id, unitCost: 50, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL2', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'besan', rawMaterialId: besan._id, productType: 'milled', updatedBy: 'u' })
    // 'ghost' has no RawMaterial/ProductConfig at all — deliberately uncosted.

    // Pancake Mix: a blend SKU with one repack component (besan at 1.0 fraction).
    await ProductConfig.create({ orgId: ORG, productKey: 'pancake-mix', productType: 'blend', blendRecipe: [{ kind: 'repack', ref: String(besan._id), fraction: 1 }], updatedBy: 'u' })
    const pancakeMix = await PackingMaterial.create({ orgId: ORG, productSku: 'PANCAKE-500G', unitCost: 8, size: '500g', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'PANCAKE-500G', lines: [{ materialId: pancakeMix._id, qty: 1 }], updatedBy: 'u' })

    // Zero-cost raw material: deliberately ₹0, should be flagged.
    const zeroCost = await RawMaterial.create({ orgId: ORG, varietyKey: 'zero-cost-flour', name: 'Zero Cost Flour', unitCost: 0, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: zeroCost._id, unitCost: 0, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL3', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'zero-cost-atta', rawMaterialId: zeroCost._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const zeroCostPouch = await PackingMaterial.create({ orgId: ORG, productSku: 'ZERO-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'ZERO-1KG', lines: [{ materialId: zeroCostPouch._id, qty: 1 }], updatedBy: 'u' })

    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-1', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'created', dispatchTargetDate: new Date('2026-08-10'),
      lines: [
        { clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 100, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
        { clientSku: 'BESAN-1KG', productLabel: 'Besan', qty: 50, unitPrice: 55, packSizeGrams: 1000, grainVariety: 'besan', productionMode: 'repack' },
        { clientSku: 'GHOST-1KG', productLabel: 'Ghost', qty: 10, unitPrice: 30, packSizeGrams: 1000, grainVariety: 'ghost', productionMode: 'in_house' },
        { clientSku: 'FREE-1KG', productLabel: 'Free Sample', qty: 5, unitPrice: null, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
        { clientSku: 'PANCAKE-500G', productLabel: 'Pancake Mix', qty: 40, unitPrice: 80, packSizeGrams: 500, grainVariety: 'pancake-mix', productionMode: 'in_house' },
        { clientSku: 'ZERO-1KG', productLabel: 'Zero Cost Atta', qty: 30, unitPrice: 50, packSizeGrams: 1000, grainVariety: 'zero-cost-flour', productionMode: 'in_house' },
        // Real price, real cost master, but NO packSizeGrams (demand-review-stage line) — finishedKg
        // computes to 0, which must NOT silently book ₹0 raw cost; it's an 'uncosted' gap, not a SKU.
        { clientSku: 'NOWEIGHT-1KG', productLabel: 'No Weight Atta', qty: 15, unitPrice: 60, grainVariety: 'ragi', productionMode: 'in_house' },
        // Costable (real raw cost master) but NO MaterialBom for this SKU — packing cost resolves to
        // ₹0. Unlike NOWEIGHT-1KG, this line DOES count (packing gaps don't exclude) but is flagged.
        { clientSku: 'BESAN-NOBOM-1KG', productLabel: 'Besan (no BOM)', qty: 25, unitPrice: 55, packSizeGrams: 1000, grainVariety: 'besan', productionMode: 'repack' },
      ],
    })
    // Same SKU, different client, worse negotiated price — tests the per-client drilldown + SKU rollup.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-2', clientName: 'Firstclub', clientGstin: 'G2', createdBy: 'u',
      status: 'review', dispatchTargetDate: new Date('2026-08-11'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 20, unitPrice: 45, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })
    // Discarded — must be excluded entirely.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-3', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'discarded', dispatchTargetDate: new Date('2026-08-10'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 1000, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })
    // Out of the requested range — must be excluded.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-4', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'created', dispatchTargetDate: new Date('2026-09-01'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 1000, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })

    const report = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'))

    // Ragi Atta: 100u@₹60 (G1) + 20u@₹45 (G2) = 120 units. Raw cost/kg = 40 * (1 + (1-0.9)) = 44. Packing ₹5/unit.
    const ragiRow = report.skus.find(r => r.clientSku === 'RAGI-1KG')!
    expect(ragiRow.units).toBe(120)
    expect(ragiRow.packSizeGrams).toBe(1000)
    expect(ragiRow.revenue).toBe(100 * 60 + 20 * 45)
    expect(ragiRow.rawCost).toBeCloseTo(120 * (40 / 0.9), 5)
    expect(ragiRow.packingCost).toBe(120 * 5)
    expect(ragiRow.profit).toBeCloseTo(ragiRow.revenue - ragiRow.rawCost - ragiRow.packingCost, 5)
    expect(ragiRow.clients).toHaveLength(2)
    const g2 = ragiRow.clients.find(c => c.clientGstin === 'G2')!
    expect(g2.revenue).toBe(20 * 45)
    expect(g2.profit).toBeCloseTo(20 * 45 - 20 * (40 / 0.9) - 20 * 5, 5)   // this client loses money on this SKU

    // Besan (repack): no yield gross-up, raw cost/kg = 50 flat.
    const besanRow = report.skus.find(r => r.clientSku === 'BESAN-1KG')!
    expect(besanRow.rawCost).toBe(50 * 50)
    expect(besanRow.revenue).toBe(50 * 55)

    // Pancake Mix (blend): 40u@₹80, 500g each = 20kg total. Blend component (besan) at 1.0 fraction, ₹50/kg → 20 * 50 = ₹1000. Packing ₹8/unit.
    const pancakeRow = report.skus.find(r => r.clientSku === 'PANCAKE-500G')!
    expect(pancakeRow.units).toBe(40)
    expect(pancakeRow.revenue).toBe(40 * 80)
    expect(pancakeRow.rawCost).toBeCloseTo(20 * 50, 5)  // 20kg * ₹50/kg
    expect(pancakeRow.packingCost).toBe(40 * 8)
    expect(pancakeRow.profit).toBeCloseTo(pancakeRow.revenue - pancakeRow.rawCost - pancakeRow.packingCost, 5)

    // Ghost (no cost master), Free (null price), Zero (zero raw cost), and NoWeight (missing
    // packSizeGrams → finishedKg 0) are excluded from totals and flagged.
    expect(report.skus.find(r => r.clientSku === 'GHOST-1KG')).toBeUndefined()
    expect(report.skus.find(r => r.clientSku === 'FREE-1KG')).toBeUndefined()
    expect(report.skus.find(r => r.clientSku === 'ZERO-1KG')).toBeUndefined()
    expect(report.skus.find(r => r.clientSku === 'NOWEIGHT-1KG')).toBeUndefined()
    const reasons = report.costGapFlags.map(f => `${f.sku}:${f.reason}`).sort()
    expect(reasons).toEqual(['FREE-1KG:unpriced', 'GHOST-1KG:uncosted', 'NOWEIGHT-1KG:uncosted', 'ZERO-1KG:zero_raw_cost'])

    // Besan (no BOM) still counts as a SKU (packing gaps don't exclude) but is flagged as a cost warning.
    const besanNoBomRow = report.skus.find(r => r.clientSku === 'BESAN-NOBOM-1KG')!
    expect(besanNoBomRow).toBeDefined()
    expect(besanNoBomRow.packingCost).toBe(0)
    const warning = report.costWarnings.find(w => w.sku === 'BESAN-NOBOM-1KG')
    expect(warning).toBeDefined()
    expect(warning!.reason).toBe('zero_packing')
    expect(warning!.units).toBe(25)

    // Totals reconcile to the sum of SKU rows.
    const sumProfit = report.skus.reduce((s, r) => s + r.profit, 0)
    expect(report.totals.profit).toBeCloseTo(sumProfit, 5)
    expect(report.totals.units).toBe(ragiRow.units + besanRow.units + pancakeRow.units + besanNoBomRow.units)

    // clients: both PO clients from the window, regardless of any clientGstin filter applied.
    expect(report.clients.map(c => c.clientGstin).sort()).toEqual(['G1', 'G2'])
  })

  test('clientGstin scopes cells + gap/warning flags to one client, but not the clients option list', async () => {
    await connectDB(); await wipe()

    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'RAGI-1KG', lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })

    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-1', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'created', dispatchTargetDate: new Date('2026-08-10'),
      lines: [
        { clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 100, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
        { clientSku: 'FREE-1KG', productLabel: 'Free Sample', qty: 5, unitPrice: null, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
      ],
    })
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-2', clientName: 'Firstclub', clientGstin: 'G2', createdBy: 'u',
      status: 'review', dispatchTargetDate: new Date('2026-08-11'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 20, unitPrice: 45, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })

    const g1Only = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'), 'G1')
    expect(g1Only.skus).toHaveLength(1)
    expect(g1Only.skus[0].units).toBe(100)
    expect(g1Only.skus[0].clients).toHaveLength(1)
    expect(g1Only.skus[0].clients[0].clientGstin).toBe('G1')
    // FREE-1KG (unpriced) belongs to G1 — the gap flag stays scoped to the filtered client too.
    expect(g1Only.costGapFlags).toHaveLength(1)
    expect(g1Only.costGapFlags[0].channel).toBe('G1')
    // The option list is unfiltered — both clients still selectable from this window.
    expect(g1Only.clients.map(c => c.clientGstin).sort()).toEqual(['G1', 'G2'])

    // Several clients at once: both clients' units land, the option list is unchanged.
    const both = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'), ['G1', 'G2'])
    expect(both.skus.reduce((n, r) => n + r.units, 0)).toBe(120)
    const all = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'), [])
    expect(all.skus.reduce((n, r) => n + r.units, 0)).toBe(120)
  })

  test('prices apply forward: each line costs at the latest price on or before its own date', async () => {
    await connectDB(); await wipe()

    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01T04:00:00Z'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    // Price rises mid-window, at 2026-08-15 10:00 IST.
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 50, receivedAt: new Date('2026-08-15T04:30:00Z'), qtyReceived: 5000, lotId: 'GL2', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })

    const line = (qty: number) => ({ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' })
    // Before the rise, the same day as the rise (later that day counts too), and after it.
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-A', clientName: 'Z', clientGstin: 'G1', createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-10T00:00:00Z'), lines: [line(10)] })
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-B', clientName: 'Z', clientGstin: 'G1', createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-15T02:00:00Z'), lines: [line(10)] })
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-C', clientName: 'Z', clientGstin: 'G1', createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-20T00:00:00Z'), lines: [line(10)] })

    const r = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-09-01'))
    // 10 kg @ 40 + 10 kg @ 50 + 10 kg @ 50 — not 30 kg at the window-end price of 50.
    expect(r.skus[0].rawCost).toBeCloseTo(400 + 500 + 500, 5)

    // A window ending before the rise is unchanged by it.
    const early = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-14'))
    expect(early.skus[0].rawCost).toBeCloseTo(400, 5)
  })

  test('a line uncosted only because its SKU mapping awaits confirmation is flagged unconfirmed_mapping', async () => {
    await connectDB(); await wipe()
    const bajra = await RawMaterial.create({ orgId: ORG, varietyKey: 'bajra', name: 'Bajra', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: bajra._id, unitCost: 40, receivedAt: new Date('2026-07-01'), qtyReceived: 500, lotId: 'GLB', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'bajra', rawMaterialId: bajra._id, yieldPct: 1, productType: 'milled', updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'BAJRA-1KG', productLabel: 'Bajra Atta', packSizeGrams: 1000, grainVariety: 'bajra', productionMode: 'in_house', status: 'pending' })
    // A dispatch line with no job: only the mapping could say it is bajra, and that mapping isn't confirmed.
    await Challan.collection.insertOne({ orgId: ORG, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FC', poNumbers: ['PO-1'], createdBy: 'u',
      lines: [
        { jobId: null, clientSku: 'BAJRA-1KG', dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 70 },
        { jobId: null, clientSku: 'NOMAP-1KG', dispatchedUnits: 5, dispatchedWeightKg: 5, unitSellPrice: 70 },   // no mapping at all
      ] } as any)
    const r = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-09-01'), undefined, 'dispatched')
    expect(r.costGapFlags.find(f => f.sku === 'BAJRA-1KG')?.reason).toBe('unconfirmed_mapping')
    expect(r.costGapFlags.find(f => f.sku === 'NOMAP-1KG')?.reason).toBe('uncosted')

    // Once confirmed, the line is costed.
    await ClientSkuMapping.updateOne({ orgId: ORG, clientSku: 'BAJRA-1KG' }, { $set: { status: 'confirmed' } })
    const after = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-09-01'), undefined, 'dispatched')
    expect(after.costGapFlags.find(f => f.sku === 'BAJRA-1KG')).toBeUndefined()
    expect(after.skus.find(s => s.clientSku === 'BAJRA-1KG')?.rawCost).toBeCloseTo(400, 5)
  })

  test('skuCategory: families first, flours split wheat / non-wheat by grain', () => {
    expect(skuCategory('Pancakes', 'Banana Pancake')).toBe('Breakfast mixes')
    expect(skuCategory('Chilla Mix', 'Sp_Moong_Chilla')).toBe('Breakfast mixes')
    expect(skuCategory('Thekua', 'Gud Thekua')).toBe('Snacks')
    expect(skuCategory('Sattu mixes', 'Mango Sattu Drink')).toBe('Sattu drink mixes')
    expect(skuCategory('Spice in jars', 'chaat-masala')).toBe('Spices')
    expect(skuCategory('Spice in pouches', 'turmeric')).toBe('Spices')
    expect(skuCategory('NOICE Flour', 'sharbati')).toBe('Wheat flours')
    expect(skuCategory('MillStory Flour upto 1Kg - By hand', 'khapli')).toBe('Wheat flours')
    expect(skuCategory('MillStory Flour upto 1Kg - By hand', '2xProteinAtta')).toBe('Wheat flours')
    expect(skuCategory('MillStory Flour upto 1Kg - By hand', 'kuttu')).toBe('Non-wheat flours')   // buckwheat isn't wheat
    expect(skuCategory('MillStory Flour upto 1Kg - By hand', 'sattu')).toBe('Non-wheat flours')  // plain sattu is a flour
    expect(skuCategory(null, 'maize')).toBe('Non-wheat flours')
    expect(skuCategory(null, 'mp-wheat')).toBe('Wheat flours')
    expect(skuCategory(null, 'Thalipeeth')).toBe('Breakfast mixes')
    expect(skuCategory(null, 'makhana')).toBe('Snacks')
    expect(skuCategory('Cookies', null)).toBe('Cookies')   // unknown family keeps its own name
    expect(skuCategory('NOICE Flour', null)).toBe('Flours (grain not set)')   // never guess wheat / non-wheat
    expect(skuCategory(null, null)).toBe(OTHER_CATEGORY)
  })

  test('categories sum to the totals; onRolls SKUs use their ~roll family', async () => {
    await connectDB(); await wipe()
    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    for (const sku of ['RAGI-1KG', 'RAGI-5KG', 'RAGI-500']) await MaterialBom.create({ orgId: ORG, productSku: sku, lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })

    const flour = await PlannerFamily.create({ orgId: ORG, name: 'Flour by hand' })
    const pancakes = await PlannerFamily.create({ orgId: ORG, name: 'Pancakes' })
    // Both clients' 1kg are one product (one ourSku) in a flour family, ragi → non-wheat.
    // The 5kg is on rolls: its plain row says Pancakes, its '~roll' row says flour — the roll row must win.
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-1KG', ourSku: 'MS-RAGI-1', grainVariety: 'ragi', productLabel: 'Ragi 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G2', clientSku: 'RAGI-1KG', ourSku: 'MS-RAGI-1', grainVariety: 'ragi', productLabel: 'Ragi 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-5KG', ourSku: 'MS-RAGI-5', onRolls: true, productLabel: 'Ragi 5kg', status: 'confirmed' })
    await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-RAGI-1', displayName: 'Ragi 1kg', familyId: String(flour._id) })
    await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-RAGI-5', displayName: 'Ragi 5kg', familyId: String(pancakes._id) })
    await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-RAGI-5~roll', displayName: 'Ragi 5kg (rolls)', familyId: String(flour._id), onRolls: true })

    const line = (clientSku: string, qty: number, unitPrice: number, packSizeGrams: number) => ({ clientSku, productLabel: clientSku, qty, unitPrice, packSizeGrams, grainVariety: 'ragi', productionMode: 'in_house' })
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-1', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-10'),
      lines: [line('RAGI-1KG', 100, 60, 1000), line('RAGI-5KG', 10, 280, 5000), line('RAGI-500', 40, 35, 500)] })
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-2', clientName: 'Firstclub', clientGstin: 'G2', createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-10'),
      lines: [line('RAGI-1KG', 20, 65, 1000)] })

    const r = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'))
    const byName = new Map(r.categories.map(c => [c.category, c]))
    expect([...byName.keys()].sort()).toEqual(['Flours (grain not set)', 'Non-wheat flours', OTHER_CATEGORY].sort())
    expect(byName.get('Non-wheat flours')!.units).toBe(120)   // both clients' 1kg
    expect(byName.get('Non-wheat flours')!.skuCount).toBe(1)
    expect(byName.get('Flours (grain not set)')!.units).toBe(10)   // ~roll row's flour family (not Pancakes); no grain on the mapping
    expect(byName.get(OTHER_CATEGORY)!.units).toBe(40)        // RAGI-500 has no mapping
    const sum = (k: 'revenue' | 'profit' | 'units') => r.categories.reduce((n, c) => n + c[k], 0)
    expect(sum('units')).toBe(r.totals.units)
    expect(sum('revenue')).toBeCloseTo(r.totals.revenue, 6)
    expect(sum('profit')).toBeCloseTo(r.totals.profit, 6)
    expect(r.categories.map(c => c.profit)).toEqual([...r.categories.map(c => c.profit)].sort((a, b) => b - a))
  })

  test('ordered: a PO line with no (or a stale) grain is costed by the confirmed mapping', async () => {
    await connectDB(); await wipe()
    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'RAGI-1KG', lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-1KG', grainVariety: 'ragi', productLabel: 'Ragi 1kg', status: 'confirmed' })
    // Raised before the SKU was linked to its recipe: the line snapshotted no grain at all.
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-OLD', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u', status: 'completed', dispatchTargetDate: new Date('2026-08-10'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 10, unitPrice: 60, packSizeGrams: 1000, grainVariety: null, productionMode: 'in_house' }] })
    const r = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'))
    expect(r.costGapFlags).toHaveLength(0)
    expect(r.skus).toHaveLength(1)
    expect(r.skus[0].units).toBe(10)
    expect(r.skus[0].rawCost).toBeCloseTo(10 * 40 / 0.9, 6)
  })

  describe('dispatched basis', () => {
    const FROM = new Date('2026-08-01'), TO = new Date('2026-08-31')
    const dispatched = (clientGstin?: string) => computeSkuProfitReport(ORG, FROM, TO, clientGstin, 'dispatched')
    const map = (clientGstin: string, clientSku: string, extra: object = {}) => ClientSkuMapping.create({ orgId: ORG, clientGstin, clientSku, productLabel: clientSku, status: 'confirmed', ...extra })
    const challan = (clientGstin: string, lines: object[], extra: object = {}) => Challan.create({ orgId: ORG, clientGstin, clientName: clientGstin === 'G1' ? 'Zomato' : 'Firstclub', createdBy: 'u', status: 'dispatched', dispatchedAt: new Date('2026-08-10'), lines, ...extra })
    const order = (clientGstin: string, lines: object[], extra: object = {}) => PoDraft.create({ orgId: ORG, poNumber: `PO-${Math.random()}`, clientName: clientGstin === 'G1' ? 'Zomato' : 'Firstclub', clientGstin, createdBy: 'u', status: 'created', dispatchTargetDate: new Date('2026-08-10'), lines, ...extra })

    async function seedRagi() {
      const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
      await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
      await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
      const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
      await MaterialBom.create({ orgId: ORG, productSku: 'RAGI-1KG', lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })
      await map('G1', 'RAGI-1KG', { grainVariety: 'ragi', productionMode: 'in_house' })
      await map('G2', 'RAGI-1KG', { grainVariety: 'ragi', productionMode: 'in_house' })
    }

    test('counts all three shipped statuses by dispatchedAt; revenue = units x invoice price; weight = dispatchedWeightKg', async () => {
      await connectDB(); await wipe(); await seedRagi()
      // Weight deliberately differs from units x pack size, to pin dispatchedWeightKg as the source.
      const line = { clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', packSizeGrams: 1000, dispatchedUnits: 10, dispatchedWeightKg: 9, unitSellPrice: 60 }
      await challan('G1', [line])
      await challan('G1', [line], { status: 'reconciled' })
      await challan('G1', [line], { status: 'discrepancy' })
      await challan('G1', [{ ...line, dispatchedUnits: 1000 }], { status: 'draft' })
      await challan('G1', [{ ...line, dispatchedUnits: 1000 }], { dispatchedAt: new Date('2026-09-02') })

      const r = await dispatched()
      expect(r.basis).toBe('dispatched')
      const row = r.skus.find(s => s.clientSku === 'RAGI-1KG')!
      expect(row.units).toBe(30)
      expect(row.revenue).toBe(30 * 60)
      expect(row.rawCost).toBeCloseTo(27 * (40 / 0.9), 5)
      expect(row.packingCost).toBe(30 * 5)
    })

    test('resolves mode and variety from a CONFIRMED mapping, job variety first, as computeBase does', async () => {
      await connectDB(); await wipe(); await seedRagi()
      const besan = await RawMaterial.create({ orgId: ORG, varietyKey: 'besan', name: 'Besan', unitCost: 50, createdBy: 'u' })
      await GrainLot.create({ orgId: ORG, rawMaterialId: besan._id, unitCost: 50, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL2', receivedBy: 'u' })
      await ProductConfig.create({ orgId: ORG, productKey: 'besan', rawMaterialId: besan._id, yieldPct: 0.5, productType: 'milled', updatedBy: 'u' })
      await ProductConfig.create({ orgId: ORG, productKey: 'mix', productType: 'blend', blendRecipe: [{ kind: 'repack', ref: String(besan._id), fraction: 1 }], updatedBy: 'u' })
      await map('G1', 'BESAN-1KG', { grainVariety: 'besan', productionMode: 'repack' })
      await map('G1', 'MIX-500G', { grainVariety: 'mix', productionMode: 'in_house' })
      await map('G1', 'WL-1', { productionMode: 'outsourced' })
      await FinishedGoodsLot.create({ orgId: ORG, source: 'white_label', clientSku: 'WL-1', unitCost: 7, producedQty: 100, receivedAt: new Date('2026-08-01'), createdBy: 'u' })
      await map('G1', 'PENDING-1KG', { grainVariety: 'ragi', status: 'pending' })
      // Mapping says ragi, the job says besan: the job wins.
      await map('G1', 'JOB-1KG', { grainVariety: 'ragi', productionMode: 'in_house' })
      const job = await ProductionJob.create({ orgId: ORG, product: 'Besan', productCategory: 'flour', qty: 1, deliveryDeadline: new Date('2026-08-20'), grainVariety: 'besan', createdBy: 'u' })

      const l = (clientSku: string, extra: object = {}) => ({ clientSku, productLabel: clientSku, packSizeGrams: 1000, dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 100, ...extra })
      await challan('G1', [l('BESAN-1KG'), l('MIX-500G'), l('WL-1', { dispatchedWeightKg: 0 }), l('PENDING-1KG'), l('JOB-1KG', { jobId: job._id })])

      const r = await dispatched()
      const raw = (sku: string) => r.skus.find(s => s.clientSku === sku)?.rawCost
      expect(raw('BESAN-1KG')).toBe(10 * 50)                    // repack: no yield gross-up
      expect(raw('MIX-500G')).toBeCloseTo(10 * 50, 5)           // blend roll-up
      expect(raw('WL-1')).toBe(10 * 7)                          // outsourced: per unit, weight-free
      expect(raw('JOB-1KG')).toBeCloseTo(10 * (50 / 0.5), 5)    // job's variety, milled gross-up
      expect(r.costGapFlags.map(f => `${f.sku}:${f.reason}`)).toEqual(['PENDING-1KG:unconfirmed_mapping'])
      expect(r.costWarnings.map(w => w.sku)).not.toContain('WL-1')   // arrives packed, no BOM expected
    })

    test('keeps the cost-gap exclusions and warnings', async () => {
      await connectDB(); await wipe(); await seedRagi()
      const zero = await RawMaterial.create({ orgId: ORG, varietyKey: 'zero', name: 'Zero', unitCost: 0, createdBy: 'u' })
      await GrainLot.create({ orgId: ORG, rawMaterialId: zero._id, unitCost: 0, receivedAt: new Date('2026-08-01'), qtyReceived: 10, lotId: 'GL3', receivedBy: 'u' })
      await ProductConfig.create({ orgId: ORG, productKey: 'zero', rawMaterialId: zero._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
      await map('G1', 'ZERO-1KG', { grainVariety: 'zero' })
      await map('G1', 'FREE-1KG', { grainVariety: 'ragi' })
      await map('G1', 'NOWEIGHT-1KG', { grainVariety: 'ragi' })
      await map('G1', 'NOBOM-1KG', { grainVariety: 'ragi' })

      const l = (clientSku: string, extra: object = {}) => ({ clientSku, productLabel: clientSku, packSizeGrams: 1000, dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 60, ...extra })
      await challan('G1', [
        l('FREE-1KG', { unitSellPrice: undefined }), l('UNMAPPED-1KG'), l('ZERO-1KG'),
        l('NOWEIGHT-1KG', { dispatchedWeightKg: undefined }), l('NOBOM-1KG'), l('RAGI-1KG'),
      ])

      const r = await dispatched()
      expect(r.costGapFlags.map(f => `${f.sku}:${f.reason}`).sort()).toEqual(['FREE-1KG:unpriced', 'NOWEIGHT-1KG:uncosted', 'UNMAPPED-1KG:uncosted', 'ZERO-1KG:zero_raw_cost'])
      expect(r.skus.map(s => s.clientSku).sort()).toEqual(['NOBOM-1KG', 'RAGI-1KG'])
      expect(r.costWarnings.map(w => `${w.sku}:${w.reason}`)).toEqual(['NOBOM-1KG:zero_packing'])
      // Warnings carry the product name for display; a SKU whose only "name" is its code carries none.
      await ClientSkuMapping.updateOne({ orgId: ORG, clientGstin: 'G1', clientSku: 'NOBOM-1KG' }, { productLabel: 'No BOM Atta' })
      await ClientSkuMapping.updateOne({ orgId: ORG, clientGstin: 'G1', clientSku: 'FREE-1KG' }, { productLabel: 'Free Atta' })
      const named = await dispatched()
      expect(named.costWarnings[0].productLabel).toBe('No BOM Atta')
      expect(named.costGapFlags.find(f => f.sku === 'FREE-1KG')!.productLabel).toBe('Free Atta')
      expect(named.costGapFlags.find(f => f.sku === 'UNMAPPED-1KG')!.productLabel).toBeUndefined()
      expect(r.totals.units).toBe(20)
    })

    test('Shipped %: per SKU and client, counts gap-excluded lines, can pass 100%, null with no order, lists unshipped orders', async () => {
      await connectDB(); await wipe(); await seedRagi()
      const ol = (clientSku: string, qty: number) => ({ clientSku, productLabel: clientSku, qty, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' })
      const dl = (clientSku: string, dispatchedUnits: number, extra: object = {}) => ({ clientSku, productLabel: clientSku, packSizeGrams: 1000, dispatchedUnits, dispatchedWeightKg: dispatchedUnits, unitSellPrice: 60, ...extra })
      await order('G1', [ol('RAGI-1KG', 100), ol('NEVER-1KG', 40)])
      await order('G2', [ol('RAGI-1KG', 100)])
      await order('G1', [ol('RAGI-1KG', 500)], { status: 'discarded' })
      await order('G1', [ol('RAGI-1KG', 500)], { dispatchTargetDate: new Date('2026-09-05') })
      await challan('G1', [dl('RAGI-1KG', 80), dl('EARLY-1KG', 5)])
      await map('G1', 'EARLY-1KG', { grainVariety: 'ragi' })
      // G2's line has no price, so it is out of revenue and units, but the goods still shipped.
      await challan('G2', [dl('RAGI-1KG', 70, { unitSellPrice: undefined })])

      const r = await dispatched()
      const ragi = r.skus.find(s => s.clientSku === 'RAGI-1KG')!
      expect(ragi.units).toBe(80)
      expect(ragi.orderedUnits).toBe(200)
      expect(ragi.shippedUnits).toBe(150)
      expect(ragi.shippedPct).toBeCloseTo(0.75, 5)
      expect(ragi.clients.find(c => c.clientGstin === 'G1')!.shippedPct).toBeCloseTo(0.8, 5)
      // Shipped with no order in the window: no ratio rather than a made-up one.
      expect(r.skus.find(s => s.clientSku === 'EARLY-1KG')!.shippedPct).toBeNull()
      expect(r.orderedNotShipped!.map(s => `${s.clientSku}:${s.orderedUnits}`)).toEqual(['NEVER-1KG:40'])
      expect(r.totals.orderedUnits).toBe(240)
      expect(r.totals.shippedUnits).toBe(155)

      // Not capped at 100%: shipped in this window against a smaller order in it.
      await challan('G1', [dl('RAGI-1KG', 60)])
      const over = await dispatched('G1')
      expect(over.skus.find(s => s.clientSku === 'RAGI-1KG')!.shippedPct).toBeCloseTo(1.4, 5)
      // Client filter scopes both sides, but not the option list.
      expect(over.skus.find(s => s.clientSku === 'RAGI-1KG')!.orderedUnits).toBe(100)
      expect(over.clients.map(c => c.clientGstin).sort()).toEqual(['G1', 'G2'])
    })

    test('a dispatch line with no name (GRN-recorded) still shows the product name, never the SKU code when one exists', async () => {
      await connectDB(); await wipe(); await seedRagi()
      const dl = (clientSku: string, extra: object = {}) => ({ clientSku, packSizeGrams: 1000, dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 60, ...extra })
      await ClientSkuMapping.updateOne({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-1KG' }, { productLabel: 'Ragi from mapping' })
      await map('G1', 'NAMED-1KG', { grainVariety: 'ragi', productLabel: 'Name from mapping' })
      await map('G1', 'PACK-1KG', { grainVariety: 'ragi', productLabel: 'Pack from mapping', packSizeGrams: 500 })
      await map('G1', 'PENDING-1KG', { grainVariety: 'ragi', productLabel: 'Pending name', status: 'pending' })
      await ClientSkuMapping.deleteOne({ orgId: ORG, clientGstin: 'G2', clientSku: 'RAGI-1KG' })
      await map('G2', 'RAGI-1KG', { grainVariety: 'ragi', productLabel: 'Ragi for G2' })

      await challan('G1', [
        dl('RAGI-1KG'),                                                 // mapping
        dl('NAMED-1KG'), dl('NAMED-1KG', { productLabel: 'Name on a later line' }),   // a dispatch line beats the mapping, in any order
        dl('PACK-1KG', { packSizeGrams: undefined }),                   // pack size from mapping
        dl('PENDING-1KG'),                                              // pending mapping: name yes, costing no
        dl('NOTHING-1KG'),                                              // no name and no cost source
      ])
      // No mapping at all, but a job gives it a variety, so it gets a row and its name can only come from the PO.
      const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 1, deliveryDeadline: new Date('2026-08-20'), grainVariety: 'ragi', createdBy: 'u' })
      await challan('G1', [dl('JOBONLY-1KG', { jobId: job._id })])
      await order('G1', [{ clientSku: 'JOBONLY-1KG', productLabel: 'Name from PO', qty: 10, unitPrice: 60, packSizeGrams: 1000 }])

      const r = await dispatched()
      const label = (sku: string) => r.skus.find(s => s.clientSku === sku)?.productLabel
      expect(label('RAGI-1KG')).toBe('Ragi from mapping')
      expect(label('NAMED-1KG')).toBe('Name on a later line')
      expect(label('PACK-1KG')).toBe('Pack from mapping')
      expect(r.skus.find(s => s.clientSku === 'PACK-1KG')!.packSizeGrams).toBe(500)
      expect(label('JOBONLY-1KG')).toBe('Name from PO')
      // These have no confirmed mapping, so they stay cost gaps; the name fix must not make them costed.
      expect(label('PENDING-1KG')).toBeUndefined()
      expect(r.costGapFlags.map(f => f.sku).sort()).toEqual(['NOTHING-1KG', 'PENDING-1KG'])
    })

    test('names reach the SKU row and the not-shipped note', async () => {
      await connectDB(); await wipe(); await seedRagi()
      await ClientSkuMapping.deleteOne({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-1KG' })
      await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'RAGI-1KG', productLabel: 'RAGI-1KG', grainVariety: 'ragi', status: 'confirmed' })
      await ClientSkuMapping.updateOne({ orgId: ORG, clientGstin: 'G2', clientSku: 'RAGI-1KG' }, { productLabel: 'Ragi Atta' })
      const dl = { clientSku: 'RAGI-1KG', packSizeGrams: 1000, dispatchedUnits: 10, dispatchedWeightKg: 10, unitSellPrice: 60 }
      await challan('G1', [dl])   // first cell only has the code
      await challan('G2', [dl])   // second client supplies the name
      await map('G1', 'WAITING-1KG', { productLabel: 'Waiting Atta' })
      await order('G1', [{ clientSku: 'WAITING-1KG', qty: 5, unitPrice: 60 }])

      const r = await dispatched()
      expect(r.skus.find(s => s.clientSku === 'RAGI-1KG')!.productLabel).toBe('Ragi Atta')
      expect(r.orderedNotShipped!.map(s => s.productLabel)).toEqual(['Waiting Atta'])
    })

    test("one client's codes for the same product merge into one row; other clients' codes stay apart", async () => {
      await connectDB(); await wipe(); await seedRagi()
      // FirstClub: two GSTINs (same PAN) and two codes for one product. Hyperpure: a different company, same product.
      const FC_BLR = '29AAGCF0834Q1Z4', FC_HYD = '36AAGCF0834Q1Z9', HP = '29AAACZ8867B1ZW'
      const m = { grainVariety: 'ragi', productionMode: 'in_house', ourSku: 'MS-RAGI-1' }
      await map(FC_BLR, 'FC-OLD', { ...m, productLabel: 'Ragi Atta' })
      await map(FC_BLR, 'FC-NEW', m)
      await map(FC_HYD, 'FC-OLD', m)
      await map(HP, 'HP-1', m)
      const dl = (clientSku: string, units: number) => ({ clientSku, packSizeGrams: 1000, dispatchedUnits: units, dispatchedWeightKg: units, unitSellPrice: 60 })
      await challan(FC_BLR, [dl('FC-NEW', 30), dl('FC-OLD', 10)])
      await challan(FC_HYD, [dl('FC-OLD', 5)])
      await challan(HP, [dl('HP-1', 7)])
      await order(FC_BLR, [{ clientSku: 'FC-OLD', qty: 20, unitPrice: 60 }, { clientSku: 'FC-NEW', qty: 30, unitPrice: 60 }])

      const r = await dispatched()
      const fc = r.skus.find(s => s.clientSkus.includes('FC-NEW'))!
      expect(fc.clientSku).toBe('FC-NEW')                 // most units leads
      expect(fc.clientSkus).toEqual(['FC-NEW', 'FC-OLD'])
      expect(fc.productLabel).toBe('Ragi Atta')           // a merged code's name when the lead has none
      expect(fc.units).toBe(45)
      expect(fc.clients.map(c => [c.clientGstin, c.units]).sort()).toEqual([[FC_BLR, 40], [FC_HYD, 5]])
      expect(fc.orderedUnits).toBe(50)
      expect(fc.shippedUnits).toBe(45)
      expect(fc.clients.find(c => c.clientGstin === FC_BLR)!.orderedUnits).toBe(50)
      const hp = r.skus.find(s => s.clientSku === 'HP-1')!
      expect(hp.clientSkus).toEqual(['HP-1'])
      expect(hp.units).toBe(7)
      expect(r.totals.units).toBe(52)
    })

    test('ordered basis ignores challans and carries no shipped figures', async () => {
      await connectDB(); await wipe(); await seedRagi()
      await order('G1', [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi', qty: 10, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }])
      await challan('G1', [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi', packSizeGrams: 1000, dispatchedUnits: 999, dispatchedWeightKg: 999, unitSellPrice: 60 }])
      const r = await computeSkuProfitReport(ORG, FROM, TO)
      expect(r.basis).toBe('ordered')
      expect(r.skus[0].units).toBe(10)
      expect(r.skus[0].shippedPct).toBeUndefined()
      expect(r.totals.shippedPct).toBeUndefined()
      expect(r.orderedNotShipped).toBeUndefined()
    })
  })
})
