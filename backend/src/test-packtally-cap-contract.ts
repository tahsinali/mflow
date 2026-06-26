import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PackTally from './models/PackTally'
import { as, makeJob } from './test/http'

// A downstream packing count can't exceed the upstream physical quantity it flows from:
// seal ≤ filled, carton ≤ sealed. (Reported live during testing: seal allowed > fill.)

const ORG = 'org-cap'
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-cap' }

const tally = (jobId: mongoose.Types.ObjectId, taskType: string, count: number) =>
  PackTally.create({ orgId: ORG, jobId, taskType, count, addedBy: 'seed' })

const post = (jobId: string, taskType: string, count: number, extra: Record<string, unknown> = {}) =>
  as(packer).post('/api/pack-tally').send({ jobId, taskType, count, loggedByName: 'P', ...extra })

beforeAll(async () => { await connectDB() })

describe('packtally upstream cap — seal ≤ filled, carton ≤ sealed', () => {
  it('rejects sealing more than was filled (400 exceeds_upstream, with the cap)', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    await tally(job._id, 'packer_fill_pouches', 280)
    const res = await post(String(job._id), 'packer_seal_pouches', 300)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
    expect(res.body.cap).toBe(280)
  })

  it('allows sealing up to the filled total', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    await tally(job._id, 'packer_fill_pouches', 280)
    const res = await post(String(job._id), 'packer_seal_pouches', 280)
    expect(res.status).toBe(200)
  })

  it('accumulates: a later increment that pushes the cumulative over the filled total is rejected', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    await tally(job._id, 'packer_fill_pouches', 280)
    expect((await post(String(job._id), 'packer_seal_pouches', 200)).status).toBe(200)
    const res = await post(String(job._id), 'packer_seal_pouches', 100) // 200 + 100 = 300 > 280
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
  })

  it('rejects cartoning more than was sealed', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    await tally(job._id, 'packer_seal_pouches', 250)
    const res = await post(String(job._id), 'packer_box_and_carton', 300, { cartons: 30, unitsPerCarton: 10 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('exceeds_upstream')
  })

  it('does not cap fill (no upstream physical predecessor)', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 })
    const res = await post(String(job._id), 'packer_fill_pouches', 300)
    expect(res.status).toBe(200)
  })
})
