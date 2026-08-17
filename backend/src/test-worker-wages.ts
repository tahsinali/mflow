import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import mongoose from 'mongoose'
import { wageForMonth, sumWagePool } from './services/wages'

let orgId: string
let ravi: any
let sita: any
const pm = () => as({ roles: ['plant_manager'], orgId })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg()
  ravi = await makeUser(orgId, { displayName: 'Ravi' })
  sita = await makeUser(orgId, { displayName: 'Sita' })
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

test('inactive wage excluded from pool; other org excluded', async () => {
  const r = await setWage(ravi.firebaseUid, 18000, '2026-08')
  await pm().patch(`/api/reports/wages/${r.body._id}`).send({ active: false })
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

test('negative monthlyWage rejected on POST and PATCH; pool unchanged', async () => {
  expect((await setWage(ravi.firebaseUid, -1, '2026-08')).status).toBe(400)
  const r = await setWage(ravi.firebaseUid, 18000, '2026-08')
  const patchRes = await pm().patch(`/api/reports/wages/${r.body._id}`).send({ monthlyWage: -18000 })
  expect(patchRes.status).not.toBe(200)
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

test('PATCH rejects a monthlyWage correction on a daily row, and a dailyRate correction on a monthly one', async () => {
  const dev = await makeUser(orgId, { displayName: 'Daily Dev', wageType: 'daily' })
  const dailyRow = await setDailyWage(dev.firebaseUid, 500, '2026-08')
  const wrongOnDaily = await pm().patch(`/api/reports/wages/${dailyRow.body._id}`).send({ monthlyWage: 20000 })
  expect(wrongOnDaily.status).toBe(400)
  expect(wrongOnDaily.body.error).toBe('wages_invalid')
  // Rejected — nothing was written.
  expect((await mongoose.connection.collection('workerwages').findOne({ orgId, userId: dev.firebaseUid }))?.dailyRate).toBe(500)

  const monthlyRow = await setWage(ravi.firebaseUid, 18000, '2026-08')
  const wrongOnMonthly = await pm().patch(`/api/reports/wages/${monthlyRow.body._id}`).send({ dailyRate: 500 })
  expect(wrongOnMonthly.status).toBe(400)
  expect(wrongOnMonthly.body.error).toBe('wages_invalid')
})

// The bug this guards: a worker's wageType can change (Employees page, Phase 2/4) after their
// WorkerWage row was created. PATCH must not let a correction under the NEW type leave the OLD
// type's rate still sitting on the row — a monthly-priced payslip must never freeze a leftover
// dailyRate (services/payroll.ts computeMonth gates the freeze by `type`, but the ROW itself must
// stay clean too, since it's what every future month's resolution reads from).
test('PATCH clears the opposite rate field when the worker`s wageType has since changed', async () => {
  const flip = await makeUser(orgId, { displayName: 'Flip', wageType: 'daily' })
  const created = await setDailyWage(flip.firebaseUid, 500, '2026-08')
  expect(created.body.dailyRate).toBe(500)

  // Flipped to monthly on the Employees page (Phase 2 UI, not exercised here) — then this row is
  // corrected under the new type.
  await mongoose.connection.collection('users').updateOne(
    { firebaseUid: flip.firebaseUid }, { $set: { wageType: 'monthly' } },
  )
  const patched = await pm().patch(`/api/reports/wages/${created.body._id}`).send({ monthlyWage: 20000 })
  expect(patched.status).toBe(200)
  expect(patched.body.monthlyWage).toBe(20000)
  expect(patched.body.dailyRate == null).toBe(true)

  const doc = await mongoose.connection.collection('workerwages')
    .findOne({ _id: new mongoose.Types.ObjectId(created.body._id) })
  expect(doc?.monthlyWage).toBe(20000)
  expect(doc?.dailyRate).toBeUndefined()   // the stale daily rate was cleared, not left stacked
})
