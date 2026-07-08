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

// #4/#15: completing the Pack card SHORT of target is the precondition for the makeup re-spawn.
// It must record the gap on the job (shortfallUnits) and raise the production_shortfall alarm that
// carries the numbers produce-remainder later reads — otherwise the "Produce remainder" button never
// surfaces and the feature is silently unreachable. (produce-remainder's own test hard-codes the
// shortfall; this locks the completion → shortfall link that feeds it.)
test('#15: a short Pack completion records shortfallUnits + raises a production_shortfall alarm', async () => {
  await connectDB()
  const orgId = 'co-short-pack'
  const job = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 100, unit: 'kg', status: 'in_progress',
    shortId: 'SH1', targetUnits: 100, packSizeGrams: 1000, poNumber: 'PO-SH-1', isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  // 80 sealed against a target of 100 → 20 short.
  await PackTally.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', count: 80, addedBy: 'u1' } as any)

  await completeTask(String(pack._id), { cartonCount: 8, method: 'pack' }, 'u1', 'U1')

  const updated = await ProductionJob.findById(job._id).lean()
  assert.equal(updated!.packedUnits, 80, 'packed units = sealed count')
  assert.equal(updated!.shortfallUnits, 20, 'shortfall = target − packed')
  assert.equal(updated!.status, 'completed', 'job still completes when short')

  const flag = await SystemFlag.findOne({ orgId, type: 'production_shortfall', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'production_shortfall alarm raised')
  assert.equal(flag!.severity, 'warning', 'some units produced → warning, not critical')
  assert.equal((flag!.payload as any).shortfallUnits, 20, 'alarm carries the shortfall count')
  assert.equal((flag!.payload as any).poNumber, 'PO-SH-1', 'alarm carries the PO for the tracker')
})

test('#15: cartoning with NO units recorded raises a CRITICAL shortfall alarm', async () => {
  await connectDB()
  const orgId = 'co-zero-pack'
  const job = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 100, unit: 'kg', status: 'in_progress',
    shortId: 'SH2', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const pack = await Task.create({ orgId, jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  // No PackTally rows → zero packed.
  await completeTask(String(pack._id), { cartonCount: 0, method: 'pack' }, 'u1', 'U1')

  const updated = await ProductionJob.findById(job._id).lean()
  assert.equal(updated!.packedUnits, 0, 'nothing packed')
  assert.equal(updated!.shortfallUnits, 100, 'entire target short')

  const flag = await SystemFlag.findOne({ orgId, type: 'production_shortfall', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'production_shortfall alarm raised')
  assert.equal(flag!.severity, 'critical', 'zero units produced → critical')
})
