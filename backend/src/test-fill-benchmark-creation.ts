import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

async function fillTaskFor(orgId: string, variety: string, machineFilled: boolean) {
  await ProductConfig.create({ orgId, productKey: variety, machineFilled, kgPerDrum: 70, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({
    orgId, product: 'P', productCategory: 'flour', qty: 1000, unit: 'kg', status: 'pending',
    shortId: `FB-${machineFilled ? 'M' : 'H'}`, productionMode: 'in_house', grainVariety: variety,
    targetUnits: 1000, packSizeGrams: 1000, packForm: 'pouch', isTest: false, createdBy: 'qa',
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  return Task.findOne({ jobId: job._id, taskType: 'packer_fill_pouches' }).lean()
}

test('machine-filled product → fill task uses the machine benchmark (55 for 1000u)', async () => {
  await connectDB()
  const t = await fillTaskFor('fb-machine', 'machvar', true)
  assert.equal(t!.fillMethod, 'machine')
  assert.equal(t!.expectedMinutes, 55) // 15 + 0.04*1000
})

test('manual-filled product → fill task uses the manual benchmark (120 for 1000u)', async () => {
  await connectDB()
  const t = await fillTaskFor('fb-manual', 'manvar', false)
  assert.equal(t!.fillMethod, 'manual')
  assert.equal(t!.expectedMinutes, 120) // 20 + 0.10*1000
})
