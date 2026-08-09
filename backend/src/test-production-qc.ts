import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import SubLot from './models/SubLot'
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

test('POST /production/qc/release and /qc/hold are role-gated to quality_manager', async () => {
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

test('GET /production/qc-queue lists pending groups with correct lotCount/totalKg', async () => {
  const orgId = 'test-qc-org6'
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })
  await seedProductionLot(orgId, 'sharbati', { flourKg: 480, plannedForDay: day })
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  // A released lot must not show up in the pending queue.
  const released = await seedProductionLot(orgId, 'maize', { flourKg: 100, plannedForDay: day })
  await SubLot.findByIdAndUpdate(released._id, { status: 'released', qcPassed: true })

  const res = await qm(orgId).get(`/api/production/qc-queue?day=${day}`)
  expect(res.status).toBe(200)
  const byVariety = Object.fromEntries(res.body.map((g: any) => [g.variety, g]))
  expect(byVariety['sharbati']).toMatchObject({ variety: 'sharbati', day, lotCount: 2, totalKg: 980 })
  expect(byVariety['ragi']).toMatchObject({ variety: 'ragi', day, lotCount: 1, totalKg: 300 })
  expect(byVariety['maize']).toBeUndefined()
})

test('GET /production/qc-queue is role-gated to quality_manager', async () => {
  const orgId = 'test-qc-org7'
  const res = await as({ roles: ['siever'], orgId }).get('/api/production/qc-queue?day=2026-08-09')
  expect(res.status).toBe(403)
})
