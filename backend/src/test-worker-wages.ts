import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import mongoose from 'mongoose'
import { wageForMonth, sumWagePool } from './services/wages'
import { calendarSettings, workingDaysInMonth } from './services/attendanceCalendar'
import WorkerWage from './models/WorkerWage'

let orgId: string
let ravi: any
let sita: any
const pm = () => as({ roles: ['plant_manager'], orgId })

// The employment pivot (Phase 1/4): the wage pick-list and copy-last-month both resolve the
// roster off `User.joinedOn`/`leftOn`, not `isActive`. Every worker made here needs a `joinedOn`
// or they simply don't exist for those routes — exactly the prod footgun the pivot fixes.
const JOINED = new Date('2026-01-01')

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  ravi = await makeUser(orgId, { displayName: 'Ravi', joinedOn: JOINED })
  sita = await makeUser(orgId, { displayName: 'Sita', joinedOn: JOINED })
})

const setWage = (userId: string, monthlyWage: number, effectiveMonth: string, dailyHours = 8) =>
  pm().post('/api/reports/wages').send({ userId, monthlyWage, effectiveMonth, dailyHours })

const setDailyWage = (userId: string, dailyRate: number, effectiveMonth: string, dailyHours = 8) =>
  pm().post('/api/reports/wages').send({ userId, dailyRate, effectiveMonth, dailyHours })

test('wages are money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/wages?month=2026-08'))
  expectDenied(await as({ roles: ['packer'], orgId }).post('/api/reports/wages').send({ userId: ravi.firebaseUid, monthlyWage: 100, effectiveMonth: '2026-08' }))
  expectDenied(await as({ roles: ['ops_manager'], orgId }).get('/api/reports/wages/workers'))
})

test('create + list wages returns rows and pool total', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  await setWage(sita.firebaseUid, 16000, '2026-08')
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.wages).toHaveLength(2)
  expect(res.body.pool).toBe(34000)
  expect(res.body.wages.every((w: any) => w.inherited === false)).toBe(true)
})

// The bug that motivated rekeying: the old lookup matched effectiveMonth EXACTLY, so a wage set in
// June contributed nothing to July and the mill's labour cost silently went to zero.
test('a wage set in an earlier month carries forward', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06')
  const july = await pm().get('/api/reports/wages?month=2026-07')
  expect(july.body.pool).toBe(18000)
  expect(july.body.wages[0].inherited).toBe(true)
  expect(july.body.wages[0].effectiveMonth).toBe('2026-06')
  expect(await sumWagePool(orgId, '2026-12')).toBe(18000)
})

test('a later row supersedes an earlier one from its month onward', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06')
  await setWage(ravi.firebaseUid, 20000, '2026-08')
  expect(await sumWagePool(orgId, '2026-07')).toBe(18000)   // raise has not landed yet
  expect(await sumWagePool(orgId, '2026-08')).toBe(20000)
  expect(await sumWagePool(orgId, '2026-09')).toBe(20000)
})

test('a month before any wage row resolves to nothing', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06')
  expect(await sumWagePool(orgId, '2026-05')).toBe(0)
})

test('re-posting the same worker+month corrects that row rather than duplicating', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  await setWage(ravi.firebaseUid, 19000, '2026-08')
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.body.wages).toHaveLength(1)
  expect(res.body.pool).toBe(19000)
})

test('a wage set in another org is excluded from this org\'s pool', async () => {
  const other = await makeOrg()
  const otherUser = await makeUser(other, { displayName: 'Z' })
  await as({ roles: ['plant_manager'], orgId: other }).post('/api/reports/wages')
    .send({ userId: otherUser.firebaseUid, monthlyWage: 999, effectiveMonth: '2026-08' })
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.body.pool).toBe(0)
})

test('a uid from another org cannot be given a wage here', async () => {
  const other = await makeOrg()
  const outsider = await makeUser(other, { displayName: 'Outsider' })
  const res = await setWage(outsider.firebaseUid, 50000, '2026-08')
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('unknown_worker')
})

