import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import MillRun from './models/MillRun'
import SystemFlag from './models/SystemFlag'
import { consumeInHouseMilling } from './services/rawConsumption'
import { completeTask } from './services/taskEngine'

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

// Helper: a second lot for the SAME material (multi-lot FIFO tests).
async function seedLotFor(orgId: string, rawMaterialId: any, lotId: string, qty: number, receivedAt: Date) {
  await GrainLot.create({ orgId, rawMaterialId, lotId, qtyReceived: qty, status: 'open', receivedBy: 'qa', receivedAt })
  await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
}

test('single-grain MULTI-LOT: FIFO splits the milled total across declared lots, oldest first', async () => {
  await connectDB()
  const orgId = 'qa-c4-fifo'
  const rm = await RawMaterial.create({ orgId, name: 'ragi', varietyKey: 'ragi', createdBy: 'qa' })
  await seedLotFor(orgId, rm._id, 'LOT-A', 100, new Date('2026-06-01')) // older
  await seedLotFor(orgId, rm._id, 'LOT-B', 200, new Date('2026-06-10')) // newer
  const job = await seedJob(orgId, 'ragi', 250, [
    { lotId: 'LOT-A', rawMaterialId: String(rm._id) }, { lotId: 'LOT-B', rawMaterialId: String(rm._id) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  const byLot = Object.fromEntries(rows.map(r => [r.lotId, r.delta]))
  assert.equal(byLot['LOT-A'], -100) // older lot fully drawn first
  assert.equal(byLot['LOT-B'], -150) // newer lot takes the remainder (250 − 100)
  const a = await GrainLot.findOne({ orgId, lotId: 'LOT-A' }).lean()
  const b = await GrainLot.findOne({ orgId, lotId: 'LOT-B' }).lean()
  assert.equal(a!.status, 'exhausted') // depleted to 0
  assert.equal(b!.status, 'open')      // 50 kg left
})

test('single-grain MULTI-LOT: declared lots short of the milled total — last lot goes negative + flags', async () => {
  await connectDB()
  const orgId = 'qa-c4-fifo-short'
  const rm = await RawMaterial.create({ orgId, name: 'ragi', varietyKey: 'ragi', createdBy: 'qa' })
  await seedLotFor(orgId, rm._id, 'LOT-A', 100, new Date('2026-06-01'))
  await seedLotFor(orgId, rm._id, 'LOT-B', 200, new Date('2026-06-10'))
  const job = await seedJob(orgId, 'ragi', 350, [ // 350 > 100 + 200
    { lotId: 'LOT-A', rawMaterialId: String(rm._id) }, { lotId: 'LOT-B', rawMaterialId: String(rm._id) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  const byLot = Object.fromEntries(rows.map(r => [r.lotId, r.delta]))
  assert.equal(byLot['LOT-A'], -100)
  assert.equal(byLot['LOT-B'], -250) // absorbs the overflow → 200 − 250 = −50 on hand
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected an over-consumption flag when declared lots fall short')
})

test('direct mapping (config has rawMaterialId 1:1): in_house single-grain still debits the declared lot', async () => {
  // REGRESSION (2026-06-26): the product→raw mapping editor sets ProductConfig.rawMaterialId, which
  // resolveMapping ranks as 'direct' ABOVE in_house 'single'. consumeInHouseMilling had no 'direct'
  // branch and returned silently — so every in_house variety with a configured 1:1 mapping (sharbati,
  // ragi, jowar, …) stopped consuming grain, with no flag. This locks 'direct' to consume.
  await connectDB()
  const orgId = 'qa-c4-direct'
  const rmId = await seedLot(orgId, 'sharbati', 'GRN-SH-1', 300)
  const job = await seedJob(orgId, 'sharbati', 214, [{ lotId: 'GRN-SH-1', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'sharbati', rawMaterialId: rmId, kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -214)
  assert.equal(rows[0].lotId, 'GRN-SH-1')
  assert.equal(String(rows[0].rawMaterialId), String(rmId))
})

test('direct mapping: declared lot whose material ≠ configured material is debited but flagged (advisory)', async () => {
  await connectDB()
  const orgId = 'qa-c4-direct-mismatch'
  const configuredRm = await seedLot(orgId, 'sharbati', 'GRN-SH-CFG', 1) // configured material
  const declaredRm = await seedLot(orgId, 'lokwan', 'GRN-LOK-1', 300)    // actually-used material
  const job = await seedJob(orgId, 'sharbati', 100, [{ lotId: 'GRN-LOK-1', rawMaterialId: String(declaredRm) }])
  await ProductConfig.create({ orgId, productKey: 'sharbati', rawMaterialId: configuredRm, kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  // Inventory accuracy first: the declared lot IS debited (never silently skipped) …
  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lotId, 'GRN-LOK-1')
  assert.equal(rows[0].delta, -100)
  // … but the material mismatch raises an advisory discrepancy flag.
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected an advisory discrepancy flag for the material mismatch')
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
    milledRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })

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

test('completing miller_milling triggers consumption end-to-end', async () => {
  await connectDB()
  const orgId = 'qa-c5-e2e'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-E2E-1', 100)
  const job = await ProductionJob.create({
    orgId, product: 'ragi', grainVariety: 'ragi', productionMode: 'in_house',
    createdBy: 'qa', productCategory: 'flour', qty: 80,
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  })
  await Task.create({
    orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager',
    sequence: 2, status: 'done',
    completionData: { declaredLots: [{ lotId: 'GRN-E2E-1', rawMaterialId: String(rmId) }] },
  })
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })
  // MillRun: status must be 'done' so completeTask passes the mill-runs guard.
  // hopperLoads entries require sacks + kgPerSack + kg per the schema.
  const fakeEquipmentId = new mongoose.Types.ObjectId()
  await MillRun.create({
    orgId, jobId: job._id, equipmentId: fakeEquipmentId, millNumber: 1,
    status: 'done', createdBy: 'miller-uid',
    hopperLoads: [{ sacks: 4, kgPerSack: 20, kg: 80 }],
  })
  // completeTask signature: (taskId, completionData, userId, userName)
  // Task must be in_progress + assignedTo matching userId.
  const milling = await Task.create({
    orgId, jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller',
    sequence: 10, status: 'in_progress', assignedTo: 'miller-uid', assignedToName: 'Miller Name',
    startedAt: new Date(),
  })

  await completeTask(String(milling._id), { result: 'pass' }, 'miller-uid', 'Miller Name')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -80)
})

// ── Slice 4b carried-in hardening: validate declared lots; derive material from the DB lot ──

test('single: a declared lot that does not exist is rejected — flag, no debit', async () => {
  await connectDB()
  const orgId = 'qa-h-missing'
  await seedLot(orgId, 'ragi', 'GRN-REAL', 100)
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-GHOST', rawMaterialId: String(new mongoose.Types.ObjectId()) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a discrepancy flag for the unknown lot')
})

test('single: a declared lot that is not open is rejected — flag, no debit', async () => {
  await connectDB()
  const orgId = 'qa-h-closed'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-CLOSED', 100)
  await GrainLot.findOneAndUpdate({ orgId, lotId: 'GRN-CLOSED' }, { $set: { status: 'closed' } })
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-CLOSED', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a discrepancy flag for the non-open lot')
})

test('single: debit uses the DB lot rawMaterialId, not the client-sent one', async () => {
  await connectDB()
  const orgId = 'qa-h-trust'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-TRUST', 100)
  // Client sends a bogus rawMaterialId in completionData; the debit must use the real lot's material.
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-TRUST', rawMaterialId: String(new mongoose.Types.ObjectId()) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].rawMaterialId), String(rmId))
})

test('blend: a declared lot whose material is not in the recipe is flagged and not debited', async () => {
  await connectDB()
  const orgId = 'qa-h-offrecipe'
  const a = await seedLot(orgId, 'wheat', 'GRN-W', 100)
  const b = await seedLot(orgId, 'ragi', 'GRN-R', 100)
  const c = await seedLot(orgId, 'oats', 'GRN-O', 100)   // not in the recipe
  const job = await seedJob(orgId, 'multigrain', 100, [
    { lotId: 'GRN-W', rawMaterialId: String(a) },
    { lotId: 'GRN-O', rawMaterialId: String(c) },   // off-recipe
  ])
  await ProductConfig.create({ orgId, productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa',
    milledRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  // Only the in-recipe wheat lot is debited; oats (off-recipe) is not.
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lotId, 'GRN-W')
  assert.equal(rows[0].delta, -60)
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a discrepancy flag (off-recipe lot and/or missing ragi portion)')
})
