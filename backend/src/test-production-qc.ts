import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import SubLot from './models/SubLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { as } from './test/http'
import { computeStock } from './services/stock'

// Task 9: QM release/hold of a day-variety flour group. Plan-driven milling produces job-less SubLots
// pending QC (Task 6); this is the group-keyed flip (by variety + plannedForDay) that makes a whole
// day's run drawable (release) or keeps it out of the pool (hold) — distinct from the legacy job-keyed
// flip in taskEngine.ts (qm_flour_moisture_test), which stays untouched for in-flight legacy jobs.

beforeEach(async () => { await connectDB() })

const qm = (orgId: string) => as({ roles: ['quality_manager'], orgId })

let lotSeq = 0
async function seedProductionLot(orgId: string, variety: string, opts: { flourKg: number; plannedForDay: string }) {
  const index = lotSeq++
  return SubLot.create({
    orgId, index, variety, kg: opts.flourKg, chokerKg: 0, quality: 'normal',
    plannedForDay: opts.plannedForDay, qcPassed: false, status: 'pending', createdBy: 'qa',
  })
}

test('POST /production/qc/release flips a pending day-variety group drawable', async () => {
  const orgId = 'test-qc-org1'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })
  await seedProductionLot(orgId, 'sharbati', { flourKg: 480, plannedForDay: day })

  let stock = await computeStock(orgId)
  expect(stock['sharbati']?.qcPassedOnHand ?? 0).toBe(0)

  const res = await qm(orgId).post('/api/production/qc/release')
    .send({ variety: 'sharbati', day, moisturePct: 11.2 })
  expect(res.status).toBe(200)

  stock = await computeStock(orgId)
  expect(stock['sharbati'].qcPassedOnHand).toBe(980)

  const lots = await SubLot.find({ orgId, variety: 'sharbati' }).lean()
  expect(lots.every(l => l.status === 'released' && l.qcPassed === true)).toBe(true)
  expect(lots.every(l => l.moisturePct === 11.2)).toBe(true)
  // Attribution: the QC verdict is a food-safety decision — who released it and when must be recorded.
  expect(lots.every(l => l.releasedBy === 'u-quality_manager')).toBe(true)
  expect(lots.every(l => l.releasedAt instanceof Date)).toBe(true)
})

test('POST /production/qc/release leaves moisturePct unset when omitted or null (never a fake 0)', async () => {
  const orgId = 'test-qc-org8'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'bajra', { flourKg: 100, plannedForDay: day })

  const omitted = await qm(orgId).post('/api/production/qc/release').send({ variety: 'bajra', day })
  expect(omitted.status).toBe(200)
  const lots = await SubLot.find({ orgId, variety: 'bajra' }).lean()
  expect(lots.every(l => l.moisturePct === undefined)).toBe(true)

  await seedProductionLot(orgId, 'oats', { flourKg: 50, plannedForDay: day })
  const nulled = await qm(orgId).post('/api/production/qc/release').send({ variety: 'oats', day, moisturePct: null })
  expect(nulled.status).toBe(200)
  const oatsLots = await SubLot.find({ orgId, variety: 'oats' }).lean()
  expect(oatsLots.every(l => l.moisturePct === undefined)).toBe(true) // must not silently become 0

  await seedProductionLot(orgId, 'maize2', { flourKg: 50, plannedForDay: day })
  const invalid = await qm(orgId).post('/api/production/qc/release').send({ variety: 'maize2', day, moisturePct: 'not-a-number' })
  expect(invalid.status).toBe(400)
  expect(invalid.body.error).toBe('invalid_value')
})

test('POST /production/qc/hold keeps a pending day-variety group undrawable', async () => {
  const orgId = 'test-qc-org2'
  const day = '2026-08-10'
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })

  const res = await qm(orgId).post('/api/production/qc/hold')
    .send({ variety: 'ragi', day, reason: 'moisture high' })
  expect(res.status).toBe(200)

  const stock = await computeStock(orgId)
  expect(stock['ragi']?.qcPassedOnHand ?? 0).toBe(0)

  const lots = await SubLot.find({ orgId, variety: 'ragi' }).lean()
  expect(lots.every(l => l.status === 'held' && l.qcPassed === false)).toBe(true)
  expect(lots.every(l => l.holdReason === 'moisture high')).toBe(true)
  // Attribution: who held it back from the pool and when.
  expect(lots.every(l => l.heldBy === 'u-quality_manager')).toBe(true)
  expect(lots.every(l => l.heldAt instanceof Date)).toBe(true)
})

