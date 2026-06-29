import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import { recordProduction, recordDispatch } from './services/finishedGoods'
import { as } from './test/http'

// FG inventory — produced (Box & Carton) increments, dispatched (challan) decrements, manual
// adjustment with the 5 shared reasons. On-hand(lot) = Σ ledger delta.

const ORG = 'org-fg'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

const jobLike = (over: Record<string, unknown> = {}) => ({
  _id: new mongoose.Types.ObjectId(), orgId: ORG, packedUnits: 100, batchCode: 'FG-B1',
  clientSku: 'FG-SKU', product: 'Ragi Flour 1kg', grainVariety: 'ragi', packSizeGrams: 1000,
  packForm: 'pouch', mrp: 80, unitSellPrice: 60, ...over,
})

beforeAll(async () => {
  await connectDB()
})

describe('FG produced + dispatched', () => {
  it('records a lot + produced ledger row from a finished job', async () => {
    const job = jobLike()
    await recordProduction(job, 'uid-pm')
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, jobId: job._id }).lean()
    expect(lot!.producedQty).toBe(100)
    expect(lot!.batchCode).toBe('FG-B1')
    const rows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot!._id }).lean()
    expect(rows).toHaveLength(1)
    expect(rows[0].delta).toBe(100)
    expect(rows[0].reason).toBe('produced')
  })

  it('is idempotent — re-running production does not double-count', async () => {
    const job = jobLike({ clientSku: 'FG-IDEM' })
    await recordProduction(job, 'uid-pm')
    await recordProduction(job, 'uid-pm')
    expect(await FinishedGoodsLot.countDocuments({ orgId: ORG, jobId: job._id })).toBe(1)
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, jobId: job._id }).lean()
    expect(await FinishedGoodsLedger.countDocuments({ orgId: ORG, lotId: lot!._id })).toBe(1)
  })

  it('dispatch writes a negative ledger row that reduces on-hand', async () => {
    const job = jobLike({ clientSku: 'FG-DISP' })
    await recordProduction(job, 'uid-pm')
    const challanId = new mongoose.Types.ObjectId()
    await recordDispatch(ORG, job._id, 30, challanId, 'uid-pm')
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, jobId: job._id }).lean()
    const onHand = (await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot!._id }).lean())
      .reduce((s, r) => s + r.delta, 0)
    expect(onHand).toBe(70)
  })

  it('dispatch is a no-op when the job has no FG lot', async () => {
    await recordDispatch(ORG, new mongoose.Types.ObjectId(), 10, new mongoose.Types.ObjectId(), 'uid-pm')
    // nothing thrown, no rows for a non-existent lot — just assert the ledger didn't grow spuriously
    expect(await FinishedGoodsLedger.countDocuments({ orgId: ORG, reason: 'dispatched', delta: -10 })).toBe(0)
  })
})

describe('FG stock route + adjustment', () => {
  it('lists lots with derived on-hand and value', async () => {
    const job = jobLike({ clientSku: 'FG-LIST' })
    await recordProduction(job, 'uid-pm')
    await recordDispatch(ORG, job._id, 40, new mongoose.Types.ObjectId(), 'uid-pm')
    const res = await as(pm).get('/api/finished-goods')
    expect(res.status).toBe(200)
    const row = res.body.items.find((i: any) => i.clientSku === 'FG-LIST')
    expect(row.onHand).toBe(60)
    expect(row.dispatched).toBe(40)
    expect(row.value).toBe(60 * 60) // on-hand × unitSellPrice
  })

  it('adjusts a lot on-hand with a valid reason and rejects bad ones', async () => {
    const job = jobLike({ clientSku: 'FG-ADJ' })
    await recordProduction(job, 'uid-pm')
    const lot = await FinishedGoodsLot.findOne({ orgId: ORG, jobId: job._id }).lean()

    const ok = await as(pm).post(`/api/finished-goods/lots/${lot!._id}/adjust`).send({ delta: -5, reason: 'damaged' })
    expect(ok.status).toBe(200)
    const onHand = (await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot!._id }).lean()).reduce((s, r) => s + r.delta, 0)
    expect(onHand).toBe(95)

    expect((await as(pm).post(`/api/finished-goods/lots/${lot!._id}/adjust`).send({ delta: 5, reason: 'nope' })).status).toBe(400)
    expect((await as(pm).post(`/api/finished-goods/lots/${lot!._id}/adjust`).send({ delta: 0, reason: 'damaged' })).status).toBe(400)
  })

  it('404s adjusting a lot from another org', async () => {
    const job = jobLike({ orgId: 'org-fg-other', clientSku: 'X' })
    await recordProduction(job, 'seed')
    const lot = await FinishedGoodsLot.findOne({ orgId: 'org-fg-other', jobId: job._id }).lean()
    expect((await as(pm).post(`/api/finished-goods/lots/${lot!._id}/adjust`).send({ delta: 1, reason: 'found_stock' })).status).toBe(404)
  })
})

