import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// W4: fill/seal/carton merged into the terminal Pack card (packer_box_and_carton). Its duration
// benchmark combines the three old steps (setup 25 + 0.18/unit). The machine/manual fill-method
// split is retired for new jobs, so the Pack card gets one benchmark regardless of machineFilled.
async function packTaskFor(orgId: string, variety: string, machineFilled: boolean) {
  await ProductConfig.create({ orgId, productKey: variety, machineFilled, kgPerDrum: 70, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({
    orgId, product: 'P', productCategory: 'flour', qty: 1000, unit: 'kg', status: 'pending',
    shortId: `FB-${machineFilled ? 'M' : 'H'}`, productionMode: 'in_house', grainVariety: variety,
    targetUnits: 1000, packSizeGrams: 1000, packForm: 'pouch', isTest: false, createdBy: 'qa',
    deliveryDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  return Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' }).lean()
}

test('merged Pack card uses the combined benchmark (205 for 1000u), no fill task', async () => {
  await connectDB()
  const t = await packTaskFor('fb-merged', 'mergevar', false)
  assert.equal(t!.expectedMinutes, 205) // 25 + 0.18*1000
  assert.equal(t!.fillMethod, undefined) // no machine/manual split on the merged card
})

test('machine-filled product still gets the same merged Pack benchmark (split retired)', async () => {
  await connectDB()
  const t = await packTaskFor('fb-merged-m', 'machvar', true)
  assert.equal(t!.expectedMinutes, 205) // 25 + 0.18*1000 — unaffected by machineFilled
})