test('POST /production/qc/hold requires a non-empty reason (food-safety decision must be justified)', async () => {
  const orgId = 'test-qc-org9'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'chana', { flourKg: 100, plannedForDay: day })

  const missing = await qm(orgId).post('/api/production/qc/hold').send({ variety: 'chana', day })
  expect(missing.status).toBe(400)
  expect(missing.body.error).toBe('hold_reason_required')

  const blank = await qm(orgId).post('/api/production/qc/hold').send({ variety: 'chana', day, reason: '   ' })
  expect(blank.status).toBe(400)
  expect(blank.body.error).toBe('hold_reason_required')

  const lots = await SubLot.find({ orgId, variety: 'chana' }).lean()
  expect(lots.every(l => l.status === 'pending')).toBe(true) // neither rejected attempt touched the lot
})

test('release only affects the targeted variety+day, not other groups', async () => {
  const orgId = 'test-qc-org3'
  const day = '2026-08-09'
  const otherDay = '2026-08-10'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })
  await seedProductionLot(orgId, 'sharbati', { flourKg: 200, plannedForDay: otherDay }) // other day
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day }) // other variety

  const res = await qm(orgId).post('/api/production/qc/release').send({ variety: 'sharbati', day })
  expect(res.status).toBe(200)

  const untouchedDay = await SubLot.find({ orgId, variety: 'sharbati', plannedForDay: otherDay }).lean()
  expect(untouchedDay.every(l => l.status === 'pending' && l.qcPassed === false)).toBe(true)

  const untouchedVariety = await SubLot.find({ orgId, variety: 'ragi' }).lean()
  expect(untouchedVariety.every(l => l.status === 'pending' && l.qcPassed === false)).toBe(true)

  const targeted = await SubLot.find({ orgId, variety: 'sharbati', plannedForDay: day }).lean()
  expect(targeted.every(l => l.status === 'released' && l.qcPassed === true)).toBe(true)
})

test('release does not re-flip an already-held or reversed lot', async () => {
  const orgId = 'test-qc-org4'
  const day = '2026-08-09'
  const held = await seedProductionLot(orgId, 'jowar', { flourKg: 100, plannedForDay: day })
  await SubLot.findByIdAndUpdate(held._id, { status: 'held', qcPassed: false, holdReason: 'prior hold' })
  const reversed = await seedProductionLot(orgId, 'jowar', { flourKg: 50, plannedForDay: day })
  await SubLot.findByIdAndUpdate(reversed._id, { reversedAt: new Date(), reversedBy: 'qa' })

  const res = await qm(orgId).post('/api/production/qc/release').send({ variety: 'jowar', day })
  expect(res.status).toBe(200)

  const heldAfter = await SubLot.findById(held._id).lean()
  expect(heldAfter?.status).toBe('held')
  expect(heldAfter?.qcPassed).toBe(false)

  const reversedAfter = await SubLot.findById(reversed._id).lean()
  expect(reversedAfter?.status).toBe('pending') // untouched — reversedAt excludes it from the filter
})

test('POST /production/qc/release and /qc/hold reject non-QC-queue roles like siever', async () => {
  const orgId = 'test-qc-org5'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'wheat', { flourKg: 100, plannedForDay: day })

  const release = await as({ roles: ['siever'], orgId }).post('/api/production/qc/release')
    .send({ variety: 'wheat', day })
  expect(release.status).toBe(403)

  const hold = await as({ roles: ['siever'], orgId }).post('/api/production/qc/hold')
    .send({ variety: 'wheat', day, reason: 'x' })
  expect(hold.status).toBe(403)
})

