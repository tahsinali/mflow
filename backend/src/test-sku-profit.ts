import { test, expect, describe } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import ProductConfig from './models/ProductConfig'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import { computeSkuProfitReport } from './services/skuProfit'

const ORG = 'sku-profit-test'

async function wipe() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }),
    GrainLot.deleteMany({ orgId: ORG }),
    ProductConfig.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }),
    MaterialBom.deleteMany({ orgId: ORG }),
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
  })
})
