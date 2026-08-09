// backend/src/test-blend-workflow.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import Organization from './models/Organization'
import { createTasksForJob } from './services/taskEngine'

const ORG = 'org-blend-wf'
async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG }).select('_id')
  await Task.deleteMany({ jobId: { $in: jobs.map(j => j._id) } })
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }), Organization.deleteMany({ slug: ORG })])
}

test('a blend-variety job gets the blend workflow (blender_blend_mix root, no milling/sieving)', async () => {
  await connectDB()
  await cleanup()
  await Organization.create({ slug: ORG, name: 'Blend Test', settings: {} })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })

  await createTasksForJob(String(job._id), ORG, 'mix')
  const tasks = await Task.find({ orgId: ORG, jobId: job._id }).select('taskType status').lean()
  const types = tasks.map(t => t.taskType)

  assert.ok(types.includes('blender_blend_mix'), 'has the blend step')
  assert.ok(!types.includes('miller_milling'), 'no milling')
  assert.ok(!types.includes('siever_sieve_run'), 'no sieving')
  assert.ok(types.includes('packer_code_all_pouches'), 'still has the packing line')
  assert.ok(types.includes('packer_box_and_carton'), 'still has the merged Pack card')
  const blend = tasks.find(t => t.taskType === 'blender_blend_mix')!
  assert.equal(blend.status, 'ready', 'blend step is a root task (unlocked)')

  await cleanup()
})

test('a plain milled-variety job is now packing-only (milling is plan-driven, not blend)', async () => {
  await connectDB()
  await cleanup()
  await Organization.create({ slug: ORG, name: 'Blend Test', settings: {} })
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Wheat', productCategory: 'flour', qty: 100, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })
  await createTasksForJob(String(job._id), ORG, 'flour')
  const types = (await Task.find({ orgId: ORG, jobId: job._id }).select('taskType').lean()).map(t => t.taskType)
  // In-house milling is now plan-driven (Mill Plan + job-less production runs) — a plain flour job (not
  // a blend) no longer gets its own miller_milling task; it starts straight at batch-code release and
  // runs only the packing line.
  assert.ok(!types.includes('miller_milling'), 'no milling — production is plan-driven now')
  assert.ok(!types.includes('blender_blend_mix'))
  assert.ok(types.includes('qm_release_batch_code'), 'root task is the batch-code release')
  assert.ok(types.includes('packer_box_and_carton'), 'still has the packing line')
  await cleanup()
})
