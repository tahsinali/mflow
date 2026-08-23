import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import Vendor from './models/Vendor'
import ProductConfig from './models/ProductConfig'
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
  // Wire the product config's authoritative rawMaterialId FK (rawIdentity.ts) so recordProductionRun /
  // openGrainLotsForVariety can resolve this variety's grain material — these tests use varietyKey ===
  // productKey by convention (unlike besan/chana-dal in prod), so this just points the config at the
  // material this helper already created. Upsert (not create) so a test that separately seeds its own
  // ProductConfig (e.g. for shelfLifeDays) doesn't collide on the unique {orgId, productKey} index.
  await ProductConfig.findOneAndUpdate(
    { orgId, productKey: varietyKey },
    { $set: { rawMaterialId: rawMaterial._id }, $setOnInsert: { updatedBy: 'qa' } },
    { upsert: true },
  )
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

// FINDING 1 (critical): the grain material a product draws from is resolved via
// ProductConfig.rawMaterialId (rawIdentity.ts), NEVER RawMaterial.varietyKey — a material's own
// varietyKey is frequently DIFFERENT from the product key that consumes it (e.g. product 'besan' draws
// grain material 'chana-dal'; there is no material whose varietyKey is literally 'besan'). Before the
// fix, both the picker (openGrainLotsForVariety) and the run validator (recordProductionRun) matched
// varietyKey === variety directly, so this exact scenario found NO material: the picker returned an
// empty list and the run was rejected with a bogus `variety_mismatch`, even though the correct lot was
// right there. This test must fail against that code and pass once resolution goes through
// ProductConfig.rawMaterialId instead.
test('POST /production/runs resolves the grain material via ProductConfig.rawMaterialId, not RawMaterial.varietyKey (besan draws chana-dal)', async () => {
  const orgId = 'test-prod-org10'
  const chanaDal = await RawMaterial.create({ orgId, name: 'Chana Dal', varietyKey: 'chana-dal', category: 'grain', createdBy: 'qa' })
  await ProductConfig.create({ orgId, productKey: 'besan', rawMaterialId: chanaDal._id, updatedBy: 'qa' })
  const lotId = `GRN-PROD-${lotSeq++}`
  const grainLot = await GrainLot.create({ orgId, rawMaterialId: chanaDal._id, lotId, qtyReceived: 500, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: chanaDal._id, lotId, delta: 500, reason: 'receipt', createdBy: 'qa' })

  const picker = await siever(orgId).get('/api/production/grain-lots?variety=besan')
  expect(picker.status).toBe(200)
  expect(picker.body.length).toBe(1)
  expect(picker.body[0]._id).toBe(String(grainLot._id))

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'besan', grainLotId: String(grainLot._id),
    grainUsedKg: 200, flourKg: 175, chokerKg: 25, plannedForDay: '2026-08-09',
  })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'besan' }).lean()
  expect(lots.length).toBe(1)
  expect(String(lots[0].grainLotId)).toBe(String(grainLot._id))
  expect(lots[0].grainUsedKg).toBe(200)

  const remaining = await grainRemainingKg(orgId, lotId)
  expect(remaining).toBe(300)
})

