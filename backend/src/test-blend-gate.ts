// backend/src/test-blend-gate.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { as, makeTask } from './test/http'

const ORG = 'org-blend-gate'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG })])
}

test('starting a blend step is HARD-blocked (409) when components are empty', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'ragi', kgPerDrum: 50, updatedBy: 'qa' }) // pool 0 (no sub-lots)
  await ProductConfig.create({ orgId: ORG, productKey: 'mix3', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'ragi', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Mix3', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'mix3', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })
  const task = await makeTask(ORG, { jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'miller', status: 'ready' })

  const res = await as({ roles: ['miller'], orgId: ORG, uid: 'miller-x' }).post(`/api/tasks/${task._id}/start`)
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_insufficient_material')
  assert.equal((await Task.findById(task._id))!.get('status'), 'ready') // never started
  await cleanup()
})
