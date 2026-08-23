import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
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

// Packing-material gate: a tally can't be WRITTEN as consuming more of a packing material (batch-coded
// labels/pouches) than is on hand. A short request stops and shows the exact shortfall — same as flour
// above — but never silently truncates it either: only once the packer has seen the number and sent
// confirmShortage:true (their "log what's covered now" choice) does it log at the capped count. Coding
// (packer_code_all_pouches) draws no flour, so it isolates this gate cleanly. setup.ts wipes collections
// afterEach → each test seeds its own material stock.
describe('pack-tally packing-material gate', () => {
  // Seed a packing material with `stock` pieces on hand; returns its id.
  const seedMaterial = async (category: string, name: string, stock: number) => {
    const mat = await PackingMaterial.create({ orgId: ORG, category, name, tracking: 'manual', createdBy: 'seed' } as any)
    if (stock > 0) await MaterialLedger.create({ orgId: ORG, materialId: mat._id, delta: stock, reason: 'receipt', createdBy: 'seed' } as any)
    return String(mat._id)
  }
  const codeJob = () => makeJob(ORG, { targetUnits: 500, shortId: 'MG-CJ' }).then(j => String(j._id))

  it('stops a coding tally short of stock with the exact shortfall — no write yet', async () => {
    const labelId = await seedMaterial('back_label', 'Sharbati back label (batch GRN-9)', 80)
    const jobId = await codeJob()
    const res = await post(jobId, 'packer_code_all_pouches', 100, {  // 100 units × 1 label = 100 > 80
      materialsUsed: [{ materialId: labelId, qtyPerUnit: 1 }],
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_material')
    expect(res.body.availableQty).toBe(80)
    expect(res.body.requiredQty).toBe(100)
    expect(res.body.maxUnits).toBe(80)
    const written = await MaterialLedger.countDocuments({ orgId: ORG, materialId: labelId, reason: 'consumption' })
    expect(written).toBe(0)
  })

  it('confirmShortage:true logs the capped count and raises a passive info flag', async () => {
    const labelId = await seedMaterial('back_label', 'Sharbati back label (batch GRN-9)', 80)
    const jobId = await codeJob()
    const res = await post(jobId, 'packer_code_all_pouches', 100, {
      materialsUsed: [{ materialId: labelId, qtyPerUnit: 1 }], confirmShortage: true,
    })
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(80)              // capped, confirmed
    expect(res.body.requestedCount).toBe(100)    // what the packer actually asked for
    const ledger = await MaterialLedger.find({ orgId: ORG, materialId: labelId, reason: 'consumption' }).lean()
    expect(ledger.reduce((s, r) => s + (r.delta as number), 0)).toBe(-80)   // deducted the capped amount, not 100
    const SystemFlag = (await import('./models/SystemFlag')).default
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'packing_shortage_confirmed' }).lean()
    expect(flag).not.toBeNull()
  })

  it('allows a coding tally within the label stock (exact fit → 0), no confirmShortage needed', async () => {
    const labelId = await seedMaterial('back_label', 'Sharbati back label', 80)
    const jobId = await codeJob()
    const res = await post(jobId, 'packer_code_all_pouches', 80, { materialsUsed: [{ materialId: labelId, qtyPerUnit: 1 }] })
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(80)
    expect(res.body.requestedCount).toBe(80)     // untouched — nothing was capped
  })

  it('respects qtyPerUnit > 1 when computing the cap', async () => {
    const pouchId = await seedMaterial('printed_pouch', 'Combo printed pouch', 60)
    const jobId = await codeJob()
    // 40 units × 2 pouches = 80 > 60 on hand → cap = floor(60/2) = 30 units.
    const res = await post(jobId, 'packer_code_all_pouches', 40, { materialsUsed: [{ materialId: pouchId, qtyPerUnit: 2 }] })
    expect(res.status).toBe(409)
    expect(res.body.maxUnits).toBe(30)
    const confirmed = await post(jobId, 'packer_code_all_pouches', 40, { materialsUsed: [{ materialId: pouchId, qtyPerUnit: 2 }], confirmShortage: true })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.count).toBe(30)
  })

  it('stops fill on blank pouches even when flour is plentiful', async () => {
    await seedPool(9999)                                   // flour not the constraint
    const pouchId = await seedMaterial('blank_pouch', 'Blank 1kg pouch', 25)
    const job = await fillJob('MG-FILL')
    const res = await post(String(job._id), 'packer_fill_pouches', 40, { materialsUsed: [{ materialId: pouchId, qtyPerUnit: 1 }] })
    expect(res.status).toBe(409)
    expect(res.body.maxUnits).toBe(25)
  })

  it('always rejects when NOTHING is achievable (zero stock), even with confirmShortage', async () => {
    const labelId = await seedMaterial('back_label', 'Sharbati back label', 0)
    const jobId = await codeJob()
    const res = await post(jobId, 'packer_code_all_pouches', 10, { materialsUsed: [{ materialId: labelId, qtyPerUnit: 1 }], confirmShortage: true })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_material')
    expect(res.body.maxUnits).toBe(0)
    const tallyCount = await MaterialLedger.countDocuments({ orgId: ORG, materialId: labelId, reason: 'consumption' })
    expect(tallyCount).toBe(0)   // nothing written
  })

  it('caps at the TIGHTEST material when a tally uses more than one, once confirmed', async () => {
    const labelId = await seedMaterial('back_label', 'Back label', 80)   // covers 80 units
    const pouchId = await seedMaterial('printed_pouch', 'Printed pouch', 50)   // covers only 50 units
    const jobId = await codeJob()
    const res = await post(jobId, 'packer_code_all_pouches', 100, {
      materialsUsed: [{ materialId: labelId, qtyPerUnit: 1 }, { materialId: pouchId, qtyPerUnit: 1 }], confirmShortage: true,
    })
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(50)   // bound by the scarcer pouch, not the labels
  })

  it('POST /pack-tally/notify-shortage raises a Supervisor-audience flag', async () => {
    const jobId = await codeJob()
    const res = await as(packer).post('/api/pack-tally/notify-shortage').send({
      jobId, taskType: 'packer_code_all_pouches', label: 'back label',
    })
    expect(res.status).toBe(200)
    const SystemFlag = (await import('./models/SystemFlag')).default
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'packing_shortage_reported' }).lean()
    expect(flag).not.toBeNull()
    expect(flag!.severity).toBe('critical')
    expect(flag!.audience).toContain('supervisor')
  })
})

// The flour gate (above) already defaults to reject-with-maxUnits; confirmShortage extends it the
// same way as packing materials, for the same reason — the milling/packing already happened physically.
describe('pack-tally flour gate — confirmShortage top-up', () => {
  it('confirmShortage:true logs the capped count instead of rejecting', async () => {
    await seedPool(50)
    const job = await fillJob()
    const res = await post(String(job._id), 'packer_fill_pouches', 60, { confirmShortage: true })
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(50)
    expect(res.body.requestedCount).toBe(60)
  })
})
