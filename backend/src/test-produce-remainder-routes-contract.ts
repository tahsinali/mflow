import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import StockAdjustment from './models/StockAdjustment'
import { as, anon, expectDenied, makeJob } from './test/http'

// computeStock is org-wide per variety, so the flour-on-hand tests below use isolated orgs.
const addFlour = (orgId: string, grainVariety: string, deltaKg: number) =>
  StockAdjustment.create({ orgId, grainVariety, deltaKg, reason: 'found_stock', createdBy: 'seed' })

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
  it('refuses a job that is not completed and not dispatched (409)', async () => {
    const j = await makeJob(ORG_A, { status: 'in_progress', targetUnits: 300, packedUnits: 0, shortfallUnits: 300 })
    const res = await as(pmA).post(`/api/jobs/${j._id}/produce-remainder`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('job_not_completed')
  })

  it('spawns for a dispatched job whose status field lagged (dispatchState wins over status)', async () => {
    // Real incident (JW-2): job was dispatched (dispatchState:'dispatched', all packed units shipped),
    // then reopened from qc_hold so its status reverted to 'in_progress'. It still needs a makeup for the
    // un-produced remainder, so eligibility must read dispatchState, not just status.
    const ORG = 'org-rem-dispatched'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-disp' }
    const parent = await makeJob(ORG, { status: 'in_progress', dispatchState: 'dispatched',
      targetUnits: 470, packedUnits: 67, shortfallUnits: 403, packSizeGrams: 1000, grainVariety: 'jowar',
      poNumber: 'PO-DISP', clientSku: 'SKU-DISP' })
    await addFlour(ORG, 'jowar', 500) // cover the remainder → packing start
    const res = await as(pm).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const child = await ProductionJob.findById(res.body.childJobId).lean()
    expect(child!.targetUnits).toBe(403)
    expect(String(child!.parentJobId)).toBe(String(parent._id))
  })

  it('refuses a completed job with no shortfall (409)', async () => {
    const j = await makeJob(ORG_A, { status: 'completed', targetUnits: 300, packedUnits: 300, shortfallUnits: 0 })
    const res = await as(pmA).post(`/api/jobs/${j._id}/produce-remainder`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('no_shortfall')
  })

  it('spawns a child for the remainder, links both ways, and refuses a second spawn', async () => {
    const parent = await shortJob(ORG_A)
    await addFlour(ORG_A, 'ragi', 100) // leftover flour covers the 20-unit (20 kg) shortfall → packing start
    const res = await as(pmA).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(res.status).toBe(200)
    expect(res.body.startStage).toBe('packing')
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

    // #15: the makeup starts at PACKING — milling/sieving are no longer even part of the (plan-driven)
    // in-house job graph, so the child is packing-only and its batch-code release is the live entry.
    const childTasks = await Task.find({ jobId: childId }).lean()
    expect(childTasks.find(t => t.taskType === 'qm_release_batch_code')?.status).toBe('ready')
    expect(childTasks.find(t => t.taskType === 'packer_box_and_carton')?.status).toBe('locked')

    // No double-spawn.
    const again = await as(pmA).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('remainder_exists')
  })

  it('child inherits the parent sourceAllocations (so a partial-dispatch PO still shows the makeup as dispatchable)', async () => {
    const ORG = 'org-rem-allocs'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-alloc' }
    const allocs = [{ poNumber: 'PO-ALLOC', clientGstin: '29AAGCF0834Q1Z4', units: 1000 }]
    const parent = await makeJob(ORG, { status: 'completed', targetUnits: 1000, packedUnits: 372, shortfallUnits: 628,
      packSizeGrams: 1000, grainVariety: 'ragi', poNumber: 'PO-ALLOC', clientSku: 'SKU-ALLOC',
      clientGstin: '29AAGCF0834Q1Z4', sourceAllocations: allocs })
    await addFlour(ORG, 'ragi', 1000)
    const res = await as(pm).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(res.status).toBe(200)
    const child = await ProductionJob.findById(res.body.childJobId).lean()
    expect(child!.sourceAllocations).toBeTruthy()
    expect(child!.sourceAllocations!.map(a => ({ poNumber: a.poNumber, clientGstin: a.clientGstin, units: a.units }))).toEqual(allocs)
  })

  it('stays at PACKING even when the intermediate flour is short — in-house milling is plan-driven now, not a job-graph makeup stage', async () => {
    // Pre-Task-12, a flour-short (not just pouch-short) makeup used to leave the full milling→packing
    // graph so the child could re-mill. That's obsolete: in-house flour production is now plan-driven
    // (the manager's daily Mill Plan spawns job-less flour lots into the shared pool), so a job's task
    // graph never has a milling stage to fall back into. A flour-short makeup still starts at packing —
    // it draws from the shared pool same as any other in-house job, and blocks at the pack gate if the
    // pool itself is short, which is the manager's cue to plan more milling, not this job's to re-mill.
    const ORG = 'org-rem-flourshort'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-fs' }
    const parent = await makeJob(ORG, { status: 'completed', targetUnits: 300, packedUnits: 280, shortfallUnits: 20,
      packSizeGrams: 1000, grainVariety: 'ragi', poNumber: 'PO-FS', clientSku: 'SKU-FS' }) // no flour on hand
    const res = await as(pm).post(`/api/jobs/${parent._id}/produce-remainder`)
    expect(res.status).toBe(200)
    expect(res.body.startStage).toBe('packing')
    const childTasks = await Task.find({ jobId: res.body.childJobId }).lean()
    // Packing-only child graph: no milling/grain-inspection tasks at all; batch-code release is the root.
    expect(childTasks.find(t => t.taskType === 'qm_grain_inspection')).toBeUndefined()
    expect(childTasks.find(t => t.taskType === 'miller_milling')).toBeUndefined()
    expect(childTasks.find(t => t.taskType === 'qm_release_batch_code')?.status).toBe('ready')
  })
})
