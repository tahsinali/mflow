// Task 3 (TDD RED first): repack job draws runKg from declared lots at fill.
// declare+draw path: inspection declares lots → fill consumes targetUnits×packSizeGrams÷1000 kg.
// No inventory_receive_goods task exists in the graph.
import { beforeAll, it, expect } from 'vitest'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { completeTask } from './services/taskEngine'

const ORG = 'qa-task3-repack'

beforeAll(async () => { await connectDB() })

it('repack fill draws runKg from declared lot (100 units × 500 g = 50 kg)', async () => {
  // Seed: raw material + open lot BULK-1 (500 kg available) + receipt ledger row
  const rm = await RawMaterial.create({ orgId: ORG, name: 'haldi', varietyKey: 'haldi', category: 'other', createdBy: 'qa' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: rm._id, lotId: 'BULK-1', qtyReceived: 500, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rm._id, lotId: 'BULK-1', delta: 500, reason: 'receipt', createdBy: 'qa' })

  // Repack job: 100 units × 500 g → runKg = 50 kg
  const job = await ProductionJob.create({
    orgId: ORG, product: 'haldi', productCategory: 'spice', grainVariety: 'haldi',
    productionMode: 'repack', targetUnits: 100, packSizeGrams: 500,
    qty: 100, deliveryDeadline: new Date('2026-07-01'), createdBy: 'qa',
  })

  // qm_incoming_goods_check already done, declaring BULK-1
  await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'qm_incoming_goods_check',
    roleRequired: 'quality_manager', sequence: 1, status: 'done',
    completionData: { declaredLots: [{ lotId: 'BULK-1', rawMaterialId: String(rm._id) }] },
  })

  // packer_fill_pouches is in_progress (no inventory_receive_goods task in the graph)
  const fill = await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_fill_pouches',
    roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'pk-uid',
  })

  // Assert: no inventory_receive_goods task in this job's task list
  const receiveTask = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: 'inventory_receive_goods' })
  expect(receiveTask).toBeNull()

  // Complete fill → should draw 50 kg from BULK-1 via consumeDeclaredForRun
  await completeTask(String(fill._id), { count: 100 }, 'pk-uid', 'Packer')

  // Exactly 1 consumption row, delta = -50, from BULK-1
  const rows = await RawMaterialLedger.find({ orgId: ORG, jobId: job._id, reason: 'consumption' }).lean()
  expect(rows).toHaveLength(1)
  expect(rows[0].delta).toBe(-50)
  expect(rows[0].lotId).toBe('BULK-1')
})
