import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import StockAdjustment from './models/StockAdjustment'
import { as, makeRawMaterial } from './test/http'

// WS-4 #12 — a unified signed-delta stock adjustment with the 5 shared reasons (found_stock,
// lost_stock, data_correction, damaged, qc_failed) across intermediate / raw.
// (Packing-material adjust was removed when the /materials page was reduced to Update-stock only.)

const ORG = 'org-adjust'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => {
  await connectDB()
})

describe('intermediate-goods adjustment reasons (#12)', () => {
  it('accepts a unified reason and rejects an unknown one', async () => {
    const ok = await as(pm).post('/api/stock/adjustments').send({ grainVariety: 'ragi', deltaKg: 12, reason: 'damaged' })
    expect(ok.status).toBe(200)
    expect((await StockAdjustment.findById(ok.body._id).lean())!.reason).toBe('damaged')

    const bad = await as(pm).post('/api/stock/adjustments').send({ grainVariety: 'ragi', deltaKg: 5, reason: 'banana' })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('invalid_reason')
  })
})

describe('raw-material lot adjustment (#12)', () => {
  async function seedLot() {
    const mat = await makeRawMaterial(ORG, { varietyKey: 'wheat-adj' })
    const lotId = 'GRN-ADJ-1'
    await GrainLot.create({ orgId: ORG, rawMaterialId: mat._id, lotId, qtyReceived: 100, unitCost: 30, status: 'open', receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId, delta: 100, reason: 'receipt', createdBy: 'seed' })
    return { mat, lotId }
  }
  const remaining = async (lotId: string) =>
    (await RawMaterialLedger.find({ orgId: ORG, lotId }).lean()).reduce((s, r) => s + r.delta, 0)

  it('writes a signed adjustment ledger row that moves lot remaining', async () => {
    const { lotId } = await seedLot()
    const res = await as(pm).post(`/api/raw-materials/lots/${lotId}/adjust`).send({ delta: -8, reason: 'damaged' })
    expect(res.status).toBe(200)
    expect(await remaining(lotId)).toBe(92)
    const row = await RawMaterialLedger.findOne({ orgId: ORG, lotId, reason: 'adjustment' }).lean()
    expect(row!.delta).toBe(-8)
    expect(row!.note).toContain('damaged')
  })

  it('rejects an unknown reason and a zero delta', async () => {
    const { lotId } = await seedLot()
    expect((await as(pm).post(`/api/raw-materials/lots/${lotId}/adjust`).send({ delta: -8, reason: 'nope' })).status).toBe(400)
    expect((await as(pm).post(`/api/raw-materials/lots/${lotId}/adjust`).send({ delta: 0, reason: 'damaged' })).status).toBe(400)
  })

  it('reactivates an exhausted lot when a positive adjustment lifts remaining above zero', async () => {
    // An over-drawn lot goes exhausted (and can hold a negative balance). It must still be adjustable,
    // and a top-up that brings it back above zero should reopen it so it is drawable + correctly labelled.
    const mat = await makeRawMaterial(ORG, { varietyKey: 'wheat-exh' })
    const lotId = 'GRN-EXH-1'
    await GrainLot.create({ orgId: ORG, rawMaterialId: mat._id, lotId, qtyReceived: 50, status: 'exhausted', receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId, delta: 50, reason: 'receipt', createdBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId, delta: -60, reason: 'consumption', createdBy: 'seed' }) // over-drawn → -10

    const res = await as(pm).post(`/api/raw-materials/lots/${lotId}/adjust`).send({ delta: 30, reason: 'found_stock' })
    expect(res.status).toBe(200)
    expect(await remaining(lotId)).toBe(20)                                   // -10 + 30
    expect((await GrainLot.findOne({ orgId: ORG, lotId }).lean())!.status).toBe('open')
  })

  it('leaves an exhausted lot exhausted when the adjustment keeps it at or below zero', async () => {
    const mat = await makeRawMaterial(ORG, { varietyKey: 'wheat-exh2' })
    const lotId = 'GRN-EXH-2'
    await GrainLot.create({ orgId: ORG, rawMaterialId: mat._id, lotId, qtyReceived: 50, status: 'exhausted', receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId, delta: 50, reason: 'receipt', createdBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId, delta: -60, reason: 'consumption', createdBy: 'seed' }) // -10

    const res = await as(pm).post(`/api/raw-materials/lots/${lotId}/adjust`).send({ delta: 5, reason: 'found_stock' }) // -10 + 5 = -5
    expect(res.status).toBe(200)
    expect((await GrainLot.findOne({ orgId: ORG, lotId }).lean())!.status).toBe('exhausted')
  })

  it('404s on a lot from another org', async () => {
    const other = await makeRawMaterial('org-other', { varietyKey: 'x' })
    await GrainLot.create({ orgId: 'org-other', rawMaterialId: other._id, lotId: 'GRN-OTHER', qtyReceived: 1, status: 'open', receivedBy: 's' })
    expect((await as(pm).post('/api/raw-materials/lots/GRN-OTHER/adjust').send({ delta: 1, reason: 'found_stock' })).status).toBe(404)
  })
})
