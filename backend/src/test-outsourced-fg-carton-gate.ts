import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import { as, makeJob, makeTask } from './test/http'

// Outsourced (bought-already-packed) products — e.g. makhana — hold their stock as received white-label
// finished goods (units), keyed by clientSku, NOT a raw material or the flour pool. The box-&-carton
// step must not carton more than has been received (received − dispatched). setup.ts wipes collections
// afterEach, so each test seeds its own FG stock.

const ORG = 'org-fggate'
const SKU = 'MKN-100'
const packer = { roles: ['packer'], orgId: ORG, uid: 'packer-fg' }

const post = (jobId: string, count: number) =>
  as(packer).post('/api/pack-tally').send({ jobId, taskType: 'packer_box_and_carton', count, loggedByName: 'P' })

// Seed `units` of received white-label FG for the SKU (one arrival lot + its +received ledger row).
const seedFg = async (units: number) => {
  const lot = await FinishedGoodsLot.create({
    orgId: ORG, source: 'white_label', clientSku: SKU, productLabel: 'Makhana 100g',
    producedQty: units, batchCode: 'WL-1', createdBy: 'seed',
  } as any)
  await FinishedGoodsLedger.create({ orgId: ORG, lotId: lot._id, delta: units, reason: 'received', createdBy: 'seed' } as any)
}

// An outsourced carton job for the SKU (terminal Box & Carton, no fill task → the draw step).
const cartonJob = async (shortId = 'MKN-CJ') => {
  const job = await makeJob(ORG, { clientSku: SKU, productionMode: 'outsourced', packSizeGrams: 100, targetUnits: 300, shortId })
  await makeTask(ORG, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer' })
  return job
}

beforeAll(async () => { await connectDB() })

describe('outsourced finished-goods carton gate', () => {
  it('allows a carton tally within received FG (200 ≤ 550)', async () => {
    await seedFg(550)
    const job = await cartonJob()
    expect((await post(String(job._id), 200)).status).toBe(200)
  })

  it('rejects a carton tally exceeding received FG (60 > 50) with availableUnits + maxUnits', async () => {
    await seedFg(50)
    const job = await cartonJob()
    const res = await post(String(job._id), 60)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_finished_goods')
    expect(res.body.availableUnits).toBe(50)
    expect(res.body.maxUnits).toBe(50)
  })

  it('caps cumulatively across tallies on the same job', async () => {
    await seedFg(50)
    const job = await cartonJob()
    expect((await post(String(job._id), 40)).status).toBe(200)   // 40 ≤ 50
    const over = await post(String(job._id), 20)                  // 40 + 20 = 60 > 50
    expect(over.status).toBe(409)
    expect(over.body.maxUnits).toBe(10)
    expect((await post(String(job._id), 10)).status).toBe(200)    // exact fit → 50
    expect((await post(String(job._id), 1)).status).toBe(409)     // nothing left
  })

  it('accounts for dispatched units (received − dispatched)', async () => {
    await seedFg(50)
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, clientSku: SKU })
    await FinishedGoodsLedger.create({ orgId: ORG, lotId: lot!._id, delta: -30, reason: 'dispatched', createdBy: 'seed' } as any)
    const job = await cartonJob()
    // on hand = 50 − 30 = 20
    expect((await post(String(job._id), 25)).status).toBe(409)
    expect((await post(String(job._id), 20)).status).toBe(200)
  })

  it('blocks entirely when no stock was received (availableUnits 0)', async () => {
    const job = await cartonJob() // no seedFg
    const res = await post(String(job._id), 1)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('insufficient_finished_goods')
    expect(res.body.maxUnits).toBe(0)
  })
})
