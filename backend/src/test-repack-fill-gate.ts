// backend/src/test-repack-fill-gate.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { evaluateTask } from './services/availability'
import { makeRawMaterial, makeJob } from './test/http'

const ORG = 'org-repack-gate'
beforeAll(async () => { await connectDB() })

async function rawWithStock(varietyKey: string, qty: number) {
  const raw = await makeRawMaterial(ORG, { varietyKey, category: 'other' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, qtyReceived: qty, receivedBy: 'seed' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, delta: qty, reason: 'receipt', createdBy: 'seed' })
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
    await makeRawMaterial(ORG, { varietyKey: 'jeera', category: 'other' })
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'jeera', targetUnits: 100, packSizeGrams: 500 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'jeera', packSizeGrams: 500, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages.length).toBeGreaterThan(0)
  })
})
