import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import ProductConfig from './models/ProductConfig'
import { as } from './test/http'
import { grainRemainingKg } from './services/production'

// Task 8: correction path — reversal + corrected entry, with downstream-collision refusal.
// Reuses the seeding idiom from test-production-run.ts (a real POST /production/runs against a real
// grain lot) so the SubLot under correction is exactly what recordProductionRun would have produced.

beforeEach(async () => { await connectDB() })

let lotSeq = 0
const materialCache = new Map<string, string>()
async function rawMaterialFor(orgId: string, varietyKey: string) {
  const key = `${orgId}:${varietyKey}`
  const cached = materialCache.get(key)
  if (cached) return cached
  const rawMaterial = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, category: 'grain', createdBy: 'qa' })
  materialCache.set(key, String(rawMaterial._id))
  // Wire the product config's authoritative rawMaterialId FK (rawIdentity.ts) so recordProductionRun
  // can resolve this variety's grain material — see test-production-run.ts's identical helper for why
  // this is an upsert (not create): a test below seeds its own ProductConfig for shelfLifeDays under the
  // same {orgId, productKey}, and this must layer onto it rather than collide.
  await ProductConfig.findOneAndUpdate(
    { orgId, productKey: varietyKey },
    { $set: { rawMaterialId: rawMaterial._id }, $setOnInsert: { updatedBy: 'qa' } },
    { upsert: true },
  )
  return String(rawMaterial._id)
}

async function seedOpenGrainLot(orgId: string, varietyKey: string, qtyReceived: number) {
  const rawMaterialId = await rawMaterialFor(orgId, varietyKey)
  const lotId = `GRN-CORR-${lotSeq++}`
  const grainLot = await GrainLot.create({ orgId, rawMaterialId, lotId, qtyReceived, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: qtyReceived, reason: 'receipt', createdBy: 'qa' })
  return grainLot
}

const siever = (orgId: string) => as({ roles: ['siever'], orgId })

// Seeds a production run exactly as a siever would record it: an open grain lot with headroom, then a
// real POST /production/runs against it. Returns the created SubLot doc.
async function seedProductionLot(
  orgId: string, variety: string, opts: { flourKg: number; grainUsedKg: number; chokerKg?: number },
) {
  const grainLot = await seedOpenGrainLot(orgId, variety, opts.grainUsedKg + 1000) // headroom, not the point of this test
  const res = await siever(orgId).post('/api/production/runs').send({
    variety, grainLotId: String(grainLot._id),
    grainUsedKg: opts.grainUsedKg, flourKg: opts.flourKg, chokerKg: opts.chokerKg ?? 0,
    plannedForDay: '2026-08-09',
  })
  if (res.status !== 200) throw new Error(`seedProductionLot: run failed ${res.status} ${JSON.stringify(res.body)}`)
  const lot = await SubLot.findById(res.body._id)
  if (!lot) throw new Error('seedProductionLot: lot not found after create')
  return lot
}

// Simulates a downstream pack draw against a produced lot, the same way drawIntermediateFefo records
// one (SubLotLedger, reason 'fill_consumption') — without needing a full consuming ProductionJob, since
// this test only cares about the drawn-kg accounting subLotRemainingKg reads.
async function drawFromLot(orgId: string, subLotId: mongoose.Types.ObjectId | string, kg: number) {
  const lot = await SubLot.findById(subLotId).select('variety').lean()
  await SubLotLedger.create({
    orgId, subLotId, producingJobId: new mongoose.Types.ObjectId(), consumingJobId: new mongoose.Types.ObjectId(),
    variety: lot?.variety ?? 'sharbati', kg, reason: 'fill_consumption', createdBy: 'qa',
  })
}