describe('FG white-label receipt route', () => {
  const ORG_WL = 'org-fg-wl'
  const pm = { roles: ['plant_manager'], orgId: ORG_WL, uid: 'uid-pm-wl' }
  const supervisor = { roles: ['supervisor'], orgId: ORG_WL, uid: 'uid-sup-wl' }
  const validBody = { clientSku: 'WL-SKU-1', productLabel: 'White Label Ragi 1kg', qty: 50, batchCode: 'WL-BATCH-01' }

  it('non-manager gets 403', async () => {
    expect((await as(supervisor).post('/api/finished-goods/white-label-receipt').send(validBody)).status).toBe(403)
  })

  it('missing clientSku → 400', async () => {
    expect((await as(pm).post('/api/finished-goods/white-label-receipt').send({ qty: 10, batchCode: 'X' })).status).toBe(400)
  })

  it('zero qty → 400', async () => {
    expect((await as(pm).post('/api/finished-goods/white-label-receipt').send({ ...validBody, qty: 0 })).status).toBe(400)
  })

  it('blank batchCode → 400', async () => {
    expect((await as(pm).post('/api/finished-goods/white-label-receipt').send({ ...validBody, batchCode: '  ' })).status).toBe(400)
  })

  it('manager with valid body → 200 + source:white_label lot created', async () => {
    const res = await as(pm).post('/api/finished-goods/white-label-receipt').send(validBody)
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(typeof res.body.lotId).toBe('string')
    const lot = await FinishedGoodsLot.findById(res.body.lotId).lean()
    expect(lot).not.toBeNull()
    expect(lot!.source).toBe('white_label')
    expect(lot!.clientSku).toBe('WL-SKU-1')
    expect(lot!.producedQty).toBe(50)
    const ledger = await FinishedGoodsLedger.find({ lotId: lot!._id }).lean()
    expect(ledger).toHaveLength(1)
    expect(ledger[0].reason).toBe('received')
    expect(ledger[0].delta).toBe(50)
  })
})

describe('FG value report route', () => {
  it('returns on-hand value and today flows; managers only', async () => {
    const job = jobLike({ clientSku: 'FG-VAL', mrp: 80, unitSellPrice: 60, packedUnits: 100 })
    await recordProduction(job, 'uid-pm')
    await recordDispatch(ORG, job._id, 30, new mongoose.Types.ObjectId(), 'uid-pm')

    const res = await as(pm).get('/api/finished-goods/value-report')
    expect(res.status).toBe(200)
    expect(res.body.onHand.units).toBeGreaterThanOrEqual(70)
    const today = res.body.windows.find((w: any) => w.key === 'today')
    expect(today.sealed.units).toBeGreaterThanOrEqual(100)
    expect(today.sealed.selling).toBeGreaterThanOrEqual(100 * 60) // fallback to lot sell price
    expect(today.dispatched.units).toBeGreaterThanOrEqual(30)
    // supervisor can read FG stock but not value/price data
    const sup = { roles: ['supervisor'], orgId: ORG, uid: 'uid-sup' }
    expect((await as(sup).get('/api/finished-goods/value-report')).status).toBe(403)
  })
})
