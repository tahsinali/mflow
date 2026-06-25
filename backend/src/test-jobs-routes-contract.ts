import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { anon, as, expectDenied, makeJob } from './test/http'

// L2 route-contract tests for the job routes. Headline: the documented mass-assignment footgun —
// orgId/createdBy are server-derived (CLAUDE.md security rules). A POST must NOT let the body spoof
// these or other server-assigned fields.

const ORG_A = 'org-a'
const ORG_B = 'org-b'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
const opsA = { roles: ['ops_manager'], orgId: ORG_A, uid: 'ops-a' }
const qmA = { roles: ['quality_manager'], orgId: ORG_A, uid: 'qm-a' }
const supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a' }

const validBody = {
  product: 'Ragi Flour', productCategory: 'flour', qty: 100, deliveryDeadline: '2026-07-01',
}

beforeAll(async () => {
  await connectDB()
})

describe('job routes — auth & role gating', () => {
  it('rejects unauthenticated create with 401', async () => {
    const res = await anon().post('/api/jobs').send(validBody)
    expect(res.status).toBe(401)
  })

  it('rejects create by a non-manager role (403)', async () => {
    const res = await as(supA).post('/api/jobs').send(validBody)
    expectDenied(res, [403])
  })

  it('creates a job (and its task graph) for a manager', async () => {
    const res = await as(pmA).post('/api/jobs').send(validBody)
    expect(res.status).toBe(200)
    expect(res.body.orgId).toBe(ORG_A)
    const tasks = await Task.countDocuments({ jobId: res.body._id })
    expect(tasks).toBeGreaterThan(0) // workflow fanned out
  })
})

describe('job routes — body field allowlist (the mass-assignment footgun)', () => {
  it('derives orgId/createdBy from the server, ignoring spoofed body fields', async () => {
    const res = await as(pmA).post('/api/jobs').send({
      ...validBody,
      orgId: ORG_B,          // must be ignored — comes from token claim
      createdBy: 'attacker',  // must be ignored — comes from res.locals.uid
      status: 'done',         // must be ignored — not an accepted create field
      shortId: 'HACK-1',      // must be ignored — server-assigned
    })
    expect(res.status).toBe(200)
    const job = await ProductionJob.findById(res.body._id).lean()
    expect(job!.orgId).toBe(ORG_A)
    expect(job!.createdBy).toBe('pm-a')
    expect(job!.status).not.toBe('done') // not mass-assigned
    expect(job!.shortId).not.toBe('HACK-1')
  })
})

describe('job routes — multi-tenant isolation', () => {
  it('org A cannot read an org B job (404)', async () => {
    const jobB = await makeJob(ORG_B)
    const res = await as(pmA).get(`/api/jobs/${jobB._id}`)
    expect(res.status).toBe(404)
  })

  it('job list returns only the caller org', async () => {
    await makeJob(ORG_A)
    await makeJob(ORG_B)
    const res = await as(pmA).get('/api/jobs')
    expect(res.status).toBe(200)
    expect(res.body).toHaveLength(1)
    expect(res.body[0].orgId).toBe(ORG_A)
  })

  it('org A cannot close an org B held job (404, unchanged)', async () => {
    const jobB = await makeJob(ORG_B, { status: 'qc_hold' })
    const res = await as(pmA).post(`/api/jobs/${jobB._id}/close`).send({ reason: 'nope' })
    expect(res.status).toBe(404)
    const reloaded = await ProductionJob.findById(jobB._id).lean()
    expect(reloaded!.status).toBe('qc_hold') // org B job untouched
  })
})

describe('job routes — close is plant_manager-only', () => {
  it('rejects close by ops_manager (403, unchanged)', async () => {
    const jobA = await makeJob(ORG_A, { status: 'qc_hold' })
    const res = await as(opsA).post(`/api/jobs/${jobA._id}/close`).send({ reason: 'x' })
    expectDenied(res, [403])
    const reloaded = await ProductionJob.findById(jobA._id).lean()
    expect(reloaded!.status).toBe('qc_hold')
  })
})

describe('job routes — release for re-inspection', () => {
  it('rejects release by a non-manager role (403)', async () => {
    const jobA = await makeJob(ORG_A, { status: 'qc_hold' })
    const res = await as(supA).post(`/api/jobs/${jobA._id}/release`).send({})
    expectDenied(res, [403])
  })

  it('quality_manager can release; a non-held job is rejected (409)', async () => {
    const open = await makeJob(ORG_A, { status: 'in_progress' })
    const res = await as(qmA).post(`/api/jobs/${open._id}/release`).send({})
    expect(res.status).toBe(409)
  })

  it('org A cannot release an org B held job (404)', async () => {
    const jobB = await makeJob(ORG_B, { status: 'qc_hold' })
    const res = await as(pmA).post(`/api/jobs/${jobB._id}/release`).send({})
    expect(res.status).toBe(404)
    const reloaded = await ProductionJob.findById(jobB._id).lean()
    expect(reloaded!.status).toBe('qc_hold') // org B job untouched
  })
})