test('POST /production/runs/:id/correct succeeds when nothing has been drawn', async () => {
  const orgId = 'test-correct-org1'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(200)

  const orig = await SubLot.findById(lot._id).lean()
  expect(orig?.reversedAt).toBeTruthy()
  expect(orig?.reversedBy).toBe('u-siever')

  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  expect(corrected).toBeTruthy()
  expect(corrected?.kg).toBe(80)
  expect(corrected?.grainUsedKg).toBe(92)
  expect(corrected?.chokerKg).toBe(12)
  expect(corrected?.variety).toBe('sharbati')
  expect(String(corrected?.grainLotId)).toBe(String(orig?.grainLotId))
  expect(corrected?.plannedForDay).toBe(orig?.plannedForDay)
  // No ProductConfig.shelfLifeDays seeded for this variety in the test, so computeExpiry legitimately
  // returns undefined here (same as recordProductionRun's own behavior) — what matters is the call was
  // made freshly rather than copied from the original, which the ProductConfig lookup below confirms.

  // Grain ledger: received 1915 (915 + 1000 headroom), -915 (original run), +915 (reversal),
  // -92 (corrected draw) ⇒ net remaining = 1915 - 92 = 1823 (the original draw fully cancels out).
  const grainLotId = orig?.grainLotId
  const grainLot = await GrainLot.findById(grainLotId).lean()
  const remaining = await grainRemainingKg(orgId, grainLot?.lotId as string)
  expect(remaining).toBe(915 + 1000 - 92)

  const reversalRow = await RawMaterialLedger.findOne({ orgId, lotId: grainLot?.lotId, reason: 'receipt_reversal' }).lean()
  expect(reversalRow?.delta).toBe(915)
  const rows = await RawMaterialLedger.find({ orgId, lotId: grainLot?.lotId }).lean()
  expect(rows.filter(r => r.reason === 'consumption').length).toBe(2) // original run + corrected draw
})

test('POST /production/runs/:id/correct computes a FRESH expiresAt for the corrected lot', async () => {
  const orgId = 'test-correct-org1b'
  await ProductConfig.create({ orgId, productKey: 'sharbati', shelfLifeDays: 30, updatedBy: 'qa' })
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  const orig = await SubLot.findById(lot._id).lean()

  await new Promise(r => setTimeout(r, 5)) // ensure a distinguishable "now" from the original's createdAt
  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(200)

  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  expect(corrected?.expiresAt).toBeTruthy()
  expect(new Date(corrected!.expiresAt as Date).getTime())
    .toBeGreaterThan(new Date(orig!.expiresAt as Date).getTime())
})

