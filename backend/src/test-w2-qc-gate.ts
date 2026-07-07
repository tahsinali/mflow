import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import Task from './models/Task'
import { drawIntermediateFefo } from './services/intermediateConsumption'
import { computeStock } from './services/stock'
import { completeTask } from './services/taskEngine'

// W2: intermediate flour is only drawable by fill once its run cleared the moisture gate. A
// not-yet-QC'd sub-lot (qcPassed:false) is excluded from the draw + qcPassedOnHand; passing the
// moisture gate flips it, and it becomes drawable.
test('W2: fill can only draw QC-passed intermediate flour; moisture pass flips it', async () => {
  await connectDB()
  const orgId = 'co-w2-qc'
  await Promise.all([ProductionJob.deleteMany({ orgId }), SubLot.deleteMany({ orgId }), Task.deleteMany({ orgId }), ProductConfig.deleteMany({ orgId })])
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)

  const pj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 50, unit: 'kg', status: 'in_progress',
    shortId: 'PJ', grainVariety: 'sharbati', targetUnits: 50, packSizeGrams: 1000, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  // A fresh sub-lot: NOT yet QC-passed (schema default false).
  const lot = await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', createdBy: 'qa' })
  assert.equal(lot.get('qcPassed'), false, 'new lot starts not-QC-passed')

  // Before QC: excluded from qcPassedOnHand (but counted in total onHand), and the draw finds no lots.
  let stock = await computeStock(orgId)
  assert.equal(stock['sharbati'].onHand, 50, 'total on-hand counts the lot')
  assert.equal(stock['sharbati'].qcPassedOnHand, 0, 'QC-passed on-hand excludes the un-QC lot')
  const before = await drawIntermediateFefo(orgId, 'sharbati', 20, new mongoose.Types.ObjectId().toString(), 'fill_consumption', 'u1')
  assert.equal(before.noLots, true, 'no QC-passed lots to draw before the gate')

  // Pass the moisture gate for this run → its sub-lots flip to QC-passed.
  const gate = await Task.create({ orgId, jobId: pj._id, taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', sequence: 16, status: 'in_progress', assignedTo: 'qm' })
  await completeTask(String(gate._id), { result: 'pass' }, 'qm', 'QM')
  assert.equal((await SubLot.findById(lot._id))!.get('qcPassed'), true, 'moisture pass flags the run sub-lots')

  // After QC: qcPassedOnHand reflects it, and the draw succeeds.
  stock = await computeStock(orgId)
  assert.equal(stock['sharbati'].qcPassedOnHand, 50, 'QC-passed on-hand now counts the lot')
  const after = await drawIntermediateFefo(orgId, 'sharbati', 20, new mongoose.Types.ObjectId().toString(), 'fill_consumption', 'u1')
  assert.equal(after.noLots, false, 'draws now that the lot is QC-passed')
  assert.equal(after.drawn, 20, 'drew the requested kg')
})
