import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { provisionBlendComponents } from './services/provisionMilling'
import { assignShortId } from './services/shortId'

async function mkGrainBlendCfg(orgId: string) {
  // Assembled 'chilla' = 60% jowar + 40% wheat, both GRAIN components (milled to order).
  await ProductConfig.create({ orgId, productKey: 'chilla', productType: 'blend', updatedBy: 'qa',
    blendRecipe: [{ kind: 'grain', ref: 'jowar', fraction: 0.6 }, { kind: 'grain', ref: 'wheat', fraction: 0.4 }] } as any)
  await ProductConfig.create({ orgId, productKey: 'jowar', productType: 'milled', updatedBy: 'qa' } as any)
  await ProductConfig.create({ orgId, productKey: 'wheat', productType: 'milled', updatedBy: 'qa' } as any)
}
async function mkChilla(orgId: string, label: string) {
  const shortId = await assignShortId(orgId, 'chilla')
  const blend = await ProductionJob.create({ orgId, product: `Chilla ${label}`, productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'pending', shortId, grainVariety: 'chilla', targetUnits: 100, packSizeGrams: 1000,
    deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: 'qa' } as any)
  await createTasksForJob(String(blend._id), orgId, 'flour')  // provisioning fires inside
  return String(blend._id)
}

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

test('a GRAIN-component blend provisions PER-COMPOSITE milling jobs (not globally deduped)', async () => {
  await connectDB()
  const orgId = 'co-prov-grain'
  await mkGrainBlendCfg(orgId)
  // Two separate chilla jobs, no flour in stock → each is short on jowar + wheat.
  const a = await mkChilla(orgId, 'A')
  await mkChilla(orgId, 'B')
  // Per-composite: EACH chilla gets its own jowar + wheat milling job (they consolidate by variety on
  // the run card at completion, but are distinct jobs) — NOT globally deduped down to one.
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'jowar' }), 2)
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'wheat' }), 2)
  // Each milling job records which composite it was provisioned for + the grain qty (100 × fraction).
  const jowarA = await ProductionJob.findOne({ orgId, millingOnly: true, grainVariety: 'jowar', provisionedFor: a }).lean() as any
  assert.ok(jowarA, 'jowar milling job provisioned for chilla A')
  assert.equal(jowarA.qty, 60)
})

test('grain provisioning is idempotent for the SAME composite (re-provision no-ops)', async () => {
  await connectDB()
  const orgId = 'co-prov-grain2'
  await mkGrainBlendCfg(orgId)
  const a = await mkChilla(orgId, 'solo')
  await provisionBlendComponents(orgId, a, 'qa')   // re-run: must not duplicate
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'jowar' }), 1)
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'wheat' }), 1)
})