// The Flour QC Queue page (qc-queue/release/hold/psd) is also open to plant_manager, ops_manager and
// supervisor, not just quality_manager — a food-safety call any manager on shift may need to make.
// Held-flour disposition (GET/POST /held/*, a separate page) stays quality_manager-only.
for (const role of ['plant_manager', 'ops_manager', 'supervisor']) {
  test(`Flour QC Queue actions are open to ${role}, not just quality_manager`, async () => {
    const orgId = `test-qc-role-${role}`
    const day = '2026-08-09'
    const actor = as({ roles: [role], orgId })

    await seedProductionLot(orgId, 'wheat', { flourKg: 100, plannedForDay: day })
    const queue = await actor.get(`/api/production/qc-queue?day=${day}`)
    expect(queue.status).toBe(200)

    const psd = await actor.post('/api/production/qc/psd').send({ variety: 'wheat', day, psdResult: 'not_tested' })
    expect(psd.status).toBe(200)

    const release = await actor.post('/api/production/qc/release').send({ variety: 'wheat', day })
    expect(release.status).toBe(200)

    await seedProductionLot(orgId, 'bajra', { flourKg: 50, plannedForDay: day })
    const hold = await actor.post('/api/production/qc/hold').send({ variety: 'bajra', day, reason: 'x' })
    expect(hold.status).toBe(200)
  })
}

test('Held-flour disposition stays quality_manager-only (not widened with the QC queue)', async () => {
  const orgId = 'test-qc-held-scope'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'jowar', { flourKg: 100, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'jowar', day, reason: 'x' })

  const getHeld = await as({ roles: ['plant_manager'], orgId }).get('/api/production/held')
  expect(getHeld.status).toBe(403)

  const release = await as({ roles: ['ops_manager'], orgId }).post('/api/production/held/release')
    .send({ variety: 'jowar', day, note: 'ok' })
  expect(release.status).toBe(403)
})

test('GET /production/qc-queue lists pending groups with correct lotCount/totalKg/status', async () => {
  const orgId = 'test-qc-org6'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })
  await seedProductionLot(orgId, 'sharbati', { flourKg: 480, plannedForDay: day })
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  // A released-not-expired lot shows up too (status:'released') — see the PSD-backfill test below —
  // but never as status:'pending'.
  const released = await seedProductionLot(orgId, 'maize', { flourKg: 100, plannedForDay: day })
  await SubLot.findByIdAndUpdate(released._id, { status: 'released', qcPassed: true })

  const res = await qm(orgId).get(`/api/production/qc-queue?day=${day}`)
  expect(res.status).toBe(200)
  const byVariety = Object.fromEntries(res.body.map((g: any) => [g.variety, g]))
  expect(byVariety['sharbati']).toMatchObject({ variety: 'sharbati', day, lotCount: 2, totalKg: 980, status: 'pending' })
  expect(byVariety['ragi']).toMatchObject({ variety: 'ragi', day, lotCount: 1, totalKg: 300, status: 'pending' })
  expect(byVariety['maize']).toMatchObject({ variety: 'maize', day, lotCount: 1, totalKg: 100, status: 'released' })
})

// Phase 3: PSD on the Flour QC Queue. PSD is optional, per {variety, day} group, enterable any time up
// to the group's best-before (SubLot.expiresAt) — whether the group is still pending or already
// released. A fail is the QM's call, not an auto-hold (mirrors moisturePct's non-gating design).

const psdFractions = { m425: 0.05, m300: 0.6, m212: 7, m150: 11, m118: 13.5, passedThrough: 67.85 }

test('POST /production/qc/psd sets PSD on a pending group without touching release state', async () => {
  const orgId = 'test-psd-org1'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })
  await seedProductionLot(orgId, 'sharbati', { flourKg: 200, plannedForDay: day })

  const res = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'sharbati', day, psdResult: 'pass', fractions: psdFractions, totalRecovery: 100 })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'sharbati' }).lean()
  expect(lots.every(l => l.status === 'pending')).toBe(true) // PSD write doesn't release/hold
  expect(lots.every(l => l.psd?.psdResult === 'pass')).toBe(true)
  expect(lots.every(l => l.psd?.fractions?.m212 === 7)).toBe(true)
  expect(lots.every(l => l.psd?.totalRecovery === 100)).toBe(true)
  expect(lots.every(l => l.psd?.enteredBy === 'u-quality_manager')).toBe(true)
  expect(lots.every(l => l.psd?.enteredAt instanceof Date)).toBe(true)
})