test('POST /production/runs/:id/correct refuses when the corrected grainUsedKg would overdraw the lot even after the refund (409, no writes)', async () => {
  const orgId = 'test-correct-org1c'
  // No headroom beyond the original draw: the lot has exactly grainUsedKg available.
  const grainLot = await seedOpenGrainLot(orgId, 'sharbati', 915)
  const seeded = await siever(orgId).post('/api/production/runs').send({
    variety: 'sharbati', grainLotId: String(grainLot._id),
    grainUsedKg: 915, flourKg: 800, chokerKg: 0, plannedForDay: '2026-08-09',
  })
  expect(seeded.status).toBe(200)
  const lot = await SubLot.findById(seeded.body._id)

  const ledgerBefore = await RawMaterialLedger.find({ orgId }).lean()
  const subLotCountBefore = await SubLot.countDocuments({ orgId })

  // availableAfterRefund = lotRemainingBefore(0) + original.grainUsedKg(915) = 915; 1000 > 915 → refused.
  const res = await siever(orgId).post(`/api/production/runs/${lot!._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 1000, chokerKg: 12 })
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('grain_insufficient')

  const orig = await SubLot.findById(lot!._id).lean()
  expect(orig?.reversedAt).toBeFalsy()

  const ledgerAfter = await RawMaterialLedger.find({ orgId }).lean()
  expect(ledgerAfter.length).toBe(ledgerBefore.length)
  expect(ledgerAfter.map(r => r.delta).reduce((a, b) => a + b, 0))
    .toBe(ledgerBefore.map(r => r.delta).reduce((a, b) => a + b, 0))
  expect(await SubLot.countDocuments({ orgId })).toBe(subLotCountBefore)
})

test('POST /production/runs/:id/correct SUCCEEDS when flourKg exactly equals drawnKg (boundary: 0 remaining)', async () => {
  const orgId = 'test-correct-org1d'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  await drawFromLot(orgId, lot._id, 500) // packing drew 500 kg downstream

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 500, grainUsedKg: 600, chokerKg: 10 }) // exactly drawnKg, not below it
  expect(res.status).toBe(200)

  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  expect(corrected?.kg).toBe(500)
  const orig = await SubLot.findById(lot._id).lean()
  expect(orig?.reversedAt).toBeTruthy()
})

test('POST /production/runs/:id/correct refuses a job-scoped (legacy) lot, not just job-less runs (400, no writes)', async () => {
  const orgId = 'test-correct-org1e'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  // Simulate a job-scoped SubLot (not producible by recordProductionRun, but the model allows it —
  // this is the legacy-lot shape the guard exists for).
  await SubLot.updateOne({ _id: lot._id }, { $set: { jobId: new mongoose.Types.ObjectId() } })

  const ledgerBefore = await RawMaterialLedger.find({ orgId }).lean()

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('not_a_production_run')

  const orig = await SubLot.findById(lot._id).lean()
  expect(orig?.reversedAt).toBeFalsy()
  const correctedExists = await SubLot.exists({ orgId, correctionOf: lot._id })
  expect(correctedExists).toBeFalsy()
  const ledgerAfter = await RawMaterialLedger.find({ orgId }).lean()
  expect(ledgerAfter.length).toBe(ledgerBefore.length)
})

test('POST /production/runs/:id/correct refuses a collision with an already-drawn amount, mutating nothing', async () => {
  const orgId = 'test-correct-org2'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  await drawFromLot(orgId, lot._id, 500) // packing already drew 500 kg downstream

  const ledgerBefore = await RawMaterialLedger.find({ orgId }).lean()
  const subLotCountBefore = await SubLot.countDocuments({ orgId })

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('correction_collision')
  expect(res.body.drawnKg).toBe(500)
  expect(res.body.requested).toBe(80)

  const orig = await SubLot.findById(lot._id).lean()
  expect(orig?.reversedAt).toBeFalsy()
  expect(orig?.reversedBy).toBeFalsy()

  const ledgerAfter = await RawMaterialLedger.find({ orgId }).lean()
  expect(ledgerAfter.length).toBe(ledgerBefore.length)
  expect(ledgerAfter.map(r => r.delta).reduce((a, b) => a + b, 0))
    .toBe(ledgerBefore.map(r => r.delta).reduce((a, b) => a + b, 0))

  const subLotCountAfter = await SubLot.countDocuments({ orgId })
  expect(subLotCountAfter).toBe(subLotCountBefore) // no corrected lot created

  const correctedExists = await SubLot.exists({ orgId, correctionOf: lot._id })
  expect(correctedExists).toBeFalsy()
})

test('POST /production/runs/:id/correct refuses correcting an already-corrected run (409, idempotent)', async () => {
  const orgId = 'test-correct-org3'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  const first = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(first.status).toBe(200)

  const second = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 50, grainUsedKg: 60, chokerKg: 5 })
  expect(second.status).toBe(409)
  expect(second.body.error).toBe('already_corrected')

  // Only one corrected successor exists — the second attempt created nothing.
  const successors = await SubLot.find({ orgId, correctionOf: lot._id }).lean()
  expect(successors.length).toBe(1)
})

test('POST /production/runs/:id/correct: two truly concurrent corrections — exactly one succeeds, no orphan corrected lot', async () => {
  const orgId = 'test-correct-org3b'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })

  // Fired together (mirrors the "two operators racing" idiom in test-tasks-routes-contract.ts): both
  // requests read the not-yet-reversed original, so the loser reaches the atomic
  // findOneAndUpdate({reversedAt:{$exists:false}}) claim AFTER already creating its own corrected
  // SubLot — exercising the compensating delete, not just the early already-reversed short-circuit.
  const [r1, r2] = await Promise.all([
    siever(orgId).post(`/api/production/runs/${lot._id}/correct`).send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 }),
    siever(orgId).post(`/api/production/runs/${lot._id}/correct`).send({ flourKg: 50, grainUsedKg: 60, chokerKg: 5 }),
  ])
  const codes = [r1.status, r2.status].sort()
  expect(codes).toEqual([200, 409])
  const loser = r1.status === 409 ? r1 : r2
  expect(loser.body.error).toBe('already_corrected')

  // Exactly one corrected successor survives — whichever request lost the claim race had its
  // just-created SubLot compensated away, not left behind as an orphan.
  const successors = await SubLot.find({ orgId, correctionOf: lot._id }).lean()
  expect(successors.length).toBe(1)
  const orig = await SubLot.findById(lot._id).lean()
  expect(orig?.reversedAt).toBeTruthy()
})

// FINDING 3: a correction is a QUANTITY fix, not a quality re-verdict — the corrected successor should
// carry forward the QC attribution (who released it, when, at what moisture reading) that was already
// on the original, rather than silently dropping it. Without this, correcting an already-released lot
// produces a drawable qcPassed:true successor with no record of who cleared it — a food-safety trace gap.
test('POST /production/runs/:id/correct carries releasedBy/releasedAt/moisturePct forward onto the corrected successor', async () => {
  const orgId = 'test-correct-org6'
  const day = '2026-08-09'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  await SubLot.updateOne({ _id: lot._id }, { $set: { plannedForDay: day } })

  const released = await as({ roles: ['quality_manager'], orgId }).post('/api/production/qc/release')
    .send({ variety: 'sharbati', day, moisturePct: 10.8 })
  expect(released.status).toBe(200)
  const beforeCorrection = await SubLot.findById(lot._id).lean()
  expect(beforeCorrection?.status).toBe('released')
  expect(beforeCorrection?.releasedBy).toBe('u-quality_manager')
  expect(beforeCorrection?.moisturePct).toBe(10.8)

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 750, grainUsedKg: 860, chokerKg: 12 })
  expect(res.status).toBe(200)

  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  expect(corrected?.status).toBe('released')
  expect(corrected?.qcPassed).toBe(true)
  expect(corrected?.releasedBy).toBe(beforeCorrection?.releasedBy)
  expect(corrected?.releasedAt?.getTime()).toBe(beforeCorrection?.releasedAt?.getTime())
  expect(corrected?.moisturePct).toBe(10.8)
})

// Same attribution rule applies on the hold side: correcting an already-held lot must not lose who held
// it, when, or why.
test('POST /production/runs/:id/correct carries heldBy/heldAt/holdReason forward onto the corrected successor', async () => {
  const orgId = 'test-correct-org7'
  const day = '2026-08-09'
  const lot = await seedProductionLot(orgId, 'ragi', { flourKg: 300, grainUsedKg: 345 })
  await SubLot.updateOne({ _id: lot._id }, { $set: { plannedForDay: day } })

  const held = await as({ roles: ['quality_manager'], orgId }).post('/api/production/qc/hold')
    .send({ variety: 'ragi', day, reason: 'moisture high' })
  expect(held.status).toBe(200)
  const beforeCorrection = await SubLot.findById(lot._id).lean()
  expect(beforeCorrection?.status).toBe('held')
  expect(beforeCorrection?.heldBy).toBe('u-quality_manager')

  const res = await siever(orgId).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 280, grainUsedKg: 320, chokerKg: 10 })
  expect(res.status).toBe(200)

  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  expect(corrected?.status).toBe('held')
  expect(corrected?.heldBy).toBe(beforeCorrection?.heldBy)
  expect(corrected?.heldAt?.getTime()).toBe(beforeCorrection?.heldAt?.getTime())
  expect(corrected?.holdReason).toBe('moisture high')
})

test('POST /production/runs/:id/correct is role-gated to siever', async () => {
  const orgId = 'test-correct-org4'
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  const res = await as({ roles: ['packer'], orgId }).post(`/api/production/runs/${lot._id}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(403)
})

test('POST /production/runs/:id/correct 404s for an unknown/foreign lot', async () => {
  const orgId = 'test-correct-org5'
  const fakeId = new mongoose.Types.ObjectId()
  const res = await siever(orgId).post(`/api/production/runs/${fakeId}/correct`)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 })
  expect(res.status).toBe(404)
  expect(res.body.error).toBe('not_found')
})