test('bad effectiveMonth rejected on POST', async () => {
  const res = await setWage(ravi.firebaseUid, 18000, '2026-13')
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('wages_invalid')
  const listRes = await pm().get('/api/reports/wages?month=2026-13')
  expect(listRes.body.wages).toHaveLength(0)
})

test('negative monthlyWage rejected on POST; pool unchanged and the existing row unhurt', async () => {
  expect((await setWage(ravi.firebaseUid, -1, '2026-08')).status).toBe(400)
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  // Re-POSTing the same (worker, month) with a negative value is rejected before it upserts —
  // the earlier positive row must not be clobbered by a failed correction attempt.
  expect((await setWage(ravi.firebaseUid, -18000, '2026-08')).status).toBe(400)
  const listRes = await pm().get('/api/reports/wages?month=2026-08')
  expect(listRes.body.pool).toBe(18000)
  expect(listRes.body.wages[0].monthlyWage).toBe(18000)
})

// dailyHours is the denominator of the overtime hourly rate, so an out-of-range value would
// silently misprice OT rather than fail loudly.
test('dailyHours defaults to 8 and rejects out-of-range values', async () => {
  const r = await pm().post('/api/reports/wages').send({ userId: ravi.firebaseUid, monthlyWage: 18000, effectiveMonth: '2026-08' })
  expect(r.body.dailyHours).toBe(8)
  expect((await setWage(sita.firebaseUid, 18000, '2026-08', 0)).status).toBe(400)
  expect((await setWage(sita.firebaseUid, 18000, '2026-08', 25)).status).toBe(400)
  const ok = await setWage(sita.firebaseUid, 18000, '2026-08', 9.5)
  expect(ok.body.dailyHours).toBe(9.5)
})

test('wageForMonth carries dailyHours forward with the rate', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06', 10)
  const w = (await wageForMonth(orgId, '2026-09')).get(ravi.firebaseUid)
  expect(w?.monthlyWage).toBe(18000)
  expect(w?.dailyHours).toBe(10)
})

// The pool is a COST figure; the payroll map is a PAYABILITY figure. A wage row that hasn't been
// linked to an MFlow account yet still costs the mill money every month — dropping it from the pool
// would understate labour cost and make the MIS line depend on how far account creation has got.
test('an unmigrated wage row counts toward the pool but not toward payroll', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  // A legacy row as it exists before migrate-worker-wages-to-users.ts runs: name, no userId.
  await mongoose.connection.collection('workerwages').insertOne({
    orgId, workerName: 'Bharath', monthlyWage: 5000, effectiveMonth: '2026-08',
    active: true, isTest: false, createdBy: 'legacy',
  })

  expect(await sumWagePool(orgId, '2026-08')).toBe(23000)          // cost includes Bharath
  const payroll = await wageForMonth(orgId, '2026-08')
  expect(payroll.size).toBe(1)                                      // payroll cannot pay him yet
  expect(payroll.has(ravi.firebaseUid)).toBe(true)
})

test('an unmigrated row is counted once, not once per month it carries forward', async () => {
  await mongoose.connection.collection('workerwages').insertMany([
    { orgId, workerName: 'Bharath', monthlyWage: 5000, effectiveMonth: '2026-06', active: true, isTest: false, createdBy: 'l' },
    { orgId, workerName: 'Bharath', monthlyWage: 6000, effectiveMonth: '2026-07', active: true, isTest: false, createdBy: 'l' },
  ])
  // Latest row at or before the month wins — the same rule as for user-keyed rows.
  expect(await sumWagePool(orgId, '2026-06')).toBe(5000)
  expect(await sumWagePool(orgId, '2026-08')).toBe(6000)
})

// ── final-review fix: the "Active labour pool" total must be daily-aware, and `active` retired ──