test('POST /production/qc/psd can back-fill a group that is already released', async () => {
  const orgId = 'test-psd-org2'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  const releaseRes = await qm(orgId).post('/api/production/qc/release').send({ variety: 'ragi', day })
  expect(releaseRes.status).toBe(200)

  const res = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'ragi', day, psdResult: 'fail', fractions: psdFractions, totalRecovery: 100 })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'ragi' }).lean()
  expect(lots.every(l => l.status === 'released')).toBe(true) // still released — PSD fail is not auto-hold
  expect(lots.every(l => l.psd?.psdResult === 'fail')).toBe(true)
})

test('POST /production/qc/psd "proceed without test" records not_tested with an optional reason', async () => {
  const orgId = 'test-psd-org3'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'bajra', { flourKg: 100, plannedForDay: day })

  const noReason = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'bajra', day, psdResult: 'not_tested' })
  expect(noReason.status).toBe(200)
  let lots = await SubLot.find({ orgId, variety: 'bajra' }).lean()
  expect(lots.every(l => l.psd?.psdResult === 'not_tested')).toBe(true)
  expect(lots.every(l => l.psd?.reason === undefined)).toBe(true)

  const withReason = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'bajra', day, psdResult: 'not_tested', reason: 'QM short-staffed today' })
  expect(withReason.status).toBe(200)
  lots = await SubLot.find({ orgId, variety: 'bajra' }).lean()
  expect(lots.every(l => l.psd?.reason === 'QM short-staffed today')).toBe(true)
})

test('POST /production/qc/psd is blocked once the group is past best-before', async () => {
  const orgId = 'test-psd-org4'
  const day = '2026-08-01'
  const lot = await seedProductionLot(orgId, 'jowar', { flourKg: 100, plannedForDay: day })
  await SubLot.findByIdAndUpdate(lot._id, { expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })

  const res = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'jowar', day, psdResult: 'pass', fractions: psdFractions, totalRecovery: 100 })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('psd_after_expiry')

  const after = await SubLot.findById(lot._id).lean()
  expect(after?.psd).toBeUndefined()
})

test('POST /production/qc/psd validates fraction shape (missing key, non-numeric)', async () => {
  const orgId = 'test-psd-org5'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'oats', { flourKg: 100, plannedForDay: day })

  const missingKey = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'oats', day, psdResult: 'pass', fractions: { m425: 0.05 }, totalRecovery: 100 })
  expect(missingKey.status).toBe(400)
  expect(missingKey.body.error).toBe('invalid_value')

  const badResult = await qm(orgId).post('/api/production/qc/psd')
    .send({ variety: 'oats', day, psdResult: 'maybe' })
  expect(badResult.status).toBe(400)
  expect(badResult.body.error).toBe('invalid_value')
})

test('POST /production/qc/psd is role-gated to quality_manager', async () => {
  const orgId = 'test-psd-org6'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'wheat', { flourKg: 100, plannedForDay: day })

  const res = await as({ roles: ['siever'], orgId }).post('/api/production/qc/psd')
    .send({ variety: 'wheat', day, psdResult: 'not_tested' })
  expect(res.status).toBe(403)
})

test('POST /production/qc/release accepts an optional psd reading inline', async () => {
  const orgId = 'test-psd-org7'
  const day = '2026-08-12'
  await seedProductionLot(orgId, 'maize', { flourKg: 100, plannedForDay: day })

  const res = await qm(orgId).post('/api/production/qc/release')
    .send({ variety: 'maize', day, psd: { psdResult: 'pass', fractions: psdFractions, totalRecovery: 100 } })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'maize' }).lean()
  expect(lots.every(l => l.status === 'released')).toBe(true)
  expect(lots.every(l => l.psd?.psdResult === 'pass')).toBe(true)
})

test('GET /production/qc-queue surfaces released-not-expired groups for PSD backfill, hides expired groups', async () => {
  const orgId = 'test-psd-org8'
  const day = '2026-08-12'
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000)
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000)

  const releasedFresh = await seedProductionLot(orgId, 'sharbati', { flourKg: 200, plannedForDay: day })
  await SubLot.findByIdAndUpdate(releasedFresh._id, { status: 'released', qcPassed: true, expiresAt: future })

  const releasedExpired = await seedProductionLot(orgId, 'ragi', { flourKg: 150, plannedForDay: day })
  await SubLot.findByIdAndUpdate(releasedExpired._id, { status: 'released', qcPassed: true, expiresAt: past })

  const pendingExpired = await seedProductionLot(orgId, 'bajra', { flourKg: 90, plannedForDay: day })
  await SubLot.findByIdAndUpdate(pendingExpired._id, { expiresAt: past })

  const res = await qm(orgId).get(`/api/production/qc-queue?day=${day}`)
  expect(res.status).toBe(200)
  const byVariety = Object.fromEntries(res.body.map((g: any) => [g.variety, g]))
  expect(byVariety['sharbati']).toMatchObject({ status: 'released' })
  expect(byVariety['ragi']).toBeUndefined() // expired — hidden regardless of status
  expect(byVariety['bajra']).toBeUndefined() // expired — hidden regardless of status
})

