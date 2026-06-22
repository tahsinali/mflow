import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Organization from './models/Organization'
import { DEMO_ORG } from './demo/seedDemo'
import { anon, as, expectDenied, makeJob, makeOrg } from './test/http'

// L2 route-contract tests for the admin destructive flows (purge / go-live / reset-demo). These are
// the model "irreversible" routes — the suite locks: (1) every one is plant_manager-only, (2) purge
// is org-scoped and only touches isTest data (a real job, or another tenant, is never deleted),
// (3) go-live flips only the caller org, (4) reset-demo can never be triggered by a real org.

const ORG_A = 'org-a'
const ORG_B = 'org-b'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
const opsA = { roles: ['ops_manager'], orgId: ORG_A, uid: 'ops-a' }
const supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a' }

beforeAll(async () => {
  await connectDB()
})

describe('admin destructive flows — plant_manager only', () => {
  it('rejects unauthenticated purge with 401', async () => {
    const res = await anon().post('/api/admin/purge-test-data')
    expect(res.status).toBe(401)
  })

  it('rejects purge by ops_manager (403)', async () => {
    const res = await as(opsA).post('/api/admin/purge-test-data')
    expectDenied(res, [403])
  })

  it('rejects go-live by ops_manager (403)', async () => {
    const res = await as(opsA).post('/api/admin/go-live')
    expectDenied(res, [403])
  })

  it('rejects reset-demo by supervisor (403)', async () => {
    const res = await as(supA).post('/api/admin/reset-demo')
    expectDenied(res, [403])
  })
})

describe('purge-test-data — scoped + non-destructive of real data', () => {
  it('deletes only the caller org test jobs; another tenant and real data survive', async () => {
    const testA = await makeJob(ORG_A) // isTest defaults true
    const realA = await makeJob(ORG_A, { isTest: false })
    const testB = await makeJob(ORG_B) // another tenant's test job

    const res = await as(pmA).post('/api/admin/purge-test-data')
    expect(res.status).toBe(200)

    expect(await ProductionJob.findById(testA._id).lean()).toBeNull() // purged
    expect(await ProductionJob.findById(realA._id).lean()).not.toBeNull() // real data preserved
    expect(await ProductionJob.findById(testB._id).lean()).not.toBeNull() // org B untouched
  })
})

describe('go-live — flips only the caller org', () => {
  it('sets the caller org to live and leaves other tenants in pilot', async () => {
    await makeOrg(ORG_A, { settings: { mode: 'pilot' } })
    await makeOrg(ORG_B, { settings: { mode: 'pilot' } })

    const res = await as(pmA).post('/api/admin/go-live')
    expect(res.status).toBe(200)

    const orgA = await Organization.findOne({ slug: ORG_A }).lean()
    const orgB = await Organization.findOne({ slug: ORG_B }).lean()
    expect(orgA!.settings!.mode).toBe('live')
    expect(orgA!.settings!.wentLiveBy).toBe('pm-a') // derived from token, not body
    expect(orgB!.settings!.mode).toBe('pilot') // other tenant unaffected
  })
})

describe('reset-demo — a real org can never trigger it', () => {
  it('blocks a real-org plant_manager with demo_org_only (403)', async () => {
    expect(ORG_A).not.toBe(DEMO_ORG) // guard premise
    const res = await as(pmA).post('/api/admin/reset-demo')
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('demo_org_only') // the second gate, not the role gate
  })
})
