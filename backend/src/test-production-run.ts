import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import Vendor from './models/Vendor'
import { as } from './test/http'
import { grainRemainingKg } from './services/production'

// Plan-driven milling (Task 6): a siever records a production run — grain in, flour + choker out —
// directly against the variety pool, with no ProductionJob. This creates a job-less SubLot pending QC
// and debits the grain lot it was milled from, exactly like every other consumption path.

beforeEach(async () => { await connectDB() })

let lotSeq = 0
const materialCache = new Map<string, string>() // `${orgId}:${varietyKey}` -> RawMaterial._id, so repeat
// calls for the same org+variety share ONE RawMaterial doc — real orgs seed the material once and
// receive many lots against it; a fresh material per lot would fragment `openGrainLotsForVariety`'s
// single-material lookup across docs that never actually coexist in production.
async function rawMaterialFor(orgId: string, varietyKey: string) {
  const key = `${orgId}:${varietyKey}`
  const cached = materialCache.get(key)
  if (cached) return cached
  const rawMaterial = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, category: 'grain', createdBy: 'qa' })
  materialCache.set(key, String(rawMaterial._id))
  return String(rawMaterial._id)
}

async function seedOpenGrainLot(orgId: string, varietyKey: string, qtyReceived: number) {
  const rawMaterialId = await rawMaterialFor(orgId, varietyKey)
  const lotId = `GRN-PROD-${lotSeq++}`
  const grainLot = await GrainLot.create({ orgId, rawMaterialId, lotId, qtyReceived, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: qtyReceived, reason: 'receipt', createdBy: 'qa' })
  return grainLot
}

const siever = (orgId: string) => as({ roles: ['siever'], orgId })

test('POST /production/runs creates a job-less flour lot pending QC and deducts grain', async () => {
  const orgId = 'test-prod-org'
  const grainLot = await seedOpenGrainLot(orgId, 'sharbati', 2000)

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'sharbati', grainLotId: String(grainLot._id),
    grainUsedKg: 1120, flourKg: 980, chokerKg: 140, quality: 'normal', plannedForDay: '2026-08-09',
  })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'sharbati' }).lean()
  expect(lots.length).toBe(1)
  expect(lots[0].kg).toBe(980)
  expect(lots[0].jobId).toBeUndefined()
  expect(lots[0].qcPassed).toBe(false)
  expect(lots[0].status).toBe('pending')
  expect(lots[0].chokerKg).toBe(140)
  expect(String(lots[0].grainLotId)).toBe(String(grainLot._id))
  expect(lots[0].grainUsedKg).toBe(1120)

  const remaining = await grainRemainingKg(orgId, grainLot.get('lotId') as string)
  expect(remaining).toBe(880)

  const updatedLot = await GrainLot.findById(grainLot._id).lean()
  expect(updatedLot?.status).toBe('open') // not depleted — 880kg still remains
})

test('POST /production/runs refuses to overdraw a grain lot (409, no writes)', async () => {
  const orgId = 'test-prod-org2'
  const grainLot = await seedOpenGrainLot(orgId, 'ragi', 100)

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'ragi', grainLotId: String(grainLot._id), grainUsedKg: 500, flourKg: 440, chokerKg: 60,
    plannedForDay: '2026-08-09',
  })
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('grain_insufficient')

  const lots = await SubLot.find({ orgId, variety: 'ragi' }).lean()
  expect(lots.length).toBe(0) // rejected run must not create a phantom flour lot

  const remaining = await grainRemainingKg(orgId, grainLot.get('lotId') as string)
  expect(remaining).toBe(100) // no grain deducted
})

test('POST /production/runs flips the grain lot to exhausted when fully drawn', async () => {
  const orgId = 'test-prod-org3'
  const grainLot = await seedOpenGrainLot(orgId, 'jowar', 200)

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'jowar', grainLotId: String(grainLot._id), grainUsedKg: 200, flourKg: 175, chokerKg: 25,
    plannedForDay: '2026-08-09',
  })
  expect(res.status).toBe(200)

  const updatedLot = await GrainLot.findById(grainLot._id).lean()
  expect(updatedLot?.status).toBe('exhausted')
})

test('POST /production/runs is role-gated to siever', async () => {
  const orgId = 'test-prod-org4'
  const grainLot = await seedOpenGrainLot(orgId, 'wheat', 500)
  const res = await as({ roles: ['packer'], orgId }).post('/api/production/runs').send({
    variety: 'wheat', grainLotId: String(grainLot._id), grainUsedKg: 100, flourKg: 90, chokerKg: 10,
  })
  expect(res.status).toBe(403)
})

