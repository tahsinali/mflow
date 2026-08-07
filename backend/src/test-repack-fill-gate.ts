// backend/src/test-repack-fill-gate.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import ProductConfig from './models/ProductConfig'
import RawMaterialLedger from './models/RawMaterialLedger'
import { evaluateTask } from './services/availability'
import { makeRawMaterial, makeJob } from './test/http'

const ORG = 'org-repack-gate'
beforeAll(async () => { await connectDB() })

// A repack product resolves its material EXCLUSIVELY via ProductConfig.rawMaterialId (no varietyKey
// fallback), so every fixture wires the config the same way real data does — productKey → raw._id.
async function rawWithStock(varietyKey: string, qty: number) {
  const raw = await makeRawMaterial(ORG, { varietyKey, category: 'other' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, qtyReceived: qty, receivedBy: 'seed' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, delta: qty, reason: 'receipt', createdBy: 'seed' })
  await ProductConfig.create({ orgId: ORG, productKey: varietyKey, rawMaterialId: raw._id, updatedBy: 'seed' })
  return raw
}

describe('evaluateTask — repack fill gates on raw stock, not intermediate flour', () => {
  it('is not short when the raw material has stock on hand', async () => {
    await rawWithStock('turmeric', 500)
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'turmeric', targetUnits: 100, packSizeGrams: 500 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'turmeric', packSizeGrams: 500, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages).toHaveLength(0)
    expect(a.maxUnits).toBeGreaterThanOrEqual(100)
  })

  it('is short when the raw material has no stock', async () => {
    const raw = await makeRawMaterial(ORG, { varietyKey: 'jeera', category: 'other' })
    await ProductConfig.create({ orgId: ORG, productKey: 'jeera', rawMaterialId: raw._id, updatedBy: 'seed' })
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'jeera', targetUnits: 100, packSizeGrams: 500 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'jeera', packSizeGrams: 500, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages.length).toBeGreaterThan(0)
  })

  // Regression: a repack job's grainVariety carries the ProductConfig.productKey ('Garam masala'),
  // which can differ from the RawMaterial.varietyKey ('garam-masala'). The gate must resolve stock
  // the same way the consumption path does — productKey → cfg.rawMaterialId — not by assuming
  // grainVariety === varietyKey. (Prod bug: 89.6 kg of Garam Masala on hand, GA-3 hard-blocked.)
  it('resolves stock via ProductConfig.rawMaterialId when productKey differs from varietyKey', async () => {
    const raw = await makeRawMaterial(ORG, { name: 'Garam Masala', varietyKey: 'garam-masala', category: 'other' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: 'L-gm', qtyReceived: 90, receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: 'L-gm', delta: 90, reason: 'receipt', createdBy: 'seed' })
    await ProductConfig.create({ orgId: ORG, productKey: 'Garam masala', rawMaterialId: raw._id, updatedBy: 'seed' })
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'Garam masala', targetUnits: 100, packSizeGrams: 100 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'Garam masala', packSizeGrams: 100, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages).toHaveLength(0)          // 90 kg covers 100 × 0.1 = 10 kg
    expect(a.maxUnits).toBeGreaterThanOrEqual(100)
  })
})