// FINDING 2: a multi-grain milled product (milledRecipe grist of several materials) has no single
// rawMaterialId — rawIdentity.ts resolves it to `null` by design (multi-component products are handled
// by their own recipe-specific path, not this single-grain-per-run flow). The picker must come back
// empty (nothing to key the lookup on) and a run attempt must be refused loudly with an opaque code,
// never silently accepted against whichever grain lot happens to be declared.
test('POST /production/runs rejects a multi-grain milled product with an opaque code (no single grain material)', async () => {
  const orgId = 'test-prod-org11'
  const wheat = await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat-grain', category: 'grain', createdBy: 'qa' })
  const bajra = await RawMaterial.create({ orgId, name: 'Bajra', varietyKey: 'bajra-grain', category: 'grain', createdBy: 'qa' })
  await ProductConfig.create({
    orgId, productKey: 'multigrain',
    milledRecipe: [{ rawMaterialId: wheat._id, fraction: 0.6 }, { rawMaterialId: bajra._id, fraction: 0.4 }],
    updatedBy: 'qa',
  })
  const lotId = `GRN-PROD-${lotSeq++}`
  const grainLot = await GrainLot.create({ orgId, rawMaterialId: wheat._id, lotId, qtyReceived: 500, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId, delta: 500, reason: 'receipt', createdBy: 'qa' })

  const picker = await siever(orgId).get('/api/production/grain-lots?variety=multigrain')
  expect(picker.status).toBe(200)
  expect(picker.body).toEqual([])

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'multigrain', grainLotId: String(grainLot._id),
    grainUsedKg: 200, flourKg: 175, chokerKg: 25, plannedForDay: '2026-08-09',
  })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('variety_not_single_grain')

  const lots = await SubLot.find({ orgId, variety: 'multigrain' }).lean()
  expect(lots.length).toBe(0)
  const remaining = await grainRemainingKg(orgId, lotId)
  expect(remaining).toBe(500) // untouched — rejected before any write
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

test('GET /production/runs lists a day\'s job-less runs across varieties, reversed ones included', async () => {
  const orgId = 'test-prod-org9'
  const day = '2026-08-14'
  const lotA = await seedOpenGrainLot(orgId, 'ragi', 1000)
  const lotB = await seedOpenGrainLot(orgId, 'wheat', 1000)

  const runA = await siever(orgId).post('/api/production/runs').send({
    variety: 'ragi', grainLotId: String(lotA._id),
    grainUsedKg: 500, flourKg: 420, chokerKg: 60, plannedForDay: day,
  })
  expect(runA.status).toBe(200)
  const runB = await siever(orgId).post('/api/production/runs').send({
    variety: 'wheat', grainLotId: String(lotB._id),
    grainUsedKg: 300, flourKg: 260, chokerKg: 30, plannedForDay: day,
  })
  expect(runB.status).toBe(200)

  // A run logged for a DIFFERENT day must not leak into this day's list.
  const otherDayRes = await siever(orgId).post('/api/production/runs').send({
    variety: 'ragi', grainLotId: String(lotA._id),
    grainUsedKg: 100, flourKg: 90, chokerKg: 5, plannedForDay: '2026-08-13',
  })
  expect(otherDayRes.status).toBe(200)

  // Correct runA — the original should still appear (reversed) alongside its successor.
  const correctRes = await siever(orgId).post(`/api/production/runs/${runA.body._id}/correct`)
    .send({ grainUsedKg: 480, flourKg: 400, chokerKg: 55 })
  expect(correctRes.status).toBe(200)

  const res = await siever(orgId).get(`/api/production/runs?day=${day}`)
  expect(res.status).toBe(200)
  expect(res.body.length).toBe(3) // runA (reversed) + its corrected successor + runB

  const original = res.body.find((r: any) => r._id === runA.body._id)
  expect(original).toBeTruthy()
  expect(original.reversedAt).toBeTruthy()
  expect(original.flourKg).toBe(420) // append-only — original values untouched

  const successor = res.body.find((r: any) => r.correctionOf === runA.body._id)
  expect(successor).toBeTruthy()
  expect(successor.flourKg).toBe(400)
  expect(successor.reversedAt).toBeFalsy()

  const untouchedB = res.body.find((r: any) => r._id === runB.body._id)
  expect(untouchedB.grainUsedKg).toBe(300)
  expect(untouchedB.lotCode).toBeTruthy() // grain lot code resolved for display

  expect(res.body.every((r: any) => r.plannedForDay === day)).toBe(true)
})

test('GET /production/runs is refused to a non-record role and rejects a malformed day', async () => {
  const orgId = 'test-prod-org10'
  const denied = await as({ roles: ['dispatcher'], orgId }).get('/api/production/runs?day=2026-08-14')
  expect(denied.status).toBe(403)

  const badDay = await siever(orgId).get('/api/production/runs?day=not-a-day')
  expect(badDay.status).toBe(400)
  expect(badDay.body.error).toBe('bad_day')
})

