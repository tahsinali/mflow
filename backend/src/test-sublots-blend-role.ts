/**
 * test-sublots-blend-role.ts
 * SubLot write-path role gate by job's productType (blend → packer, milled → siever).
 *
 * The blend-mix step (blender_blend_mix) is roleRequired:'packer' in the packing stage — the packer
 * running that step is who adds the blend's sub-lots, so the write-path must accept 'packer'. (It was
 * originally 'miller' when blend lived in the milling stage; the role migrated to packer but this gate
 * was left behind, silently 403-ing packers on blend jobs like "2X Protein Atta".)
 *
 * Note: setup.ts afterEach wipes ALL collections, so each test seeds its own data inline.
 */
import { test, expect } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'

const ORG = 'org-sublot-blendrole'
const PACKER = { roles: ['packer'], orgId: ORG }
const SIEVER = { roles: ['siever'], orgId: ORG }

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
