import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import { as, makeJob, makeTask } from './test/http'

// Intermediate-goods negativity gate on /pack-tally: a flour-drawing tally (fill, or the terminal Pack
// card on a merged job) is rejected the moment it would draw more flour than is on hand — i.e. drive
// the pool negative. Checked LIVE per entry, NOT upfront (flour keeps arriving from sieving), so a
// packer can log up to what's available now and retry the rest later.
//
// setup.ts wipes every collection afterEach, so each test seeds its own flour pool.

const ORG = 'org-flourgate'
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-fg' }
const VAR = 'gateflour'

const post = (jobId: string, taskType: string, count: number, extra: Record<string, unknown> = {}) =>
  as(packer).post('/api/pack-tally').send({ jobId, taskType, count, loggedByName: 'P', ...extra })

// Seed `kg` of QC-passed drawable flour into the variety pool (1 producing job, one 1-drum lot).
const seedPool = async (kg: number) => {
  await ProductConfig.create({ orgId: ORG, productKey: VAR, productType: 'milled', kgPerDrum: kg, isTest: false, updatedBy: 'seed' } as any)
  const pj = await makeJob(ORG, { grainVariety: VAR, targetUnits: 1, packSizeGrams: 1000, productionMode: 'in_house', shortId: 'FG-PJ' })
  await SubLot.create({ orgId: ORG, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'seed' } as any)
}

// A consuming fill job: 1 kg/unit, so 1 unit drawn == 1 kg of flour.
const fillJob = async (shortId = 'FG-CJ') => {
  const job = await makeJob(ORG, { grainVariety: VAR, targetUnits: 300, packSizeGrams: 1000, productionMode: 'in_house', shortId })
  await makeTask(ORG, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer' })
  return job
}

beforeAll(async () => { await connectDB() })

describe('pack-tally flour-negativity gate', () => {
  it('allows a fill tally within the drawable pool (30 ≤ 50 kg)', async () => {
    await seedPool(50)
    const job = await fillJob()
    expect((await post(String(job._id), 'packer_fill_pouches', 30)).status).toBe(200)
  })

  it('rejects a single tally that exceeds the pool (60 > 50 kg) with maxUnits + availableKg', async () => {
    await seedPool(50)
    const job = await fillJob()
    const res = await post(String(job._id), 'packer_fill_pouches', 60)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_flour')
    expect(res.body.maxUnits).toBe(50)          // 50 kg / 1 kg-per-unit
    expect(res.body.availableKg).toBeCloseTo(50)
  })

  it('draws the shared pool cumulatively across jobs — a later tally that would go negative is blocked', async () => {
    await seedPool(50)
    const jobA = await fillJob('FG-A')
    const jobB = await fillJob('FG-B')
    expect((await post(String(jobA._id), 'packer_fill_pouches', 40)).status).toBe(200)  // pool 50 → 10
    const over = await post(String(jobB._id), 'packer_fill_pouches', 20)                // 20 > 10 left
    expect(over.status).toBe(409)
    expect(over.body.maxUnits).toBe(10)
    expect((await post(String(jobB._id), 'packer_fill_pouches', 10)).status).toBe(200)  // exact fit, pool → 0
    expect((await post(String(jobB._id), 'packer_fill_pouches', 1)).status).toBe(409)   // pool empty
  })

  it('allows an exact-fit tally that lands the pool at exactly zero', async () => {
    await seedPool(50)
    const job = await fillJob()
    expect((await post(String(job._id), 'packer_fill_pouches', 50)).status).toBe(200)
  })

  it('does not gate a job that binds no flour (no variety / pack size)', async () => {
    const job = await makeJob(ORG, { targetUnits: 300 }) // no grainVariety / packSizeGrams
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer' })
    expect((await post(String(job._id), 'packer_fill_pouches', 300)).status).toBe(200)
  })
})