// Mid-run shortage: the primary lot can't cover the run, but the miller tops up from a second lot
// they were shown — the run has already physically happened, so it must land as one real record,
// never rejected outright as long as SOME combination of lots covers it.
test('grain_insufficient now carries the shortfall, and extraGrainLots tops it up to succeed', async () => {
  const orgId = 'test-prod-org11'
  const lotA = await seedOpenGrainLot(orgId, 'sharbati', 140)
  const lotB = await seedOpenGrainLot(orgId, 'sharbati', 310)

  // First attempt, no top-up offered: refused, but now with the exact shortfall.
  const bare = await siever(orgId).post('/api/production/runs').send({
    variety: 'sharbati', grainLotId: String(lotA._id), grainUsedKg: 200, flourKg: 165, chokerKg: 10,
    plannedForDay: '2026-08-23',
  })
  expect(bare.status).toBe(409)
  expect(bare.body.error).toBe('grain_insufficient')
  expect(bare.body.remainingKg).toBe(140)
  expect(bare.body.neededKg).toBe(200)
  expect(bare.body.coveredKg).toBe(140)

  // Retry, topping up the missing 60 kg from lot B.
  const topped = await siever(orgId).post('/api/production/runs').send({
    variety: 'sharbati', grainLotId: String(lotA._id), grainUsedKg: 200, flourKg: 165, chokerKg: 10,
    plannedForDay: '2026-08-23', extraGrainLots: [{ grainLotId: String(lotB._id), kg: 60 }],
  })
  expect(topped.status).toBe(200)
  expect(topped.body.grainLotId).toBe(String(lotA._id))   // primary lot unchanged, for every existing reader
  expect(topped.body.grainUsedKg).toBe(200)                // full total
  expect(topped.body.grainLotAllocations).toEqual([
    { lotId: lotA.get('lotId'), kg: 140 },
    { lotId: lotB.get('lotId'), kg: 60 },
  ])

  expect(await grainRemainingKg(orgId, lotA.get('lotId'))).toBe(0)
  expect(await grainRemainingKg(orgId, lotB.get('lotId'))).toBe(250)   // 310 - 60
  expect((await GrainLot.findById(lotA._id))!.get('status')).toBe('exhausted')
  expect((await GrainLot.findById(lotB._id))!.get('status')).toBe('open')
})

test('extraGrainLots that still fall short is refused with the true covered amount, no writes', async () => {
  const orgId = 'test-prod-org12'
  const lotA = await seedOpenGrainLot(orgId, 'sharbati', 100)
  const lotB = await seedOpenGrainLot(orgId, 'sharbati', 30)

  const res = await siever(orgId).post('/api/production/runs').send({
    variety: 'sharbati', grainLotId: String(lotA._id), grainUsedKg: 200, flourKg: 165, chokerKg: 10,
    plannedForDay: '2026-08-23', extraGrainLots: [{ grainLotId: String(lotB._id), kg: 30 }],
  })
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('grain_insufficient')
  expect(res.body.coveredKg).toBe(130)   // 100 + 30, still short of 200

  // Nothing written — neither lot moved.
  expect(await grainRemainingKg(orgId, lotA.get('lotId'))).toBe(100)
  expect(await grainRemainingKg(orgId, lotB.get('lotId'))).toBe(30)
  expect(await SubLot.countDocuments({ orgId })).toBe(0)
})

test('POST /production/notify-shortage raises a Supervisor-audience flag', async () => {
  const orgId = 'test-prod-org13'
  const res = await siever(orgId).post('/api/production/notify-shortage').send({
    variety: 'sharbati', neededKg: 200, shortfallKg: 60,
  })
  expect(res.status).toBe(200)
  const SystemFlag = (await import('./models/SystemFlag')).default
  const flag = await SystemFlag.findOne({ orgId, type: 'grain_shortage_reported' }).lean()
  expect(flag).not.toBeNull()
  expect(flag!.severity).toBe('critical')
  expect(flag!.audience).toContain('supervisor')
  expect((flag!.payload as any).shortfallKg).toBe(60)
})