test('GET /production/qc-queue is role-gated to quality_manager', async () => {
  const orgId = 'test-qc-org7'
  const res = await as({ roles: ['siever'], orgId }).get('/api/production/qc-queue?day=2026-08-09')
  expect(res.status).toBe(403)
})

// Task 10: held disposition — a held day-variety group must eventually be dispositioned one of two
// ways. Release-with-correction returns it to the drawable pool with the disposition note appended
// alongside the original hold reason (trace preserved). Discard-as-waste stamps `reversedAt`, which
// removes the lot from EVERY pool computation (produced AND drawable) — grain is NOT returned, since
// it was genuinely consumed; only the flour is written off as waste.

test('POST /production/held/discard removes held flour from the pool entirely (no grain return)', async () => {
  const orgId = 'test-held-org1'
  const day = '2026-08-11'
  const lot = await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  const holdRes = await qm(orgId).post('/api/production/qc/hold').send({ variety: 'ragi', day, reason: 'x' })
  expect(holdRes.status).toBe(200)

  const res = await qm(orgId).post('/api/production/held/discard')
    .send({ variety: 'ragi', day, note: 'contaminated' })
  expect(res.status).toBe(200)

  const stock = await computeStock(orgId)
  expect(stock['ragi']?.onHand ?? 0).toBe(0) // reversedAt removes it from PRODUCED too, not just drawable

  const l = await SubLot.findById(lot._id).lean()
  expect(l?.reversedAt).toBeInstanceOf(Date)
  expect(l?.reversedBy).toBe('u-quality_manager')
  expect(l?.status).toBe('held')
  expect(l?.qcPassed).toBe(false)
  expect(l?.holdReason).toContain('x')
  expect(l?.holdReason).toContain('discarded: contaminated')

  // Grain is NOT returned: no positive (refund) ledger row was written for this lot's grain draw.
  const positiveRows = await RawMaterialLedger.find({ orgId, delta: { $gt: 0 } }).lean()
  expect(positiveRows.length).toBe(0)
})

test('POST /production/held/release returns flour to the drawable pool and preserves the original hold reason', async () => {
  const orgId = 'test-held-org2'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 200, plannedForDay: day })
  const holdRes = await qm(orgId).post('/api/production/qc/hold')
    .send({ variety: 'sharbati', day, reason: 'moisture high' })
  expect(holdRes.status).toBe(200)

  let stock = await computeStock(orgId)
  expect(stock['sharbati']?.qcPassedOnHand ?? 0).toBe(0)

  const res = await qm(orgId).post('/api/production/held/release')
    .send({ variety: 'sharbati', day, note: 're-tested, passed' })
  expect(res.status).toBe(200)

  stock = await computeStock(orgId)
  expect(stock['sharbati'].qcPassedOnHand).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'sharbati' }).lean()
  expect(lots.every(l => l.status === 'released' && l.qcPassed === true)).toBe(true)
  expect(lots.every(l => l.releasedBy === 'u-quality_manager')).toBe(true)
  expect(lots.every(l => l.releasedAt instanceof Date)).toBe(true)
  // Trace preserved: the original hold reason is still visible alongside the disposition note.
  expect(lots.every(l => l.holdReason?.includes('moisture high'))).toBe(true)
  expect(lots.every(l => l.holdReason?.includes('re-tested, passed'))).toBe(true)
})

