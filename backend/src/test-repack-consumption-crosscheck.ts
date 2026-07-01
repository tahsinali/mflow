import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { consumeDeclaredForRun } from './services/rawConsumption'
import RawMaterial from './models/RawMaterial'
import RawMaterialLedger from './models/RawMaterialLedger'
import GrainLot from './models/GrainLot'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import mongoose from 'mongoose'

const ORG = 'org-repack-xcheck'
beforeAll(async () => { await connectDB() })

// Build a repack job + a received bulk lot + the QM incoming-goods declaration that points at it.
async function scaffold(opts: { grainVariety: string | null; lotMaterialVariety: string; declaredMaterialId?: string }) {
  const haldi = await RawMaterial.create({ orgId: ORG, name: opts.lotMaterialVariety, varietyKey: opts.lotMaterialVariety, category: 'other', createdBy: 'seed' })
  const lotId = 'LOT-' + new mongoose.Types.ObjectId().toString().slice(-6)
  // GrainLot requires qtyReceived + receivedBy; 'createdBy' is not a schema field.
  await GrainLot.create({ orgId: ORG, lotId, rawMaterialId: haldi._id, qtyReceived: 100, receivedBy: 'seed', status: 'open', receivedAt: new Date(1000) })
  // The ledger enum is ['receipt','consumption','write_off','stock_in','adjustment'] — 'inwarding' is not valid; use 'receipt'.
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: haldi._id, lotId, delta: 100, reason: 'receipt', createdBy: 'seed' })
  // ProductionJob requires product, productCategory, qty, deliveryDeadline.
  const job = await ProductionJob.create({ orgId: ORG, product: opts.lotMaterialVariety, productCategory: 'spice', productionMode: 'repack', grainVariety: opts.grainVariety, targetUnits: 100, packSizeGrams: 100, qty: 100, deliveryDeadline: new Date('2027-01-01'), clientSku: 'HAL-100', batchCode: 'B1', createdBy: 'seed' })
  // The QM declares the lot at incoming-goods QC; declaredMaterialId lets us simulate a mis-declared material.
  await Task.create({ orgId: ORG, jobId: job._id, taskType: 'qm_incoming_goods_check', sequence: 1, roleRequired: 'quality_manager',
    completionData: { declaredLots: [{ lotId, rawMaterialId: String(opts.declaredMaterialId ?? haldi._id) }] } })
  return { job, haldi, lotId }
}

describe('consumeDeclaredForRun — repack material cross-check', () => {
  beforeEach(async () => {
    // Cast to any[] — TypeScript cannot narrow m.deleteMany across the union of model types.
    for (const m of [RawMaterial, RawMaterialLedger, GrainLot, ProductionJob, Task, SystemFlag] as any[]) await m.deleteMany({ orgId: ORG })
  })

  it('deducts 10kg (100 units x 100g) from the declared lot, keyed to the LOT doc material', async () => {
    const { job, haldi, lotId } = await scaffold({ grainVariety: 'haldi', lotMaterialVariety: 'haldi' })
    const debits = await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    expect(debits).toEqual([{ lotId, kg: 10 }])
    const row = await RawMaterialLedger.findOne({ orgId: ORG, jobId: job._id, reason: 'consumption' })
    expect(String(row!.get('rawMaterialId'))).toBe(String(haldi._id))   // trusted lot material
    expect(row!.get('delta')).toBe(-10)
  })

  it('flags when the declared lot material differs from the SKU grainVariety, but still deducts', async () => {
    // Job says grainVariety 'haldi'; the declared lot is actually a 'dhaniya' material.
    const { job } = await scaffold({ grainVariety: 'haldi', lotMaterialVariety: 'dhaniya' })
    await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'stock_discrepancy' })
    expect(flag).toBeTruthy()
    expect(String(flag!.get('message'))).toMatch(/not the material configured/i)
    expect(await RawMaterialLedger.countDocuments({ orgId: ORG, reason: 'consumption' })).toBe(1) // still deducted
  })

  it('does NOT flag when grainVariety is blank (nothing to compare against)', async () => {
    const { job } = await scaffold({ grainVariety: null, lotMaterialVariety: 'haldi' })
    await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'stock_discrepancy' })).toBe(0)
  })
})
