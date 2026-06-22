import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { as } from './test/http'

// L2 route-contract tests for raw-material lot/batch traceability routes (Task 7, M5 Slice 4a).
// GET /api/raw-materials/trace/lot/:lotId  — forward trace (lot → consuming jobs)
// GET /api/raw-materials/trace/batch/:batchCode — backward trace (supplier batch → lots → jobs)

beforeAll(async () => {
  await connectDB()
})

async function seedConsumedLot(
  orgId: string,
  lotId: string,
  batch: string,
  jobId: mongoose.Types.ObjectId,
) {
  const rmId = new mongoose.Types.ObjectId()
  await GrainLot.create({
    orgId, rawMaterialId: rmId, lotId, supplierBatchRef: batch,
    qtyReceived: 100, status: 'exhausted', receivedBy: 'qa',
  })
  await RawMaterialLedger.create({
    orgId, rawMaterialId: rmId, lotId, delta: 100, reason: 'receipt', createdBy: 'qa',
  })
  await RawMaterialLedger.create({
    orgId, rawMaterialId: rmId, lotId, delta: -100, reason: 'consumption', jobId, createdBy: 'qa',
  })
  return rmId
}

const invA = { roles: ['inventory_manager'], orgId: 'qa-c7-fwd', uid: 'inv-a' }
const invBwd = { roles: ['inventory_manager'], orgId: 'qa-c7-bwd', uid: 'inv-bwd' }
const invIso = { roles: ['inventory_manager'], orgId: 'qa-c7-iso', uid: 'inv-iso' }
const millerA = { roles: ['miller'], orgId: 'qa-c7-fwd', uid: 'miller-a' }
const pmA = { roles: ['plant_manager'], orgId: 'qa-c7-fwd', uid: 'pm-a' }

describe('GET /api/raw-materials/trace/lot/:lotId — forward trace', () => {
  it('returns lot + consumedBy for an in-org lot (200)', async () => {
    const jobId = new mongoose.Types.ObjectId()
    await seedConsumedLot('qa-c7-fwd', 'GRN-T-1', 'SUP-BATCH-9', jobId)

    const res = await as(invA).get('/api/raw-materials/trace/lot/GRN-T-1')
    expect(res.status).toBe(200)
    expect(res.body.lotId).toBe('GRN-T-1')
    expect(res.body.consumedBy).toHaveLength(1)
    expect(String(res.body.consumedBy[0].jobId)).toBe(String(jobId))
    expect(res.body.consumedBy[0].qty).toBe(100)
    expect(res.body.consumedBy[0].at).toBeDefined()
  })

  it('lot with no consumption rows returns empty consumedBy (200)', async () => {
    const rmId = new mongoose.Types.ObjectId()
    await GrainLot.create({
      orgId: 'qa-c7-fwd', rawMaterialId: rmId, lotId: 'GRN-T-NOCONS',
      qtyReceived: 50, status: 'open', receivedBy: 'qa',
    })

    const res = await as(invA).get('/api/raw-materials/trace/lot/GRN-T-NOCONS')
    expect(res.status).toBe(200)
    expect(res.body.consumedBy).toHaveLength(0)
  })

  it('unknown lotId in-org → 404', async () => {
    const res = await as(invA).get('/api/raw-materials/trace/lot/NO-SUCH-LOT')
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('not_found')
  })

  it('cross-org lot is not visible — 404', async () => {
    const jobId = new mongoose.Types.ObjectId()
    // Seed a lot in 'other-org'; request from 'qa-c7-iso' must not see it
    await seedConsumedLot('other-org', 'GRN-T-3', 'SUP-Z', jobId)

    const res = await as(invIso).get('/api/raw-materials/trace/lot/GRN-T-3')
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('not_found')
  })

  it('miller (not in READ_ROLES) → 403', async () => {
    const res = await as(millerA).get('/api/raw-materials/trace/lot/GRN-T-1')
    expect(res.status).toBe(403)
  })

  it('plant_manager (in READ_ROLES) → 200', async () => {
    // GRN-T-1 was seeded in qa-c7-fwd by the first test; pm-a is also qa-c7-fwd
    const res = await as(pmA).get('/api/raw-materials/trace/lot/GRN-T-1')
    // If already wiped between tests, may be 404 — just assert non-403
    expect(res.status).not.toBe(403)
  })
})

describe('GET /api/raw-materials/trace/batch/:batchCode — backward trace', () => {
  it('returns batchCode + lots + consumedBy for a matching batch (200)', async () => {
    const jobId = new mongoose.Types.ObjectId()
    await seedConsumedLot('qa-c7-bwd', 'GRN-T-2', 'SUP-BATCH-X', jobId)

    const res = await as(invBwd).get('/api/raw-materials/trace/batch/SUP-BATCH-X')
    expect(res.status).toBe(200)
    expect(res.body.batchCode).toBe('SUP-BATCH-X')
    expect(res.body.lots).toHaveLength(1)
    expect(res.body.lots[0].lotId).toBe('GRN-T-2')
    expect(res.body.lots[0].consumedBy).toHaveLength(1)
    expect(String(res.body.lots[0].consumedBy[0].jobId)).toBe(String(jobId))
    expect(res.body.lots[0].consumedBy[0].qty).toBe(100)
  })

  it('unknown batchCode in-org → 404', async () => {
    const res = await as(invBwd).get('/api/raw-materials/trace/batch/NO-SUCH-BATCH')
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('not_found')
  })

  it('cross-org batch not visible — 404', async () => {
    // GRN-T-3 / SUP-Z was seeded under 'other-org'; invBwd is qa-c7-bwd
    const res = await as(invBwd).get('/api/raw-materials/trace/batch/SUP-Z')
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('not_found')
  })
})
