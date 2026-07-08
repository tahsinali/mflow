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

describe('W4: merged-graph jobs have no upstream step, so the Pack card is uncapped', () => {
  it('accepts cartoning on a merged job with no seal task (Pack card IS the sealed-count entry)', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    // No fill/seal tasks staged → new-graph job. box_and_carton takes the count with no upstream cap.
    const res = await post(String(job._id), 'packer_box_and_carton', 300, { cartons: 30, unitsPerCarton: 10 })
    expect(res.status).toBe(200)
  })
})
