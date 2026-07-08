import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import CartonConfig from './models/CartonConfig'
import PackTally from './models/PackTally'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { completeTask } from './services/taskEngine'

// W4: the merged Pack card enters sealed pouches as the tally `count` and total cartons via
// completionData.cartonCount (an independent figure that reconciles via packs-per-carton).

test('W4: box_and_carton uses completionData.cartonCount for the job carton count', async () => {
  await connectDB()
  const orgId = 'co-carton-count'
  const job = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 100, unit: 'kg', status: 'in_progress',
    shortId: 'CC1', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  // Sealed count logged as count-only rows (no cartons on the rows — the merged card sends the total).
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', count: 100, addedBy: 'u1' } as any)

  await completeTask(String(pack._id), { cartonCount: 10, method: 'pack' }, 'u1', 'U1')

  const updated = await ProductionJob.findById(job._id).lean()
  assert.equal(updated!.packedUnits, 100, 'packed units = sealed count')
  assert.equal(updated!.cartonCount, 10, 'carton count from completionData, not the (empty) row sum')
  assert.equal(updated!.status, 'completed')
})

test('W4d: a sealed-vs-cartons mismatch raises a carton_reconcile_mismatch alarm', async () => {
  await connectDB()
  const orgId = 'co-carton-mismatch'
  await CartonConfig.create({ orgId, packSizeGrams: 1000, packsPerCarton: 10, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 100, unit: 'kg', status: 'in_progress',
    shortId: 'CC2', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', count: 100, addedBy: 'u1' } as any)

  // 100 sealed at 10/carton should be ~10 cartons; the packer entered 4 → mismatch.
  await completeTask(String(pack._id), { cartonCount: 4, method: 'pack' }, 'u1', 'U1')

  const flag = await SystemFlag.findOne({ orgId, type: 'carton_reconcile_mismatch', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'reconcile mismatch alarm raised')
})

test('W4d: a reconciling sealed/carton count raises no alarm', async () => {
  await connectDB()
  const orgId = 'co-carton-ok'
  await CartonConfig.create({ orgId, packSizeGrams: 1000, packsPerCarton: 10, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 100, unit: 'kg', status: 'in_progress',
    shortId: 'CC3', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', count: 100, addedBy: 'u1' } as any)

  await completeTask(String(pack._id), { cartonCount: 10, method: 'pack' }, 'u1', 'U1')

  const flag = await SystemFlag.findOne({ orgId, type: 'carton_reconcile_mismatch', 'payload.jobId': String(job._id) }).lean()
  assert.equal(flag, null, 'no alarm when sealed and cartons reconcile')
})
