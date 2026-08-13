// Phase 2B: the QC gate + Metal-Detection CCP are folded onto the terminal Pack card
// (packer_box_and_carton). It is now BOTH terminal (books FG on pass) AND gating (a fail quarantines
// the job WITHOUT booking finished goods). These tests pin that dual behaviour.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import PackTally from './models/PackTally'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import SystemFlag from './models/SystemFlag'
import { completeTask } from './services/taskEngine'

const ORG = 'org-pack-folded-qc'

async function stagePackJob(shortId: string, sku: string) {
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour 1kg', productCategory: 'flour', qty: 100,
    productionMode: 'in_house', targetUnits: 100, packSizeGrams: 1000,
    clientSku: sku, batchCode: `IH-${shortId}`, packForm: 'pouch', shortId,
    deliveryDeadline: new Date('2026-09-10'), grainVariety: 'ragi', createdBy: 'test',
  })
  await PackTally.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    count: 100, cartons: 0, addedBy: 'test',
  })
  const task = await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'packer_box_and_carton',
    roleRequired: 'packer', sequence: 23, status: 'in_progress',
    assignedTo: 'packer-uid', startedAt: new Date(),
  })
  return { job, task }
}

test('folded QC FAIL quarantines the job (qc_hold) and books NO finished goods', async () => {
  await connectDB()
  const { job, task } = await stagePackJob('SH-PQ1', 'PQ-RAGI-1KG')

  // A metal-detection fail on the Pack card sends result:'fail'.
  await completeTask(String(task._id), {
    result: 'fail', metalDetection: 'fail', filledUnits: 100,
    checks: { 'Correct label & batch code': true }, note: 'metal fragment found', method: 'pack',
  }, 'packer-uid', 'Packer')

  const after = await ProductionJob.findById(job._id)
  assert.equal(after!.get('status'), 'qc_hold', 'a folded-QC fail quarantines the job')
  assert.notEqual(after!.get('status'), 'completed', 'a fail must NOT complete the job')

  // No finished goods booked on a fail.
  const lotCount = await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })
  assert.equal(lotCount, 0, 'a folded-QC fail must NOT mint a FinishedGoodsLot')
  assert.ok(after!.get('packedUnits') == null || after!.get('packedUnits') === 0, 'no FG units booked on a fail')

  // A standing critical qc_hold alarm is raised, reading as a quality hold.
  const flag = await SystemFlag.findOne({ orgId: ORG, type: 'qc_hold', 'payload.jobId': String(job._id) })
  assert.ok(flag, 'qc_hold alarm emitted on a folded-QC fail')
  assert.equal(flag!.get('severity'), 'critical')
})

test('folded QC PASS books finished goods and completes the job (terminal behaviour intact)', async () => {
  await connectDB()
  const { job, task } = await stagePackJob('SH-PQ2', 'PQ-RAGI-1KG-2')

  await completeTask(String(task._id), {
    result: 'pass', metalDetection: 'pass', filledUnits: 100,
    checks: { 'Correct label & batch code': true, 'Fill weight in spec': true, 'No foreign matter': true, 'Seal integrity': true },
    method: 'pack',
  }, 'packer-uid', 'Packer')

  const after = await ProductionJob.findById(job._id)
  assert.equal(after!.get('status'), 'completed', 'a pass completes the job (terminal)')
  assert.equal(after!.get('packedUnits'), 100, 'FG units rolled up on a pass')

  const lotCount = await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })
  assert.equal(lotCount, 1, 'a pass mints exactly one FinishedGoodsLot')
})

test('a legacy pack completion (no result field) still books FG — in-flight jobs unaffected', async () => {
  await connectDB()
  const { job, task } = await stagePackJob('SH-PQ3', 'PQ-RAGI-1KG-3')

  // The legacy BoxCartonForm sends no `result` — completion must behave exactly as before (books FG).
  await completeTask(String(task._id), { method: 'box_carton', packedUnits: 100 }, 'packer-uid', 'Packer')

  const after = await ProductionJob.findById(job._id)
  assert.equal(after!.get('status'), 'completed', 'legacy completion still completes the job')
  const lotCount = await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })
  assert.equal(lotCount, 1, 'legacy completion still mints a FinishedGoodsLot')
})
