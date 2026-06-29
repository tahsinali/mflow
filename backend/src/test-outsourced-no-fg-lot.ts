// Task 4: Completing Box & Carton on an outsourced job must NOT mint a FinishedGoodsLot.
// White-label stock is ingested via the receipt flow; minting a production lot here would double-count.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import PackTally from './models/PackTally'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import { completeTask } from './services/taskEngine'

const ORG = 'org-t4-outsourced'

test('completing Box & Carton on an outsourced job creates NO FinishedGoodsLot', async () => {
  await connectDB()

  // Create an outsourced job (white-label goods arrive pre-packed; no in-house production lot).
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Cashew 250g', productCategory: 'spice', qty: 60,
    productionMode: 'outsourced', targetUnits: 60, packSizeGrams: 250,
    clientSku: 'T4-CASHEW-250', batchCode: 'WL-T4-001', packForm: 'pouch',
    deliveryDeadline: new Date('2026-07-10'), grainVariety: 'cashew', createdBy: 'test',
  })

  // Simulate the packer adding carton tally entries (60 units, 6 cartons).
  await PackTally.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    count: 60, cartons: 6, unitsPerCarton: 10, addedBy: 'test',
  })

  // Stage Box & Carton as in_progress.
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    roleRequired: 'packer', sequence: 3, status: 'in_progress',
    assignedTo: 'packer-uid', startedAt: new Date(),
  })

  // Complete the terminal step.
  await completeTask(String(task._id), {}, 'packer-uid', 'Packer')

  // ASSERTION: no production lot should exist for this job.
  const lotCount = await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })
  assert.equal(lotCount, 0, 'outsourced Box & Carton must NOT mint a FinishedGoodsLot')
})

test('completing Box & Carton on an in_house job DOES mint a FinishedGoodsLot (control)', async () => {
  await connectDB()

  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour 1kg', productCategory: 'flour', qty: 100,
    productionMode: 'in_house', targetUnits: 100, packSizeGrams: 1000,
    clientSku: 'T4-RAGI-1KG', batchCode: 'IH-T4-001', packForm: 'pouch',
    deliveryDeadline: new Date('2026-07-10'), grainVariety: 'ragi', createdBy: 'test',
  })

  await PackTally.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    count: 100, cartons: 10, unitsPerCarton: 10, addedBy: 'test',
  })

  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    roleRequired: 'packer', sequence: 28, status: 'in_progress',
    assignedTo: 'packer-uid', startedAt: new Date(),
  })

  await completeTask(String(task._id), {}, 'packer-uid', 'Packer')

  const lotCount = await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })
  assert.equal(lotCount, 1, 'in_house Box & Carton must mint exactly one FinishedGoodsLot')
})
