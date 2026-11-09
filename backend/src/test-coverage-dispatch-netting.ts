import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makePoDraft, makeRawMaterial } from './test/http'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import ProductConfig from './models/ProductConfig'
import ClientSkuMapping from './models/ClientSkuMapping'
import { computeCoverage } from './services/stockoutForecastDb'

// Material Coverage: what open POs still owe, net of what already shipped (stock came off when it did), not of jobs.

const now = new Date('2026-11-09T00:00:00Z')
const org = () => `cov-disp-${new mongoose.Types.ObjectId()}`
const seedLabel = async (orgId: string, sku = 'S1') => {
  const label = await PackingMaterial.create({ orgId, name: 'Label', category: 'front_label', tracking: 'derived', active: true, createdBy: 'seed' })
  await MaterialBom.create({ orgId, productSku: sku, updatedBy: 'seed', lines: [{ materialId: label._id, qty: 1 }] })
  return label
}
const row = async (orgId: string, id: unknown) => (await computeCoverage(orgId, now)).materials.find(m => m.inputId === String(id))!
const po = (orgId: string, poNumber: string, extra: Record<string, unknown> = {}) => makePoDraft(orgId, {
  status: 'created', poNumber, clientGstin: 'G1', dispatchTargetDate: new Date('2026-11-12T00:00:00Z'),
  lines: [{ clientSku: 'S1', qty: 100, packSizeGrams: 1000, productLabel: 'X' }], ...extra,
})
const ship = (orgId: string, poNumber: string, units: number) => Challan.create({
  orgId, clientGstin: 'G1', poNumbers: [poNumber], status: 'dispatched', dispatchedAt: now, createdBy: 'seed',
  lines: [{ clientSku: 'S1', dispatchedUnits: units }],
})

describe('coverage demand', () => {
  beforeAll(async () => { await connectDB() })

  it('nets each PO by what shipped to THAT PO', async () => {
    const orgId = org()
    const label = await seedLabel(orgId)
    await po(orgId, 'P1'); await po(orgId, 'P2')
    await ship(orgId, 'P1', 70)
    expect((await row(orgId, label._id)).committed).toBe(130) // P1 owes 30, P2 owes 100
  })

  it('a PO past its ship date still counts until it lapses', async () => {
    const orgId = org()
    const label = await seedLabel(orgId)
    await po(orgId, 'LATE', { dispatchTargetDate: new Date('2026-11-01T00:00:00Z'), poExpiryDate: new Date('2026-11-20T00:00:00Z') })
    await po(orgId, 'LAPSED', { dispatchTargetDate: new Date('2026-11-01T00:00:00Z'), poExpiryDate: new Date('2026-11-02T00:00:00Z') })
    expect((await row(orgId, label._id)).committed).toBe(100)
  })

  it('a closed member PO no longer owes anything', async () => {
    const orgId = org()
    const label = await seedLabel(orgId)
    await po(orgId, 'RUN', { lines: [{ clientSku: 'S1', qty: 150, packSizeGrams: 1000, productLabel: 'X' }], sourcePos: [
      { poNumber: 'M1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100 }] },
      { poNumber: 'M2', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50 }] },
    ] })
    await PoCloseout.create({ orgId, poNumber: 'M1', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: now, closedBy: 'u1' })
    expect((await row(orgId, label._id)).committed).toBe(50)
  })

  it('uses the SKU master recipe when the PO line has none, through a flour product', async () => {
    const orgId = org()
    const chana = await makeRawMaterial(orgId, { name: 'Roasted Chana', varietyKey: 'roasted-chana', category: 'grain' })
    await ProductConfig.create({ updatedBy: 'seed', orgId, productKey: 'sattu', yieldPct: 0.5, rawMaterialId: chana._id })
    await ProductConfig.create({ updatedBy: 'seed', orgId, productKey: 'drink', productType: 'blend', yieldPct: 1, blendRecipe: [{ kind: 'grain', ref: 'sattu', fraction: 1 }] })
    await ClientSkuMapping.create({ orgId, clientGstin: 'G1', clientSku: 'S1', grainVariety: 'drink', productLabel: 'X', packSizeGrams: 1000, status: 'confirmed' })
    await po(orgId, 'P1', { lines: [{ clientSku: 'S1', qty: 10, productLabel: 'X' }] })
    expect((await row(orgId, chana._id)).committed).toBe(20) // 10kg / 0.5
  })
})
