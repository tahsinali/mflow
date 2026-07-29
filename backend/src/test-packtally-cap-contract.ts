import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PackTally from './models/PackTally'
import { as, makeJob, makeTask } from './test/http'

// A downstream packing count can't exceed the upstream physical quantity it flows from:
// seal ≤ filled, carton ≤ sealed. (Reported live during testing: seal allowed > fill.)
// W4: this cap only applies when the upstream STEP exists — i.e. in-flight jobs created before the
// fill/seal/carton merge. Merged-graph jobs have no separate fill/seal task, so the terminal Pack
// card is the sealed-count entry point and takes the count uncapped (see the merged-job cases below).

const ORG = 'org-cap'
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-cap' }

const tally = (jobId: mongoose.Types.ObjectId, taskType: string, count: number) =>
  PackTally.create({ orgId: ORG, jobId, taskType, count, addedBy: 'seed' })

const post = (jobId: string, taskType: string, count: number, extra: Record<string, unknown> = {}) =>
  as(packer).post('/api/pack-tally').send({ jobId, taskType, count, loggedByName: 'P', ...extra })

beforeAll(async () => { await connectDB() })

// Stage an in-flight job (created before the W4 merge): it carries the upstream fill + seal tasks,
// so the physical-flow cap is enforced.
const inFlightJob = async () => {
  const job = await makeJob(ORG, { targetUnits: 300 })
  await makeTask(ORG, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer' })
  await makeTask(ORG, { jobId: job._id, taskType: 'packer_seal_pouches', roleRequired: 'packer' })
  return job
}

describe('packtally upstream cap — seal ≤ filled, carton ≤ sealed (in-flight jobs)', () => {
  it('rejects sealing more than was filled (400 exceeds_upstream, with the cap)', async () => {
    const job = await inFlightJob()
    await tally(job._id, 'packer_fill_pouches', 280)
    const res = await post(String(job._id), 'packer_seal_pouches', 300)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
    expect(res.body.cap).toBe(280)
  })

  it('allows sealing up to the filled total', async () => {
    const job = await inFlightJob()
    await tally(job._id, 'packer_fill_pouches', 280)
    const res = await post(String(job._id), 'packer_seal_pouches', 280)
    expect(res.status).toBe(200)
  })

  it('accumulates: a later increment that pushes the cumulative over the filled total is rejected', async () => {
    const job = await inFlightJob()
    await tally(job._id, 'packer_fill_pouches', 280)
    expect((await post(String(job._id), 'packer_seal_pouches', 200)).status).toBe(200)
    const res = await post(String(job._id), 'packer_seal_pouches', 100) // 200 + 100 = 300 > 280
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
  })

  it('rejects cartoning more than was sealed', async () => {
    const job = await inFlightJob()
    await tally(job._id, 'packer_seal_pouches', 250)
    const res = await post(String(job._id), 'packer_box_and_carton', 300, { cartons: 30, unitsPerCarton: 10 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
  })

  it('does not cap fill (no upstream physical predecessor)', async () => {
    const job = await inFlightJob()
    const res = await post(String(job._id), 'packer_fill_pouches', 300)
    expect(res.status).toBe(200)
  })
})

describe('W4: merged-graph jobs have no fill/seal step, so the terminal card is bound by code + label', () => {
  // A merged-graph job whose terminal Pack card takes the fill+carton count in one go. It has coding and
  // labelling tasks (the two pouch-prep tracks) but no fill/seal task.
  const mergedJob = async (targetUnits = 300) => {
    const job = await makeJob(ORG, { targetUnits })
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer' })
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_apply_labels', roleRequired: 'packer' })
    return job
  }

  it('accepts cartoning on a merged job before any code/label tally (no upstream produced yet? — nothing to exceed)', async () => {
    // Guard: with zero coded AND zero labelled, the ceiling is 0, so any carton is blocked. This is the
    // correct hard-stop (you can't carton un-coded, un-labelled pouches).
    const job = await mergedJob()
    const res = await post(String(job._id), 'packer_box_and_carton', 50, { cartons: 5, unitsPerCarton: 10 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
    expect(res.body.cap).toBe(0)
  })

  it('caps cartoning at the LABELLED total when labelling lags coding (SH-98: coded 300, labelled 100)', async () => {
    const job = await mergedJob()
    await tally(job._id, 'packer_code_all_pouches', 300)
    await tally(job._id, 'packer_apply_labels', 100)
    // Filling/cartoning 300 must be rejected — only 100 were labelled. min(coded, labelled) = 100.
    const over = await post(String(job._id), 'packer_box_and_carton', 300, { cartons: 30, unitsPerCarton: 10 })
    expect(over.status).toBe(400)
    expect(over.body.error).toBe('exceeds_upstream')
    expect(over.body.cap).toBe(100)
    expect(over.body.upstreamTask).toBe('packer_apply_labels')
    // Up to the labelled total (100) is allowed.
    const ok = await post(String(job._id), 'packer_box_and_carton', 100, { cartons: 10, unitsPerCarton: 10 })
    expect(ok.status).toBe(200)
  })

  it('caps cartoning at the CODED total when coding lags labelling', async () => {
    const job = await mergedJob()
    await tally(job._id, 'packer_code_all_pouches', 80)
    await tally(job._id, 'packer_apply_labels', 300)
    const over = await post(String(job._id), 'packer_box_and_carton', 100, { cartons: 10, unitsPerCarton: 10 })
    expect(over.status).toBe(400)
    expect(over.body.cap).toBe(80)
    expect(over.body.upstreamTask).toBe('packer_code_all_pouches')
  })

  it('printed-pouch job (no apply_labels task) is bound by coding alone, not falsely blocked', async () => {
    // No apply_labels task staged → that ceiling skips. Coded 200 → carton up to 200 is fine.
    const job = await makeJob(ORG, { targetUnits: 300 })
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer' })
    await tally(job._id, 'packer_code_all_pouches', 200)
    const ok = await post(String(job._id), 'packer_box_and_carton', 200, { cartons: 20, unitsPerCarton: 10 })
    expect(ok.status).toBe(200)
    const over = await post(String(job._id), 'packer_box_and_carton', 1, { cartons: 1, unitsPerCarton: 1 })
    expect(over.status).toBe(400) // 200 + 1 > 200 coded
    expect(over.body.upstreamTask).toBe('packer_code_all_pouches')
  })

  it('fully-merged job with NO code/label/seal tasks at all takes the count uncapped (legacy safety)', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    const res = await post(String(job._id), 'packer_box_and_carton', 300, { cartons: 30, unitsPerCarton: 10 })
    expect(res.status).toBe(200)
  })
})
