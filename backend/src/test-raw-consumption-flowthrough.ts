// M5 Slice 4b — repack/outsourced flow-through consumption.
// Auto-link at receipt: inventory_receive_goods creates a cost-bearing RawMaterial lot and stamps
// it onto the job; the whole lot is consumed at the trigger task (repack → packer_fill_pouches,
// outsourced → dispatcher_dispatch, incl. the M6 Challan completeDispatchTask path).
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
  consumeReceivedLot,
} from './services/rawConsumption'
import { completeTask, completeDispatchTask } from './services/taskEngine'

// Seed a received lot for a job: RawMaterial + open GrainLot + receipt ledger row, stamped on the job.
async function seedReceivedLot(orgId: string, variety: string, lotId: string, qty: number, mode: 'in_house' | 'outsourced' | 'repack') {
  const rm = await RawMaterial.create({ orgId, name: variety, varietyKey: variety, category: 'other', createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, lotId, qtyReceived: qty, unitCost: 200, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rm._id, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
  const job = await ProductionJob.create({ orgId, product: variety, productCategory: 'spice', qty: qty, deliveryDeadline: new Date('2026-07-01'), grainVariety: variety, productionMode: mode, receivedLotId: lotId, createdBy: 'qa' })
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

test('consumeReceivedLot debits the whole received lot and exhausts it (repack)', async () => {
  await connectDB()
  const orgId = 'qa-4b-repack'
  const { job } = await seedReceivedLot(orgId, 'garam-masala', 'GRN-GM-001', 80, 'repack')

  await consumeReceivedLot(orgId, String(job._id), 'packer-uid')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -80)
  assert.equal(rows[0].lotId, 'GRN-GM-001')
  const lot = await GrainLot.findOne({ orgId, lotId: 'GRN-GM-001' }).lean()
  assert.equal(lot!.status, 'exhausted')
})

test('consumeReceivedLot is idempotent — a second call writes no new rows', async () => {
  await connectDB()
  const orgId = 'qa-4b-idem'
  const { job } = await seedReceivedLot(orgId, 'makhana', 'GRN-MK-001', 50, 'outsourced')

  await consumeReceivedLot(orgId, String(job._id), 'd1')
  await consumeReceivedLot(orgId, String(job._id), 'd1')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
})

test('consumeReceivedLot no-ops for a job with no received lot (in_house)', async () => {
  await connectDB()
  const orgId = 'qa-4b-inhouse'
  const job = await ProductionJob.create({ orgId, product: 'ragi', productCategory: 'flour', qty: 100, deliveryDeadline: new Date('2026-07-01'), grainVariety: 'ragi', productionMode: 'in_house', createdBy: 'qa' })
  await consumeReceivedLot(orgId, String(job._id), 'x')
  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
})

test('completing inventory_receive_goods creates a cost-bearing lot and stamps it on the job', async () => {
  await connectDB()
  const orgId = 'qa-4b-receive'
  const job = await ProductionJob.create({ orgId, product: 'pepper', productCategory: 'spice', qty: 120, deliveryDeadline: new Date('2026-07-01'), grainVariety: 'pepper', productionMode: 'repack', createdBy: 'qa' })
  const recv = await Task.create({ orgId, jobId: job._id, taskType: 'inventory_receive_goods', roleRequired: 'inventory_manager', sequence: 1, status: 'in_progress', assignedTo: 'inv-uid' })

  await completeTask(String(recv._id), { receivedKg: 120, unitCost: 350, vendorLot: 'VL-9' }, 'inv-uid', 'Inv')

  const lot = await GrainLot.findOne({ orgId }).lean()
  assert.ok(lot, 'a lot should be created at receipt')
  assert.equal(lot!.qtyReceived, 120)
  assert.equal(lot!.unitCost, 350)
  const rm = await RawMaterial.findOne({ orgId, varietyKey: 'pepper' }).lean()
  assert.ok(rm, 'raw material auto-created for the variety')
  const fresh = await ProductionJob.findById(job._id).lean()
  assert.equal(fresh!.receivedLotId, lot!.lotId)
  const receipt = await RawMaterialLedger.find({ orgId, lotId: lot!.lotId, reason: 'receipt' }).lean()
  assert.equal(receipt.length, 1)
  assert.equal(receipt[0].delta, 120)
})

test('completing packer_fill_pouches consumes the received lot (repack, end-to-end)', async () => {
  await connectDB()
  const orgId = 'qa-4b-fill-e2e'
  const { job } = await seedReceivedLot(orgId, 'chilli', 'GRN-CH-001', 90, 'repack')
  const fill = await Task.create({ orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'pk-uid' })

  await completeTask(String(fill._id), { count: 0 }, 'pk-uid', 'Pk')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -90)
})

test('completeDispatchTask consumes the received lot (outsourced, Challan path)', async () => {
  await connectDB()
  const orgId = 'qa-4b-dispatch'
  const { job } = await seedReceivedLot(orgId, 'cashew', 'GRN-CW-001', 40, 'outsourced')
  await Task.create({ orgId, jobId: job._id, taskType: 'dispatcher_dispatch', roleRequired: 'dispatcher', sequence: 28, status: 'ready' })

  await completeDispatchTask(orgId, String(job._id), 'disp-uid')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -40)
})