test('POST /production/runs persists the optional grainCondition check', async () => {
  const orgId = 'test-prod-org5'
  const grainLot = await seedOpenGrainLot(orgId, 'maize', 300)
  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'maize', grainLotId: String(grainLot._id), grainUsedKg: 100, flourKg: 88, chokerKg: 12,
    plannedForDay: '2026-08-09',
    grainCondition: { odourOk: false, visualOk: true, note: 'slightly musty' },
  })
  expect(res.status).toBe(200)
  expect(res.body.grainCondition).toMatchObject({ odourOk: false, visualOk: true, note: 'slightly musty' })
})

test('POST /production/runs rejects an empty/missing plannedForDay (would silently vanish from the plan board)', async () => {
  const orgId = 'test-prod-org9'
  const grainLot = await seedOpenGrainLot(orgId, 'oats', 200)

  const omitted = await siever(orgId).post('/api/production/runs').send({
    variety: 'oats', grainLotId: String(grainLot._id), grainUsedKg: 100, flourKg: 90, chokerKg: 10,
  })
  expect(omitted.status).toBe(400)
  expect(omitted.body.error).toBe('bad_planned_day')

  const blank = await siever(orgId).post('/api/production/runs').send({
    variety: 'oats', grainLotId: String(grainLot._id), grainUsedKg: 100, flourKg: 90, chokerKg: 10,
    plannedForDay: '   ',
  })
  expect(blank.status).toBe(400)
  expect(blank.body.error).toBe('bad_planned_day')

  // Neither rejected attempt should have created a lot or touched the ledger.
  const lots = await SubLot.find({ orgId, variety: 'oats' }).lean()
  expect(lots.length).toBe(0)
  const remaining = await grainRemainingKg(orgId, grainLot.get('lotId') as string)
  expect(remaining).toBe(200)
})

test('GET /production/grain-lots returns open, non-expired lots for the variety, FEFO-ordered', async () => {
  const orgId = 'test-prod-org6'
  const older = await seedOpenGrainLot(orgId, 'bajra', 100)
  await GrainLot.findByIdAndUpdate(older._id, { receivedAt: new Date(Date.now() - 5 * 864e5) })
  const newer = await seedOpenGrainLot(orgId, 'bajra', 100)
  await GrainLot.findByIdAndUpdate(newer._id, { receivedAt: new Date() })
  // A closed lot must not appear.
  const closed = await seedOpenGrainLot(orgId, 'bajra', 50)
  await GrainLot.findByIdAndUpdate(closed._id, { status: 'exhausted' })

  const res = await siever(orgId).get('/api/production/grain-lots?variety=bajra')
  expect(res.status).toBe(200)
  const ids = res.body.map((l: { _id: string }) => l._id)
  expect(ids).toEqual([String(older._id), String(newer._id)])
})

test('GET /production/grain-lots is refused to a non-floor role and never leaks cost/vendor fields', async () => {
  const orgId = 'test-prod-org7'
  const rawMaterialId = await rawMaterialFor(orgId, 'chana')
  const vendor = await Vendor.create({ orgId, name: 'Vendor One', createdBy: 'qa' })
  const lotId = `GRN-PROD-${lotSeq++}`
  await GrainLot.create({
    orgId, rawMaterialId, lotId, qtyReceived: 150, status: 'open', receivedBy: 'qa',
    unitCost: 42.5, vendorId: vendor._id, supplierBatchRef: 'SB-42',
    qc: { notes: 'internal inspector note', moisture: 12 },
  })
  await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: 150, reason: 'receipt', createdBy: 'qa' })

  // dispatcher is not in FLOOR_READ_ROLES — same list routes/rawMaterials.ts's GET /lots gates on.
  const denied = await as({ roles: ['dispatcher'], orgId }).get('/api/production/grain-lots?variety=chana')
  expect(denied.status).toBe(403)

  const noRole = await as({ roles: [], orgId, uid: 'no-role-user' }).get('/api/production/grain-lots?variety=chana')
  expect(noRole.status).toBe(403)

  const res = await siever(orgId).get('/api/production/grain-lots?variety=chana')
  expect(res.status).toBe(200)
  expect(res.body.length).toBe(1)
  const item = res.body[0]
  expect(item).not.toHaveProperty('unitCost')
  expect(item).not.toHaveProperty('vendorId')
  expect(item).not.toHaveProperty('supplierBatchRef')
  expect(item).not.toHaveProperty('qc')
  // Picker-relevant fields the siever card needs are still present.
  expect(item).toMatchObject({ lotId, qtyReceived: 150, status: 'open' })
  expect(item.remaining).toBe(150)
})
