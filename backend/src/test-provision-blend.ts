import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { assignShortId } from './services/shortId'

async function mkBlendCfg(orgId: string) {
  // Blend 'pancake' = 60% jowar flour + 40% wheat flour (both intermediate).
  await ProductConfig.create({ orgId, productKey: 'pancake', kgPerDrum: 50, productType: 'blend', updatedBy: 'qa',
    blendRecipe: [{ kind: 'intermediate', ref: 'jowar', fraction: 0.6 }, { kind: 'intermediate', ref: 'wheat', fraction: 0.4 }] } as any)
  // Component varieties need a config too (for kgPerDrum when their milling job runs).
  await ProductConfig.create({ orgId, productKey: 'jowar', kgPerDrum: 50, productType: 'milled', updatedBy: 'qa' } as any)
  await ProductConfig.create({ orgId, productKey: 'wheat', kgPerDrum: 50, productType: 'milled', updatedBy: 'qa' } as any)
}

test('creating a blend job provisions milling-only jobs for short components', async () => {
  await connectDB()
  const orgId = 'co-prov'
  await mkBlendCfg(orgId)
  // Blend job needs 100 kg output → 60 kg jowar + 40 kg wheat. No flour in stock → both short.
  const shortId = await assignShortId(orgId, 'pancake')
  const blend = await ProductionJob.create({ orgId, product: 'Pancake Mix', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'pending', shortId, grainVariety: 'pancake', targetUnits: 100, packSizeGrams: 1000,
    deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: 'qa' } as any)
  await createTasksForJob(String(blend._id), orgId, 'flour')  // provisioning fires inside this

  const milling = await ProductionJob.find({ orgId, millingOnly: true }).lean()
  const byVariety = new Map(milling.map(m => [m.grainVariety, m]))
  assert.ok(byVariety.has('jowar'), 'jowar milling job created')
  assert.ok(byVariety.has('wheat'), 'wheat milling job created')
  assert.equal(byVariety.get('jowar')!.qty, 60)   // 100 × 0.6
  assert.equal(byVariety.get('wheat')!.qty, 40)   // 100 × 0.4
  // Milling-only jobs inherit the blend's deadline and have milling tasks.
  const jowarTasks = (await Task.find({ orgId, jobId: byVariety.get('jowar')!._id }).lean()).map(t => t.taskType)
  assert.ok(jowarTasks.includes('miller_milling'))
  assert.ok(!jowarTasks.includes('packer_fill_pouches'))
})

test('provisioning is deduped: a second identical blend job does not double-create milling jobs', async () => {
  await connectDB()
  const orgId = 'co-prov2'
  await mkBlendCfg(orgId)
  for (const n of ['A', 'B']) {
    const shortId = await assignShortId(orgId, 'pancake')
    const blend = await ProductionJob.create({ orgId, product: 'Pancake Mix', productCategory: 'flour', qty: 100, unit: 'kg',
      status: 'pending', shortId, grainVariety: 'pancake', targetUnits: 100, packSizeGrams: 1000,
      deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: 'qa' } as any)
    await createTasksForJob(String(blend._id), orgId, 'flour')
  }
  // Still only one open milling job per component (dedupe guard).
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'jowar' }), 1)
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'wheat' }), 1)
})