// C2: previously `GET /` summed only `monthlyWage`, so a daily worker contributed ₹0 to the pool
// shown on this exact page even though their rate was just entered here. Now it reuses the same
// daily-aware pricing as MIS's `sumWagePool` (dailyRate × workingDaysInMonth for a daily worker).
test('the Wages-page pool includes a daily worker`s dailyRate × workingDays contribution', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily Dave', wageType: 'daily', joinedOn: JOINED })
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  await setDailyWage(daily.firebaseUid, 500, '2026-08')

  const cal = await calendarSettings(orgId)
  const workingDays = workingDaysInMonth(cal, '2026-08')
  const expectedPool = 18000 + 500 * workingDays

  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.pool).toBe(expectedPool)
  // Same number the MIS pool reads — one formula, not a third copy of it.
  expect(await sumWagePool(orgId, '2026-08')).toBe(expectedPool)
})

// I1: Phase 4 removed the deactivate/activate route+UI entirely, so `active: false` is now a state
// that can never be written or cleared through the app — only a relic on rows from before that
// removal. `computeMonth` (the actual payout) has never read `active` and pays such a worker in
// full; this estimate/pool must no longer disagree with that by silently excluding them.
test('a WorkerWage row with active:false is no longer excluded from the pool', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  await WorkerWage.updateOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: '2026-08' }, { $set: { active: false } })

  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.pool).toBe(18000)                    // counted despite active:false
  expect(await sumWagePool(orgId, '2026-08')).toBe(18000)
})

test('workers pick-list flags who has no wage on file', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-08')
  const res = await pm().get('/api/reports/wages/workers')
  expect(res.status).toBe(200)
  const byName = Object.fromEntries(res.body.workers.map((w: any) => [w.name, w.hasWage]))
  expect(byName['Ravi']).toBe(true)
  expect(byName['Sita']).toBe(false)
})

// ── daily wageType: route-level validation (Phase 3) ─────────────────────────
// Which rate field a row may carry is chosen by the WORKER's User.wageType, not by whichever field
// the caller happens to send — this is the one part of Phase 3 that runs on operator input.

test('POST rejects a daily worker`s row missing dailyRate, and rejects monthlyWage for one', async () => {
  const dev = await makeUser(orgId, { displayName: 'Daily Dev', wageType: 'daily' })

  const missing = await pm().post('/api/reports/wages').send({ userId: dev.firebaseUid, effectiveMonth: '2026-08' })
  expect(missing.status).toBe(400)
  expect(missing.body.error).toBe('wages_invalid')

  // Sending the wrong field entirely (monthlyWage for a daily worker) is rejected the same way —
  // the field is chosen by wageType, not by what the caller happened to populate.
  const wrongField = await pm().post('/api/reports/wages')
    .send({ userId: dev.firebaseUid, monthlyWage: 500, effectiveMonth: '2026-08' })
  expect(wrongField.status).toBe(400)
  expect(wrongField.body.error).toBe('wages_invalid')
})

test('POST clears the opposite rate field — a daily worker`s row never carries a stray monthlyWage', async () => {
  const dev = await makeUser(orgId, { displayName: 'Daily Dev', wageType: 'daily' })
  const res = await setDailyWage(dev.firebaseUid, 500, '2026-08')
  expect(res.status).toBe(201)
  expect(res.body.dailyRate).toBe(500)
  expect(res.body.monthlyWage == null).toBe(true)

  // Not just the API response shape — the stored document itself has no stray monthlyWage.
  const doc = await mongoose.connection.collection('workerwages').findOne({ orgId, userId: dev.firebaseUid })
  expect(doc?.dailyRate).toBe(500)
  expect(doc?.monthlyWage).toBeUndefined()
})

// ── Phase 4: rate book simplified — no deactivate, no history-rewriting edit, copy-last-month ──

test('the deactivate route is gone — PATCH /:id no longer exists', async () => {
  const r = await setWage(ravi.firebaseUid, 18000, '2026-08')
  const res = await pm().patch(`/api/reports/wages/${r.body._id}`).send({ active: false })
  expect(res.status).toBe(404)
  // And the row is genuinely untouched — active still defaults true.
  const list = await pm().get('/api/reports/wages?month=2026-08')
  expect(list.body.wages[0].active).toBe(true)
})

