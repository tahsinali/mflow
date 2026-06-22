import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { consumeInHouseMilling } from './services/rawConsumption'

// Helper: seed a raw material + an open lot with a receipt ledger row of `qty` kg.
async function seedLot(orgId: string, varietyKey: string, lotId: string, qty: number) {
  const rm = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, lotId, qtyReceived: qty, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rm._id, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
  return rm._id
}
async function seedJob(orgId: string, grainVariety: string, milledTotalKg: number, declaredLots: unknown[]) {
  const job = await ProductionJob.create({
    orgId, product: grainVariety, grainVariety, productionMode: 'in_house', milledTotalKg,
    createdBy: 'qa', productCategory: 'flour', qty: milledTotalKg,
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  })
  await Task.create({ orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, status: 'done', completionData: { declaredLots } })
  return job
}

test('single-grain in_house: debits the one declared lot by milled total, exhausts when depleted', async () => {
  await connectDB()
  const orgId = 'qa-c4-single'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-1', 100)
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-RAGI-1', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -100)
  assert.equal(rows[0].lotId, 'GRN-RAGI-1')
  const lot = await GrainLot.findOne({ orgId, lotId: 'GRN-RAGI-1' }).lean()
  assert.equal(lot!.status, 'exhausted')
})

test('idempotent: a second call writes no new consumption rows', async () => {
  await connectDB()
  const orgId = 'qa-c4-idem'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-2', 200)
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-RAGI-2', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')
  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
})

test('blend: splits milled total across declared lots by recipe fraction', async () => {
  await connectDB()
  const orgId = 'qa-c4-blend'
  const a = await seedLot(orgId, 'wheat', 'GRN-W-1', 100)
  const b = await seedLot(orgId, 'ragi', 'GRN-R-1', 100)
  const job = await seedJob(orgId, 'multigrain', 100, [
    { lotId: 'GRN-W-1', rawMaterialId: String(a) }, { lotId: 'GRN-R-1', rawMaterialId: String(b) }])
  await ProductConfig.create({ orgId, productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa',
    grainRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).sort({ lotId: 1 }).lean()
  assert.equal(rows.length, 2)
  const byLot = Object.fromEntries(rows.map(r => [r.lotId, r.delta]))
  assert.equal(byLot['GRN-W-1'], -60)
  assert.equal(byLot['GRN-R-1'], -40)
})

test('single with wrong declared-lot count emits a discrepancy flag and debits nothing', async () => {
  await connectDB()
  const orgId = 'qa-c4-flag'
  await seedLot(orgId, 'ragi', 'GRN-RAGI-3', 100)
  const job = await seedJob(orgId, 'ragi', 100, []) // no declared lots
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a stock_discrepancy flag')
  assert.equal(flag!.source, 'consumption')
  assert.equal(flag!.severity, 'warning')
})

test('over-consumption: debits -100, exhausts lot, emits stock_discrepancy flag when lot goes negative', async () => {
  await connectDB()
  const orgId = 'qa-c4-overcons'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-OC1', 50) // only 50 kg on hand
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-RAGI-OC1', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -100)
  const lot = await GrainLot.findOne({ orgId, lotId: 'GRN-RAGI-OC1' }).lean()
  assert.equal(lot!.status, 'exhausted')
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a stock_discrepancy flag for over-consumption')
})

test('non-in_house (outsourced): consumeInHouseMilling is a no-op — zero consumption rows', async () => {
  await connectDB()
  const orgId = 'qa-c4-outsourced'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-OUT1', 200)
  const job = await ProductionJob.create({
    orgId, product: 'ragi', grainVariety: 'ragi', productionMode: 'outsourced', milledTotalKg: 100,
    createdBy: 'qa', productCategory: 'flour', qty: 100,
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  })
  await Task.create({ orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, status: 'done', completionData: { declaredLots: [{ lotId: 'GRN-RAGI-OUT1', rawMaterialId: String(rmId) }] } })
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
})
