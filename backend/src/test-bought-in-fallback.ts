import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import PackTally from './models/PackTally'
import SystemFlag from './models/SystemFlag'
import { as, makeJob, makeTask, makeRawMaterial } from './test/http'
import { boughtInFlourOnHand } from './services/availability'
import { drawBoughtInFlourFallback } from './services/rawConsumption'

// Confirm-before-switch bought-in flour fallback. An in-house MILLED job draws the milled SubLot pool
// first; when that's short, same-variety BOUGHT-IN (intermediate-goods) flour can cover the remainder —
// but only on an explicit, logged operator confirmation. Raw GRAIN of the same variety is never drawn.
// setup.ts wipes every collection afterEach, so each test seeds its own pools.

const ORG = 'org-boughtin'
const VAR = 'biflour'
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-bi' }

const post = (jobId: string, count: number, extra: Record<string, unknown> = {}) =>
  as(packer).post('/api/pack-tally').send({ jobId, taskType: 'packer_fill_pouches', count, loggedByName: 'P', ...extra })

// Seed `kg` of QC-passed milled flour into the variety pool (1 producing job, one 1-drum lot = `kg`).
const seedMilled = async (kg: number) => {
  await ProductConfig.create({ orgId: ORG, productKey: VAR, productType: 'milled', kgPerDrum: kg, isTest: false, updatedBy: 'seed' } as any)
  const pj = await makeJob(ORG, { grainVariety: VAR, targetUnits: 1, packSizeGrams: 1000, productionMode: 'in_house', shortId: 'BI-PJ' })
  await SubLot.create({ orgId: ORG, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'seed' } as any)
}

// Seed `kg` of BOUGHT-IN (category 'other') flour for the variety: RawMaterial + one open lot + receipt.
const seedBoughtIn = async (kg: number) => {
  const raw = await makeRawMaterial(ORG, { varietyKey: VAR, category: 'other' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `BI-L`, qtyReceived: kg, status: 'open', receivedBy: 'seed' } as any)
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `BI-L`, delta: kg, reason: 'receipt', createdBy: 'seed' } as any)
  return raw
}

// Seed raw GRAIN (category 'grain') of the same variety WITH stock — must be ignored by the fallback.
const seedGrain = async (kg: number) => {
  const raw = await makeRawMaterial(ORG, { varietyKey: VAR, category: 'grain' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `GR-L`, qtyReceived: kg, status: 'open', receivedBy: 'seed' } as any)
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `GR-L`, delta: kg, reason: 'receipt', createdBy: 'seed' } as any)
  return raw
}

const fillJob = async (shortId = 'BI-CJ') => {
  const job = await makeJob(ORG, { grainVariety: VAR, targetUnits: 300, packSizeGrams: 1000, productionMode: 'in_house', shortId })
  await makeTask(ORG, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer' })
  return job
}

beforeAll(async () => { await connectDB() })

describe('bought-in fallback — tally gate (confirm before switch)', () => {
  it('within milled pool → no confirm needed, tally accepted', async () => {
    await seedMilled(50); await seedBoughtIn(100)
    const job = await fillJob()
    expect((await post(String(job._id), 30)).status).toBe(200)
  })

  it('milled short but bought-in covers → 409 bought_in_confirm_required with shortfall + on-hand', async () => {
    await seedMilled(50); await seedBoughtIn(100)
    const job = await fillJob()
    const res = await post(String(job._id), 60)          // 60 kg > 50 milled, ≤ 150 total
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('bought_in_confirm_required')
    expect(res.body.variety).toBe(VAR)
    expect(res.body.milledAvailableKg).toBeCloseTo(50)
    expect(res.body.boughtInOnHandKg).toBeCloseTo(100)
    expect(res.body.shortfallKg).toBeCloseTo(10)
  })

  it('confirmed (useBoughtIn) → tally accepted and usedBoughtIn persisted', async () => {
    await seedMilled(50); await seedBoughtIn(100)
    const job = await fillJob()
    const res = await post(String(job._id), 60, { useBoughtIn: true })
    expect(res.status).toBe(200)
    const tally = await PackTally.findOne({ orgId: ORG, jobId: job._id }).lean()
    expect(tally?.usedBoughtIn).toBe(true)
    expect(tally?.usedBoughtInBy).toBe(packer.uid)
  })

  it('milled AND bought-in both short → 409 insufficient_flour on the combined pool', async () => {
    await seedMilled(50); await seedBoughtIn(5)
    const job = await fillJob()
    const res = await post(String(job._id), 60)          // 60 > 55 combined
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_flour')
    expect(res.body.availableKg).toBeCloseTo(55)
    expect(res.body.maxUnits).toBe(55)
  })

  it('same-variety raw GRAIN stock is ignored — no bought-in flour → insufficient_flour, not confirm', async () => {
    await seedMilled(50); await seedGrain(9999)          // grain plentiful, but it is not packable flour
    const job = await fillJob()
    const res = await post(String(job._id), 60)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_flour')   // NOT bought_in_confirm_required
    expect(res.body.availableKg).toBeCloseTo(50)         // grain contributes nothing
  })
})

describe('boughtInFlourOnHand — resolver ignores raw grain', () => {
  it('counts only category≠grain stock for the variety', async () => {
    await seedBoughtIn(120)
    await seedGrain(9999)
    expect(await boughtInFlourOnHand(ORG, VAR)).toBeCloseTo(120)
  })

  it('returns 0 when only raw grain exists for the variety', async () => {
    await seedGrain(500)
    expect(await boughtInFlourOnHand(ORG, VAR)).toBe(0)
  })
})

describe('drawBoughtInFlourFallback — completion draw', () => {
  it('draws the shortfall from bought-in lots (RawMaterialLedger consumption) and emits an audit flag', async () => {
    const raw = await seedBoughtIn(100)
    const job = await fillJob()
    const drawn = await drawBoughtInFlourFallback(ORG, VAR, 40, String(job._id), packer.uid)
    expect(drawn).toBeCloseTo(40)
    const consumed = await RawMaterialLedger.find({ orgId: ORG, rawMaterialId: raw._id, reason: 'consumption', jobId: job._id }).lean()
    expect(consumed.reduce((s, r) => s + (r.delta as number), 0)).toBeCloseTo(-40)
    expect(await boughtInFlourOnHand(ORG, VAR)).toBeCloseTo(60)
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'bought_in_flour_used' }).lean()
    expect(flag).toBeTruthy()
    expect((flag?.payload as any)?.drawnKg).toBeCloseTo(40)
  })

  it('is idempotent — a second call for the same job/material draws nothing more', async () => {
    await seedBoughtIn(100)
    const job = await fillJob()
    expect(await drawBoughtInFlourFallback(ORG, VAR, 40, String(job._id), packer.uid)).toBeCloseTo(40)
    expect(await drawBoughtInFlourFallback(ORG, VAR, 40, String(job._id), packer.uid)).toBe(0)
    expect(await boughtInFlourOnHand(ORG, VAR)).toBeCloseTo(60)   // still only one 40 kg draw
  })

  it('never draws raw grain — returns 0 when only grain exists for the variety', async () => {
    await seedGrain(500)
    const job = await fillJob()
    expect(await drawBoughtInFlourFallback(ORG, VAR, 40, String(job._id), packer.uid)).toBe(0)
  })
})