test('an edit writes an effective-this-month row and never mutates a prior row', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06')          // June: the only row so far
  await setWage(ravi.firebaseUid, 21000, '2026-08')          // "editing" the August (inherited) view

  const june = await mongoose.connection.collection('workerwages')
    .findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: '2026-06' })
  expect(june?.monthlyWage).toBe(18000)                       // untouched by the August edit

  const august = await pm().get('/api/reports/wages?month=2026-08')
  expect(august.body.wages[0].monthlyWage).toBe(21000)
  expect(august.body.wages[0].inherited).toBe(false)          // August now has its OWN row
  expect(august.body.wages[0].effectiveMonth).toBe('2026-08')

  // July sits between the two rows and still resolves to the original June rate — the edit did
  // not retroactively change what July (already "paid") looks like either.
  expect(await sumWagePool(orgId, '2026-07')).toBe(18000)
})

// ── copy-last-month ─────────────────────────────────────────────────────────────────────────

test('copy-last-month fills in only workers missing a row for the viewed month', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-07')           // Ravi: nothing for August yet
  await setWage(sita.firebaseUid, 16000, '2026-08')            // Sita: already has an August row

  const res = await pm().post('/api/reports/wages/copy-last-month?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.copied).toBe(1)                              // only Ravi was missing

  const list = await pm().get('/api/reports/wages?month=2026-08')
  const raviRow = list.body.wages.find((w: any) => w.userId === ravi.firebaseUid)
  expect(raviRow.monthlyWage).toBe(18000)
  expect(raviRow.inherited).toBe(false)                        // a real August row now exists
  expect(raviRow.effectiveMonth).toBe('2026-08')
  const sitaRow = list.body.wages.find((w: any) => w.userId === sita.firebaseUid)
  expect(sitaRow.monthlyWage).toBe(16000)                      // Sita's own row is untouched
})

test('copy-last-month is idempotent on a second run', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-07')
  const first = await pm().post('/api/reports/wages/copy-last-month?month=2026-08')
  expect(first.body.copied).toBe(1)
  const second = await pm().post('/api/reports/wages/copy-last-month?month=2026-08')
  expect(second.body.copied).toBe(0)                           // already has an August row now
  const list = await pm().get('/api/reports/wages?month=2026-08')
  expect(list.body.wages).toHaveLength(1)                      // not duplicated
})

test('copy-last-month skips a departed worker', async () => {
  await setWage(ravi.firebaseUid, 18000, '2026-06')
  await mongoose.connection.collection('users').updateOne(
    { firebaseUid: ravi.firebaseUid }, { $set: { leftOn: new Date('2026-07-15') } },
  )
  const res = await pm().post('/api/reports/wages/copy-last-month?month=2026-08')
  expect(res.body.copied).toBe(0)
  const augustRow = await mongoose.connection.collection('workerwages')
    .findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: '2026-08' })
  expect(augustRow).toBeNull()                                 // nothing stamped for August
})

test('copy-last-month copies forward whatever field the prior row actually had, even if wageType has since changed', async () => {
  const dev = await makeUser(orgId, { displayName: 'Daily Dev', wageType: 'daily', joinedOn: JOINED })
  await setDailyWage(dev.firebaseUid, 500, '2026-07')
  // Flipped to monthly on the Employees page since — the July row is still a dailyRate row.
  await mongoose.connection.collection('users').updateOne({ firebaseUid: dev.firebaseUid }, { $set: { wageType: 'monthly' } })

  const res = await pm().post('/api/reports/wages/copy-last-month?month=2026-08')
  expect(res.body.copied).toBe(1)                              // ravi/sita have no prior rate to copy

  const doc = await mongoose.connection.collection('workerwages')
    .findOne({ orgId, userId: dev.firebaseUid, effectiveMonth: '2026-08' })
  expect(doc?.dailyRate).toBe(500)                              // literal carry-forward, not reconciled
  expect(doc?.monthlyWage).toBeUndefined()
})

test('copy-last-month is money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).post('/api/reports/wages/copy-last-month?month=2026-08'))
})