test('GET /production/held lists held (not discarded) groups', async () => {
  const orgId = 'test-held-org3'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'maize', { flourKg: 150, plannedForDay: day })
  await seedProductionLot(orgId, 'bajra', { flourKg: 90, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'maize', day, reason: 'moisture' })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'bajra', day, reason: 'colour' })
  await qm(orgId).post('/api/production/held/discard').send({ variety: 'bajra', day, note: 'discard it' })

  const res = await qm(orgId).get(`/api/production/held?day=${day}`)
  expect(res.status).toBe(200)
  const byVariety = Object.fromEntries(res.body.map((g: any) => [g.variety, g]))
  expect(byVariety['maize']).toMatchObject({ variety: 'maize', day, lotCount: 1, totalKg: 150, holdReason: 'moisture' })
  expect(byVariety['bajra']).toBeUndefined() // discarded (reversedAt set) — dropped off the held list
})

test('POST /production/held/release and /held/discard require a non-empty note', async () => {
  const orgId = 'test-held-org4'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'jowar', { flourKg: 100, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'jowar', day, reason: 'x' })

  const missingRelease = await qm(orgId).post('/api/production/held/release').send({ variety: 'jowar', day })
  expect(missingRelease.status).toBe(400)

  const blankRelease = await qm(orgId).post('/api/production/held/release').send({ variety: 'jowar', day, note: '   ' })
  expect(blankRelease.status).toBe(400)

  const missingDiscard = await qm(orgId).post('/api/production/held/discard').send({ variety: 'jowar', day })
  expect(missingDiscard.status).toBe(400)

  const blankDiscard = await qm(orgId).post('/api/production/held/discard').send({ variety: 'jowar', day, note: '' })
  expect(blankDiscard.status).toBe(400)

  const lots = await SubLot.find({ orgId, variety: 'jowar' }).lean()
  expect(lots.every(l => l.status === 'held')).toBe(true) // neither rejected attempt touched the lot
})

// Injection guard: aggregation expressions treat a bare string starting with `$` as a FIELD-PATH
// reference, not literal text. An unwrapped `$concat` would silently null out the whole holdReason (or
// leak an unrelated field's value) for a note like "$500 rejected — QM call" — this is the exact class
// the `{ $literal: ... }` wrap in services/production.ts guards against.
test('POST /production/held/release treats a $-prefixed note as literal text, not a field path', async () => {
  const orgId = 'test-held-org6'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'chana', { flourKg: 100, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'chana', day, reason: 'moisture flagged' })

  const note = '$500 rejected — QM call'
  const res = await qm(orgId).post('/api/production/held/release').send({ variety: 'chana', day, note })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'chana' }).lean()
  expect(lots.every(l => l.status === 'released' && l.qcPassed === true)).toBe(true)
  expect(lots.every(l => l.holdReason?.includes(note))).toBe(true)
  expect(lots.every(l => l.holdReason?.includes('moisture flagged'))).toBe(true)
})

test('POST /production/held/discard treats a $-prefixed note as literal text, not a field path', async () => {
  const orgId = 'test-held-org7'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'oats2', { flourKg: 100, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'oats2', day, reason: 'colour off' })

  const note = '$500 rejected — QM call'
  const res = await qm(orgId).post('/api/production/held/discard').send({ variety: 'oats2', day, note })
  expect(res.status).toBe(200)

  const lots = await SubLot.find({ orgId, variety: 'oats2' }).lean()
  expect(lots.every(l => l.reversedAt instanceof Date)).toBe(true)
  expect(lots.every(l => l.holdReason?.includes(note))).toBe(true)
  expect(lots.every(l => l.holdReason?.includes('colour off'))).toBe(true)
})

test('POST /production/held/release and /held/discard are role-gated to quality_manager', async () => {
  const orgId = 'test-held-org5'
  const day = '2026-08-11'
  await seedProductionLot(orgId, 'wheat', { flourKg: 100, plannedForDay: day })
  await qm(orgId).post('/api/production/qc/hold').send({ variety: 'wheat', day, reason: 'x' })

  const release = await as({ roles: ['siever'], orgId }).post('/api/production/held/release')
    .send({ variety: 'wheat', day, note: 'ok' })
  expect(release.status).toBe(403)

  const discard = await as({ roles: ['siever'], orgId }).post('/api/production/held/discard')
    .send({ variety: 'wheat', day, note: 'ok' })
  expect(discard.status).toBe(403)

  const getHeld = await as({ roles: ['siever'], orgId }).get('/api/production/held')
  expect(getHeld.status).toBe(403)
})
