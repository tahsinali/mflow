// The /tasks/availability endpoint must report a blend mix task's COMPONENT shortage (via
// evaluateBlend), so the blend card can show the same advisory "⚠ Short" warning the fill card does.
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import { as, makeTask } from './test/http'

const ORG = 'org-blend-avail'

async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG })])
}

test('blend mix task availability reports the component shortage', async () => {
  await connectDB()
  await cleanup()
  // 'mix3' = 100% ragi flour; ragi pool is empty (config exists but no sub-lots/stock).
  await ProductConfig.create({ orgId: ORG, productKey: 'ragi', kgPerDrum: 50, updatedBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'mix3', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'ragi', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Mix3', productCategory: 'mix', qty: 100, unit: 'kg',
    grainVariety: 'mix3', productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date('2026-07-01') })
  const task = await makeTask(ORG, { jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'miller', status: 'ready' })

  const res = await as({ roles: ['miller'], orgId: ORG, uid: 'm' }).get(`/api/tasks/availability?taskIds=${task._id}`)
  assert.equal(res.status, 200)
  const a = res.body[String(task._id)]
  assert.ok(a, 'availability entry returned for the blend mix task')
  // 100 kg output × 100% ragi = 100 kg needed; pool 0 → shortage of 100.
  assert.ok(Array.isArray(a.shortages) && a.shortages.some((s: any) => s.name === 'ragi' && s.deficit === 100),
    `expected a ragi shortage of 100, got ${JSON.stringify(a.shortages)}`)
})
