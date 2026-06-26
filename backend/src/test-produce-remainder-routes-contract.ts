import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { as, anon, expectDenied, makeJob } from './test/http'

// L2 route-contract tests for #15 produce-remainder — the backorder spawn for a short-produced job.
// Locks the security boundary (manager-only, tenant isolation) and the integrity invariants (only a
// completed job with a real shortfall, no double-spawn, child carries the remainder + parent link).

const ORG_A = 'org-a-rem'
const ORG_B = 'org-b-rem'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
const millerA = { roles: ['miller'], orgId: ORG_A, uid: 'miller-a' }

const shortJob = (orgId: string) =>
  makeJob(orgId, { status: 'completed', targetUnits: 300, packedUnits: 280, shortfallUnits: 20,
    packSizeGrams: 1000, grainVariety: 'ragi', poNumber: 'PO-REM-1', clientSku: 'SKU-REM' })

beforeAll(async () => { await connectDB() })

describe('produce-remainder — auth & isolation', () => {
  it('rejects unauthenticated (401)', async () => {
    const j = await shortJob(ORG_A)
    const res = await anon().post(`/api/jobs/${j._id}/produce-remainder`)
    expect(res.status).toBe(401)
  })
  it('rejects a non-manager role (miller → 403)', async () => {
    const j = await shortJob(ORG_A)
    const res = await as(millerA).post(`/api/jobs/${j._id}/produce-remainder`)
    expectDenied(res, [403])
  })
  it('org A cannot spawn from an org B job (404)', async () => {
    const jB = await shortJob(ORG_B)
    const res = await as(pmA).post(`/api/jobs/${jB._id}/produce-remainder`)
    expect(res.status).toBe(404)
  })
})

describe('produce-remainder — integrity invariants', () => {
  it('refuses a job that is not completed (409)', async () => {
    const j = await makeJob(ORG_A, { status: 'in_progress', targetUnits: 300, packedUnits: 0, shortfallUnits: 300 })
    const res = await as(pmA).post(`/api/jobs/${j._id}/produce-remainder`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('job_not_completed')
  })

  it('refuses a completed job with no shortfall (409)', async () => {
    const j = await makeJob(ORG_A, { status: 'completed', targetUnits: 300, packedUnits: 300, shortfallUnits: 0 })
    const res = await as(pmA).post(`/api/jobs/${j._id}/produce-remainder`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('no_shortfall')
  })

  it('spawns a child for the remainder, links both ways, and refuses a second spawn', async () => {
    const parent = await shortJob(ORG_A)
    const res = await as(pmA).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(res.status).toBe(200)
    const childId = res.body.childJobId
    expect(childId).toBeTruthy()

    const child = await ProductionJob.findById(childId).lean()
    expect(child!.targetUnits).toBe(20)            // the shortfall, not the original 300
    expect(child!.qty).toBe(20)                    // 20 units × 1000g ÷ 1000 = 20 kg
    expect(String(child!.parentJobId)).toBe(String(parent._id))
    expect(child!.poNumber).toBe('PO-REM-1')       // same PO
    expect(child!.status).toBe('pending')          // fresh job, tasks created

    const reloadedParent = await ProductionJob.findById(parent._id).lean()
    expect(String(reloadedParent!.remainderJobId)).toBe(String(childId))

    // No double-spawn.
    const again = await as(pmA).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('remainder_exists')
  })
})
