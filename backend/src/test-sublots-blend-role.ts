/**
 * test-sublots-blend-role.ts
 * SubLot write-path role gate.
 *
 * The role allowed to log a job's sub-lots is the role of the task that PRODUCES them:
 * siever_sieve_run → siever (milled), blender_blend_mix → packer (blend). The route reads this from
 * the job's own task, NOT from ProductConfig.productType, because a product's type can change after a
 * job's tasks are created. Real incident: "2xProteinAtta" flipped milled→blend, so parent job 2X-1
 * kept its siever_sieve_run task while the config now reads blend — deriving the role from productType
 * then 403s the siever who owns the sieve run, and "Add sub-lot" silently saves nothing.
 * When a job has no producing task yet (freshly seeded), the route falls back to productType.
 *
 * Note: setup.ts afterEach wipes ALL collections, so each test seeds its own data inline.
 */
import { test, expect } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'

const ORG = 'org-sublot-blendrole'
const PACKER = { roles: ['packer'], orgId: ORG }
const SIEVER = { roles: ['siever'], orgId: ORG }

// Attach a producing task to a job so the role gate reads the task's role (the real-world path).
async function addProducingTask(jobId: string, taskType: string, roleRequired: 'siever' | 'packer') {
  await Task.create({ orgId: ORG, jobId, taskType, roleRequired, sequence: 13, status: 'in_progress' })
}

async function seedBlendJob() {
  await connectDB()
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake-mix', productType: 'blend', kgPerDrum: 50, updatedBy: 'seed',
  })
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Pancake Mix', productCategory: 'mix', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-07-10'), grainVariety: 'pancake-mix', createdBy: 'seed',
  })
  return job._id.toString()
}

async function seedMilledJob() {
  await connectDB()
  await ProductConfig.create({
    orgId: ORG, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, updatedBy: 'seed',
  })
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-07-10'), grainVariety: 'ragi', createdBy: 'seed',
  })
  return job._id.toString()
}

test('packer + blend job → 200 (blend role allowed)', async () => {
  const blendJobId = await seedBlendJob()
  const res = await as(PACKER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, kg: 2, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body).toHaveProperty('_id')
  expect(res.body.kg).toBe(2)
})

test('packer + milled job → 403 (packer not allowed for milled)', async () => {
  const milledJobId = await seedMilledJob()
  const res = await as(PACKER)
    .post('/api/sublots')
    .send({ jobId: milledJobId, kg: 1, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})

test('siever + milled job → 200 (siever role allowed for milled)', async () => {
  const milledJobId = await seedMilledJob()
  const res = await as(SIEVER)
    .post('/api/sublots')
    .send({ jobId: milledJobId, kg: 3, quality: 'fine' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body).toHaveProperty('_id')
  expect(res.body.kg).toBe(3)
})

test('siever + blend job → 403 (siever not allowed for blend)', async () => {
  const blendJobId = await seedBlendJob()
  const res = await as(SIEVER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, kg: 1, quality: 'coarse' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})

// --- productType-drift cases: the job's producing task wins over the current productType ---

test('siever + blend-typed job that HAS a sieve_run task → 200 (the 2X-1 case)', async () => {
  const blendJobId = await seedBlendJob()                 // productType is 'blend'
  await addProducingTask(blendJobId, 'siever_sieve_run', 'siever')  // ...but the job carries a sieve run
  const res = await as(SIEVER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, kg: 20, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body.kg).toBe(20)
})

test('packer + blend-typed job that HAS a blend_mix task → 200', async () => {
  const blendJobId = await seedBlendJob()
  await addProducingTask(blendJobId, 'blender_blend_mix', 'packer')
  const res = await as(PACKER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, kg: 5, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
})

test('packer + blend-typed job whose task is a sieve_run → 403 (task requires siever)', async () => {
  const blendJobId = await seedBlendJob()
  await addProducingTask(blendJobId, 'siever_sieve_run', 'siever')
  const res = await as(PACKER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, kg: 1, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})

test('packer + blend job → 200 (PATCH pending SubLot)', async () => {
  await connectDB()
  const blendJobId = await seedBlendJob()
  const SubLot = (await import('./models/SubLot')).default
  const subLot = await SubLot.create({
    orgId: ORG, jobId: blendJobId, index: 1,
    kg: 1, quality: 'normal', notes: '',
    status: 'pending', createdBy: 'seed',
  })
  const res = await as(PACKER)
    .patch(`/api/sublots/${subLot._id}`)
    .send({ kg: 5, quality: 'coarse', notes: 'updated' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body.kg).toBe(5)
  expect(res.body.quality).toBe('coarse')
})

test('siever + blend job → 403 (PATCH SubLot)', async () => {
  await connectDB()
  const blendJobId = await seedBlendJob()
  const SubLot = (await import('./models/SubLot')).default
  const subLot = await SubLot.create({
    orgId: ORG, jobId: blendJobId, index: 1,
    kg: 1, quality: 'normal', notes: '',
    status: 'pending', createdBy: 'seed',
  })
  const res = await as(SIEVER)
    .patch(`/api/sublots/${subLot._id}`)
    .send({ kg: 2, quality: 'fine' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})

test('packer + blend job → 200 (DELETE pending SubLot)', async () => {
  await connectDB()
  const blendJobId = await seedBlendJob()
  const SubLot = (await import('./models/SubLot')).default
  const subLot = await SubLot.create({
    orgId: ORG, jobId: blendJobId, index: 1,
    kg: 1, quality: 'normal', notes: '',
    status: 'pending', createdBy: 'seed',
  })
  const res = await as(PACKER)
    .delete(`/api/sublots/${subLot._id}`)
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body.ok).toBe(true)
})

test('siever + blend job → 403 (DELETE SubLot)', async () => {
  await connectDB()
  const blendJobId = await seedBlendJob()
  const SubLot = (await import('./models/SubLot')).default
  const subLot = await SubLot.create({
    orgId: ORG, jobId: blendJobId, index: 1,
    kg: 1, quality: 'normal', notes: '',
    status: 'pending', createdBy: 'seed',
  })
  const res = await as(SIEVER)
    .delete(`/api/sublots/${subLot._id}`)
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})
