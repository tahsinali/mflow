/**
 * test-sublots-blend-role.ts
 * Task 1: SubLot write-path role gate by job's productType (blend → miller, milled → siever).
 * TDD: RED before implementation, GREEN after.
 *
 * Note: setup.ts afterEach wipes ALL collections, so each test seeds its own data inline.
 */
import { test, expect } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'

const ORG = 'org-sublot-blendrole'
const MILLER = { roles: ['miller'], orgId: ORG }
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

test('miller + blend job → 200 (blend role allowed)', async () => {
  const blendJobId = await seedBlendJob()
  const res = await as(MILLER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, drumCount: 2, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body).toHaveProperty('_id')
  expect(res.body.drumCount).toBe(2)
})

test('miller + milled job → 403 (miller not allowed for milled)', async () => {
  const milledJobId = await seedMilledJob()
  const res = await as(MILLER)
    .post('/api/sublots')
    .send({ jobId: milledJobId, drumCount: 1, quality: 'normal' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})

test('siever + milled job → 200 (siever role allowed for milled)', async () => {
  const milledJobId = await seedMilledJob()
  const res = await as(SIEVER)
    .post('/api/sublots')
    .send({ jobId: milledJobId, drumCount: 3, quality: 'fine' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(200)
  expect(res.body).toHaveProperty('_id')
  expect(res.body.drumCount).toBe(3)
})

test('siever + blend job → 403 (siever not allowed for blend)', async () => {
  const blendJobId = await seedBlendJob()
  const res = await as(SIEVER)
    .post('/api/sublots')
    .send({ jobId: blendJobId, drumCount: 1, quality: 'coarse' })
  expect(res.status, `body: ${JSON.stringify(res.body)}`).toBe(403)
  expect(res.body.error).toBe('forbidden')
})
