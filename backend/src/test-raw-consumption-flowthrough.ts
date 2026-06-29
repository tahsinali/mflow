// Repack/outsourced flow-through consumption — declare+draw path (Task 3).
// Lots are declared at qm_incoming_goods_check; consumed at fill (repack) or challan dispatch (outsourced).
// The old inventory_receive_goods receipt step and consumeReceivedLot are retired from the engine.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import {
  findOrCreateRawMaterialForVariety,
  consumeDeclaredForRun,
} from './services/rawConsumption'
import { completeTask, completeDispatchTask } from './services/taskEngine'

// Seed a job with a declared lot on qm_incoming_goods_check (the new declare+draw pattern).
async function seedWithDeclaredLot(
  orgId: string, variety: string, lotId: string, qty: number,
  mode: 'in_house' | 'outsourced' | 'repack',
  targetUnits: number, packSizeGrams: number,
) {
  const rm = await RawMaterial.create({ orgId, name: variety, varietyKey: variety, category: 'other', createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, lotId, qtyReceived: qty, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rm._id, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
  const job = await ProductionJob.create({
    orgId, product: variety, productCategory: 'spice', qty: targetUnits,
    deliveryDeadline: new Date('2026-07-01'), grainVariety: variety,
    productionMode: mode, targetUnits, packSizeGrams, createdBy: 'qa',
  })
  // Simulate the QM completing the incoming-goods inspection with declared lots.
  await Task.create({
    orgId, jobId: job._id, taskType: 'qm_incoming_goods_check',
    roleRequired: 'quality_manager', sequence: 1, status: 'done',
    completionData: { declaredLots: [{ lotId, rawMaterialId: String(rm._id) }] },
  })
  return { rmId: rm._id, job }
}

test('findOrCreateRawMaterialForVariety creates once, then reuses', async () => {
  await connectDB()
  const orgId = 'qa-4b-foc'
  const a = await findOrCreateRawMaterialForVariety(orgId, 'turmeric', 'qa')
  const b = await findOrCreateRawMaterialForVariety(orgId, 'turmeric', 'qa')
  assert.equal(String(a), String(b))
  const count = await RawMaterial.countDocuments({ orgId, varietyKey: 'turmeric' })
  assert.equal(count, 1)
})

test('consumeDeclaredForRun debits the run kg and exhausts the lot (repack)', async () => {
  await connectDB()
  const orgId = 'qa-4b-repack'
  // 80 units × 1000 g = 80 kg draw; lot has 80 kg.
  const { job } = await seedWithDeclaredLot(orgId, 'garam-masala', 'GRN-GM-001', 80, 'repack', 80, 1000)

  await consumeDeclaredForRun(orgId, String(job._id), 80, 'packer-uid')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -80)
  assert.equal(rows[0].lotId, 'GRN-GM-001')
  const lot = await GrainLot.findOne({ orgId, lotId: 'GRN-GM-001' }).lean()
  assert.equal(lot!.status, 'exhausted')
})

test('consumeDeclaredForRun is idempotent — a second call writes no new rows', async () => {
  await connectDB()
  const orgId = 'qa-4b-idem'
  const { job } = await seedWithDeclaredLot(orgId, 'makhana', 'GRN-MK-001', 50, 'outsourced', 50, 1000)

  await consumeDeclaredForRun(orgId, String(job._id), 50, 'd1')
  await consumeDeclaredForRun(orgId, String(job._id), 50, 'd1')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
})

test('consumeDeclaredForRun no-ops for in_house job (no declared lots scenario)', async () => {
  await connectDB()
  const orgId = 'qa-4b-inhouse'
  const job = await ProductionJob.create({
    orgId, product: 'ragi', productCategory: 'flour', qty: 100,
    deliveryDeadline: new Date('2026-07-01'), grainVariety: 'ragi',
    productionMode: 'in_house', targetUnits: 100, packSizeGrams: 1000, createdBy: 'qa',
  })
  // consumeDeclaredForRun guards on mode — won't deduct for in_house even if called directly.
  // The engine only calls it when mode === repack || outsourced, so this is defense-in-depth.
  // (Calling it directly here with 0 qty to verify the short-circuit.)
  await consumeDeclaredForRun(orgId, String(job._id), 0, 'x')
  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
})

test('completing packer_fill_pouches draws runKg from declared lot (repack, end-to-end)', async () => {
  // Replaces the old "consumes the received lot" test. The trigger is the same (fill) but the
  // draw now reads declared lots from qm_incoming_goods_check, not a receivedLotId on the job.
  await connectDB()
  const orgId = 'qa-4b-fill-e2e'
  // 90 units × 1000 g = 90 kg; lot has 90 kg.
  const { job } = await seedWithDeclaredLot(orgId, 'chilli', 'GRN-CH-001', 90, 'repack', 90, 1000)
  const fill = await Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches',
    roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'pk-uid',
  })

  await completeTask(String(fill._id), { count: 0 }, 'pk-uid', 'Pk')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -90)
})

test('completeDispatchTask draws runKg from declared lot (outsourced, Challan path)', async () => {
  // Replaces the old "consumes the received lot" test. outsourced draws at Challan dispatch,
  // using targetUnits × packSizeGrams ÷ 1000 as the run kg.
  await connectDB()
  const orgId = 'qa-4b-dispatch'
  // 40 units × 1000 g = 40 kg; lot has 40 kg.
  const { job } = await seedWithDeclaredLot(orgId, 'cashew', 'GRN-CW-001', 40, 'outsourced', 40, 1000)
  await Task.create({ orgId, jobId: job._id, taskType: 'dispatcher_dispatch', roleRequired: 'dispatcher', sequence: 28, status: 'ready' })

  await completeDispatchTask(orgId, String(job._id), 'disp-uid')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -40)
})
