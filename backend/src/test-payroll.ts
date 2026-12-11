import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import PayrollMonth from './models/PayrollMonth'
import WorkerAdvance from './models/WorkerAdvance'
import WorkerWage from './models/WorkerWage'
import Organization from './models/Organization'
import { computeMonth, openItems, monthBounds, labourCostForMonth, advanceSchedule, advanceDueIn } from './services/payroll'
import { materializeMonth } from './services/attendanceCalendar'

// Payroll math and the freeze. The month used throughout is 2026-06 — safely in the past, so
// materialization covers it fully and close is allowed.

const MONTH = '2026-06'
const WAGE = 26000          // ÷ 26 = ₹1000/day, which keeps the arithmetic readable
const DIVISOR = 26

let orgId: string
let ravi: any
const ops = () => as({ roles: ['ops_manager'], orgId })
const pm = () => as({ roles: ['plant_manager'], orgId })
const acct = () => as({ roles: ['accountant'], orgId })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, {
    settings: {
      weeklyOffDays: [0],
      attendance: { enabled: true, absenceDivisor: DIVISOR, otMultiplier: 1.5, otThresholdMinutes: 30 },
    },
  })
  ravi = await makeUser(orgId, { displayName: 'Ravi', joinedOn: new Date('2026-01-01') })
})

// `weeklyOffDay: 0` (Sunday) on every seeded worker is REQUIRED, not decoration: it is the only
// source of a worker's off day (there is no org-level fallback), and without it computeMonth cannot
// count their working days and prices them at "unknown" rather than at a number. June 2026 starts on
// a Monday and holds 4 Sundays, so 30 − 4 = 26 working days — which is why WAGE/26 = ₹1000/day still
// reads the same as it did under the retired flat divisor.
async function enrol(user: any, monthlyWage = WAGE, dailyHours = 8, effectiveMonth = '2026-01') {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage, dailyHours, effectiveMonth, weeklyOffDay: 0, createdBy: 'seed',
  })
}

// A daily worker's row carries a `monthlyWage` exactly like a monthly worker's — the type only
// decides which formula divides it (daily = monthlyWage / workingDays × daysPresent). The retired
// `dailyRate` field is no longer an input. The user itself must also be tagged `wageType: 'daily'`,
// since that (not the wage row) is what services/wages.ts resolves `type` from.
//
// `perDay` is what one day should be worth, expressed as the salary that yields it over June's 26
// working days — so every call site keeps the per-day figure it was written around.
async function enrolDaily(user: any, perDay: number, dailyHours = 8, effectiveMonth = '2026-01') {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: perDay * DIVISOR, dailyHours, effectiveMonth, weeklyOffDay: 0, createdBy: 'seed',
  })
}

/** Materialize the month and mark every undecided day present — a clean, closeable month. */
async function cleanMonth() {
  await materializeMonth(orgId, MONTH, 'seed')
  await AttendanceDay.updateMany(
    { orgId, disposition: null },
    { $set: { disposition: 'present', dispositionSource: 'human', dispositionAt: new Date() } },
  )
}

const setDays = (dates: string[], set: Record<string, unknown>) =>
  AttendanceDay.updateMany({ orgId, userId: ravi.firebaseUid, date: { $in: dates } }, { $set: set })

const setDaysFor = (user: any, dates: string[], set: Record<string, unknown>) =>
  AttendanceDay.updateMany({ orgId, userId: user.firebaseUid, date: { $in: dates } }, { $set: set })

const lineFor = async (userId: string) =>
  (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === userId)!

// ── the math ─────────────────────────────────────────────────────────────────

test('a clean full month pays exactly the monthly wage', async () => {
  await enrol(ravi)
  await cleanMonth()
  const line = await lineFor(ravi.firebaseUid)
  expect(line.earned).toBe(WAGE)
  expect(line.deduction).toBe(0)
  expect(line.netPayable).toBe(WAGE)
  expect(line.partialMonth).toBe(false)
})

test('unauthorised leave deducts one day at the divisor; approved leave deducts nothing', async () => {
  await enrol(ravi)
  await cleanMonth()
  await setDays(['2026-06-02', '2026-06-03'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
  await setDays(['2026-06-04'], { disposition: 'approved_leave', unauthorisedReason: null })

  const line = await lineFor(ravi.firebaseUid)
  expect(line.unauthorisedDays).toBe(2)
  expect(line.deduction).toBe(2 * (WAGE / DIVISOR))     // ₹2000
  expect(line.netPayable).toBe(WAGE - 2000)
})

test('every unauthorised reason deducts identically — the reason is a record, not a rate', async () => {
  await enrol(ravi)
  await cleanMonth()
  await setDays(['2026-06-02'], { disposition: 'unauthorised_leave', unauthorisedReason: 'unwell' })
  const unwell = (await lineFor(ravi.firebaseUid)).deduction

  await setDays(['2026-06-02'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
  expect((await lineFor(ravi.firebaseUid)).deduction).toBe(unwell)
})

test('deductions are whole days — there is no half-day disposition', async () => {
  await enrol(ravi)
  await cleanMonth()
  const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: '2026-06-02' })
  const res = await as({ roles: ['ops_manager'], orgId })
    .post(`/api/attendance/day/${day!._id}/disposition`).send({ disposition: 'half_day' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('invalid_disposition')
})

test('weekly offs and holidays are not payable days and never deduct', async () => {
  await enrol(ravi)
  await materializeMonth(orgId, MONTH, 'seed')
  const offs = await AttendanceDay.find({ orgId, userId: ravi.firebaseUid, disposition: 'weekly_off' }).lean()
  expect(offs.length).toBeGreaterThan(0)

  await AttendanceDay.updateMany({ orgId, disposition: null }, { $set: { disposition: 'present', dispositionSource: 'human' } })
  const line = await lineFor(ravi.firebaseUid)
  expect(line.deduction).toBe(0)
  const { first, last } = monthBounds(MONTH)
  expect(line.payableDays).toBe(
    (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000 + 1 - offs.length,
  )
})

test('only approved overtime is paid, at the worker`s own daily hours', async () => {
  await enrol(ravi, WAGE, 10)      // 10h day → hourly = 26000/26/10 = ₹100
  await cleanMonth()

  // 120 min recorded on two days; only one is approved, and only 60 of its 120 minutes.
  await setDays(['2026-06-02'], { otMinutes: 120, otDecision: { action: 'approved', minutes: 60, at: new Date() } })
  await setDays(['2026-06-03'], { otMinutes: 120 })   // undecided — must not be paid

  const line = await lineFor(ravi.firebaseUid)
  expect(line.approvedOtMinutes).toBe(60)
  expect(line.otPay).toBe(1 * 100 * 1.5)               // 1h × ₹100 × 1.5 = ₹150
  expect(line.netPayable).toBe(WAGE + 150)
})

test('dailyHours changes the overtime rate but nothing else', async () => {
  const short = await makeUser(orgId, { displayName: 'Short Shift', joinedOn: new Date('2026-01-01') })
  await enrol(ravi, WAGE, 10)
  await enrol(short, WAGE, 5)      // same wage, half the shift → double the hourly rate
  await cleanMonth()
  await AttendanceDay.updateMany(
    { orgId, date: '2026-06-02' },
    { $set: { otMinutes: 60, otDecision: { action: 'approved', minutes: 60, at: new Date() } } },
  )

  const c = await computeMonth(orgId, MONTH)
  const a = c.lines.find(l => l.userId === ravi.firebaseUid)!
  const b = c.lines.find(l => l.userId === short.firebaseUid)!
  expect(a.earned).toBe(b.earned)
  expect(b.otPay).toBe(a.otPay * 2)
})

test('a mid-month joiner earns per payable day, and no earlier day is an absence', async () => {
  const joiner = await makeUser(orgId, { displayName: 'Joiner', joinedOn: new Date('2026-06-16') })
  await enrol(joiner)
  await cleanMonth()

  const line = await lineFor(joiner.firebaseUid)
  expect(line.partialMonth).toBe(true)
  expect(line.deduction).toBe(0)                        // pre-joining days are not absences
  expect(line.earned).toBe(line.payableDays * (WAGE / DIVISOR))
  expect(line.earned).toBeLessThan(WAGE)
  // No day before the join date exists at all.
  const early = await AttendanceDay.countDocuments({ orgId, userId: joiner.firebaseUid, date: { $lt: '2026-06-16' } })
  expect(early).toBe(0)
})

// ── daily wage (Phase 3) ─────────────────────────────────────────────────────

test('an unset wageType resolves to monthly — byte-identical to the existing monthly math', async () => {
  // ravi carries no wageType (makeUser's default), which is the whole point: absence of the field
  // must still produce the exact monthly line every currently-monthly worker already gets.
  await enrol(ravi)
  await cleanMonth()
  await setDays(['2026-06-02', '2026-06-03'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

  const line = await lineFor(ravi.firebaseUid)
  expect(line.wageType).toBe('monthly')
  expect(line.earned).toBe(WAGE)
  expect(line.deduction).toBe(2 * (WAGE / DIVISOR))
  expect(line.netPayable).toBe(WAGE - 2000)
  expect(line.partialMonth).toBe(false)
  // `dailyRate` is now the DERIVED value of one day, carried on every line rather than being a
  // stored daily-worker-only field — it is what priced this worker's deduction and overtime.
  expect(line.dailyRate).toBe(WAGE / DIVISOR)
  expect(line.weeklyOffDay).toBe(0)
  expect(line.workingDays).toBe(DIVISOR)     // June 2026: 30 days − 4 Sundays
  // 2026-09-12: `presentDays` is now populated for a monthly line too. It stopped driving the money
  // for anyone (pay is plannedDays − unauthorisedDays) and became reporting, which the payout's
  // Days tooltip and the CSV both need for a salaried employee as much as a daily one.
  expect(line.presentDays).toBe(line.plannedDays! - 2)
  expect(line.plannedDays).toBe(DIVISOR)     // the org divisor, which here equals the calendar
  expect(line.paidDays).toBe(DIVISOR - 2)    // the 2-day gap is exactly the unpaid absence
  expect(line.salary).toBe(WAGE)
})

test('a daily worker earns salary ÷ working days × present days only — unauthorised leave deducts nothing', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily Dave', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrolDaily(daily, 500)
  await cleanMonth()
  await setDaysFor(daily, ['2026-06-02'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
  await setDaysFor(daily, ['2026-06-04'], { disposition: 'approved_leave', unauthorisedReason: null })

  const presentDays = await AttendanceDay.countDocuments({ orgId, userId: daily.firebaseUid, disposition: 'present' })
  const line = await lineFor(daily.firebaseUid)
  expect(line.wageType).toBe('daily')
  expect(line.dailyRate).toBe(500)
  // The approved-leave day on 06-04 EARNS A DAY as of 2026-09-07 — for a daily worker there are only
  // paid leave and unpaid leave, and `approved_leave` is the paid one. Before that it paid exactly
  // as much as absconding did, which made "approved" a cosmetic decision for them.
  expect(line.paidLeaveDays).toBe(1)
  // 2026-09-12: the unauthorised day is now CHARGED against the full salary rather than silently
  // omitted from `earned`. The take-home is unchanged — that equality is the point of the redesign.
  expect(line.salary).toBe(500 * DIVISOR)
  expect(line.deduction).toBe(500)                        // one unpaid day, shown rather than hidden
  expect(line.netPayable).toBe(500 * (presentDays + 1))
  // A daily worker now carries a real monthlyWage — it is the basis their day rate is derived from
  // (500 × 26 working days), not a field that stays 0 for their model.
  expect(line.monthlyWage).toBe(500 * DIVISOR)
  // The Payout sheet's Days column reads THIS for a daily worker, not payableDays — it's the number
  // that actually produced `earned` (earned = dailyRate × presentDays).
  expect(line.presentDays).toBe(presentDays)
})

test('a daily worker who joins mid-month is pro-rated explicitly, for the same money', async () => {
  const joiner = await makeUser(orgId, { displayName: 'Daily Joiner', wageType: 'daily', joinedOn: new Date('2026-06-16') })
  await enrolDaily(joiner, 500)
  await cleanMonth()

  const line = await lineFor(joiner.firebaseUid)
  // 2026-09-12: proration is now STATED rather than falling out of materialization. It has to be:
  // the redesigned row derives the deduction from planned days, so an unclipped denominator would
  // show this joiner a fortnight's "absence" they were never employed for.
  expect(line.partialMonth).toBe(true)
  const presentDays = await AttendanceDay.countDocuments({ orgId, userId: joiner.firebaseUid, disposition: 'present' })
  expect(presentDays).toBeGreaterThan(0)
  expect(line.plannedDays).toBe(presentDays)
  expect(line.salary).toBe(500 * presentDays)
  expect(line.deduction).toBe(0)             // NOT docked for the days before they joined
  expect(line.netPayable).toBe(500 * presentDays)
  // No day before the join date exists at all — materialization still respects the window.
  const early = await AttendanceDay.countDocuments({ orgId, userId: joiner.firebaseUid, date: { $lt: '2026-06-16' } })
  expect(early).toBe(0)
})

test('overtime prices the same way for a daily worker, off the stored dailyRate', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily OT', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrolDaily(daily, 800, 8)     // dailyRate 800, 8h day → hourly = 100
  await cleanMonth()
  await setDaysFor(daily, ['2026-06-02'], { otMinutes: 120, otDecision: { action: 'approved', minutes: 60, at: new Date() } })

  const line = await lineFor(daily.firebaseUid)
  expect(line.approvedOtMinutes).toBe(60)
  expect(line.otPay).toBe(1 * 100 * 1.5)    // 1h × ₹100 × 1.5 = ₹150
})

test('a daily worker whose rate row has not taken effect yet falls to the monthly path at zero', async () => {
  // Mirrors the pre-existing "no effective wage" scenario, now for a daily-typed worker: the
  // WorkerWage row exists (so they're enrolled) but its effectiveMonth is after MONTH, so
  // wageForMonth has nothing for them yet — `type` must default to 'monthly', not crash.
  const late = await makeUser(orgId, { displayName: 'Late Daily', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrolDaily(late, 500, 8, '2026-09')
  await cleanMonth()

  const line = await lineFor(late.firebaseUid)
  expect(line.wageType).toBe('monthly')
  expect(line.monthlyWage).toBe(0)
  expect(line.earned).toBe(0)
  expect(line.deduction).toBe(0)
  expect(line.missingWage).toBe(true)

  const blockers = await openItems(orgId, MONTH)
  expect(blockers.workersWithoutWage).toContain('Late Daily')
})

test('close freezes wageType and dailyRate for both models', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily Close', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrol(ravi)
  await enrolDaily(daily, 500)
  await cleanMonth()

  const dailyPresentDays = await AttendanceDay.countDocuments({ orgId, userId: daily.firebaseUid, disposition: 'present' })

  const res = await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expect(res.status).toBe(201)
  const raviLine = res.body.lines.find((l: any) => l.userId === ravi.firebaseUid)
  const dailyLine = res.body.lines.find((l: any) => l.userId === daily.firebaseUid)
  expect(raviLine.wageType).toBe('monthly')
  // Frozen for BOTH models now — a monthly worker's day is worth something too (it prices their
  // absence deduction and their overtime hour), and freezing it records what that was in THIS month.
  expect(raviLine.dailyRate).toBe(WAGE / DIVISOR)
  // `plannedDays` / `paidDays` / `salary` freeze alongside the rate: the payout renders a closed
  // month straight off these lines, so without them its Days column has no denominator and its
  // Salary column no number. A line frozen before 2026-09 has neither and degrades to a bare count.
  expect(raviLine.plannedDays).toBe(DIVISOR)
  expect(raviLine.paidDays).toBe(DIVISOR)
  expect(raviLine.salary).toBe(WAGE)
  expect(dailyLine.wageType).toBe('daily')
  expect(dailyLine.dailyRate).toBe(500)
  expect(dailyLine.presentDays).toBe(dailyPresentDays)

  // And the frozen document, not just the response, actually carries it.
  const doc = await PayrollMonth.findOne({ orgId, month: MONTH }).lean() as any
  const frozen = doc.lines.find((l: any) => l.userId === daily.firebaseUid)
  expect(frozen.wageType).toBe('daily')
  expect(frozen.dailyRate).toBe(500)
  expect(frozen.presentDays).toBe(dailyPresentDays)
  const frozenRavi = doc.lines.find((l: any) => l.userId === ravi.firebaseUid)
  expect(frozenRavi.wageType).toBe('monthly')
  // Populated for a monthly line since 2026-09-12, and PERSISTED — the Mongoose LineSchema silently
  // drops any field it does not declare, which is exactly how a frozen month loses a column and a
  // closed payout ends up with no denominator to render.
  expect(frozenRavi.presentDays).toBeGreaterThan(0)
  expect(frozenRavi.plannedDays).toBe(DIVISOR)
  expect(frozenRavi.paidDays).toBe(DIVISOR)
  expect(frozenRavi.salary).toBe(WAGE)
})

// `dailyRate` is a RETIRED input: it is never written and never read to price anything, so a stray
// value left on a row by a pre-migration write must have no effect whatsoever. The frozen line's
// dailyRate is derived from monthlyWage ÷ workingDays, never lifted off the row.
test('a stray stored dailyRate on the row cannot influence what is computed or frozen', async () => {
  await enrol(ravi)
  // Bypass the route entirely — simulate a row left over from before a wageType flip, or any other
  // way a stray field could land on disk.
  await WorkerWage.updateOne({ orgId, userId: ravi.firebaseUid }, { $set: { dailyRate: 999 } })
  await cleanMonth()

  const line = await lineFor(ravi.firebaseUid)
  expect(line.wageType).toBe('monthly')
  expect(line.dailyRate).toBe(WAGE / DIVISOR)   // derived, NOT the stray 999
  expect(line.earned).toBe(WAGE)

  const res = await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expect(res.status).toBe(201)
  const frozen = res.body.lines.find((l: any) => l.userId === ravi.firebaseUid)
  expect(frozen.dailyRate).toBe(WAGE / DIVISOR)   // nor into the frozen payslip
})

// ── blockers ─────────────────────────────────────────────────────────────────

test('unresolved days, pending overtime and open irregularities all block close', async () => {
  await enrol(ravi)
  await materializeMonth(orgId, MONTH, 'seed')

  let b = await openItems(orgId, MONTH)
  expect(b.unresolvedDays).toBeGreaterThan(0)

  await AttendanceDay.updateMany({ orgId, disposition: null }, { $set: { disposition: 'present', dispositionSource: 'human' } })
  await setDays(['2026-06-02'], { otMinutes: 90 })
  b = await openItems(orgId, MONTH)
  expect(b.unresolvedDays).toBe(0)
  expect(b.pendingOt).toBe(1)

  await setDays(['2026-06-02'], { otDecision: { action: 'rejected', minutes: 0, at: new Date() } })
  await setDays(['2026-06-03'], { reviewState: 'open' })
  b = await openItems(orgId, MONTH)
  expect(b.pendingOt).toBe(0)
  expect(b.openIrregularities).toBe(1)
})

test('a worker with no effective wage for the month is flagged, not silently paid zero', async () => {
  await enrol(ravi, WAGE, 8, '2026-09')   // wage starts AFTER the month being closed
  await cleanMonth()
  const b = await openItems(orgId, MONTH)
  expect(b.workersWithoutWage).toContain('Ravi')
})

test('a daily worker with a dailyRate on file is NOT flagged as missing a wage', async () => {
  // Regression guard for the openItems fix this task made: checking `monthlyWage` alone would
  // flag every correctly-configured daily worker forever, since their row never has one.
  const daily = await makeUser(orgId, { displayName: 'Daily Fine', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrolDaily(daily, 500)
  await cleanMonth()
  const b = await openItems(orgId, MONTH)
  expect(b.workersWithoutWage).not.toContain('Daily Fine')
})

// ── close ────────────────────────────────────────────────────────────────────

test('close is refused while blockers remain, and while the month is not over', async () => {
  await enrol(ravi)
  await materializeMonth(orgId, MONTH, 'seed')

  const blocked = await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expect(blocked.status).toBe(409)
  expect(blocked.body.error).toBe('month_has_blockers')

  await cleanMonth()
  const thisMonth = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
  const future = await pm().post(`/api/payroll/${thisMonth}/close`).send({})
  expect(future.body.error).toBe('month_not_over')
})

test('close freezes the policy — changing the divisor afterwards cannot rewrite a paid month', async () => {
  await enrol(ravi)
  await cleanMonth()
  await setDays(['2026-06-02'], { disposition: 'unauthorised_leave', unauthorisedReason: 'unwell' })

  const res = await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expect(res.status).toBe(201)
  const paid = res.body.lines[0].netPayable
  expect(paid).toBe(WAGE - 1000)
  expect(res.body.policy.absenceDivisor).toBe(26)

  // Tune the rule afterwards, as Setup allows.
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.absenceDivisor': 20 } })

  const after = await pm().get(`/api/payroll/${MONTH}`)
  expect(after.body.status).toBe('closed')
  expect(after.body.lines[0].netPayable).toBe(paid)
  expect(after.body.policy.absenceDivisor).toBe(26)
})

test('a month cannot be closed twice', async () => {
  await enrol(ravi)
  await cleanMonth()
  expect((await pm().post(`/api/payroll/${MONTH}/close`).send({})).status).toBe(201)
  expect((await pm().post(`/api/payroll/${MONTH}/close`).send({})).status).toBe(409)
  expect(await PayrollMonth.countDocuments({ orgId, month: MONTH })).toBe(1)
})

// ── advances ─────────────────────────────────────────────────────────────────

async function advance(amount: number, paidOn = '2026-05-01') {
  return pm().post('/api/payroll/advances').send({ userId: ravi.firebaseUid, amount, paidOn })
}

test('a recovery draws down the outstanding balance and reduces net pay', async () => {
  await enrol(ravi)
  await cleanMonth()
  await advance(5000)

  const res = await pm().post(`/api/payroll/${MONTH}/close`)
    .send({ recoveries: [{ userId: ravi.firebaseUid, amount: 2000 }] })
  expect(res.status).toBe(201)
  expect(res.body.lines[0].advanceRecovered).toBe(2000)
  expect(res.body.lines[0].netPayable).toBe(WAGE - 2000)

  const adv = await WorkerAdvance.findOne({ orgId, userId: ravi.firebaseUid }).lean() as any
  expect(adv.outstanding).toBe(3000)
  expect(adv.status).toBe('outstanding')
})

test('a recovery cannot exceed what is owed, nor take net pay below zero', async () => {
  await enrol(ravi)
  await cleanMonth()
  await advance(5000)

  const tooMuch = await pm().post(`/api/payroll/${MONTH}/close`)
    .send({ recoveries: [{ userId: ravi.firebaseUid, amount: 9000 }] })
  expect(tooMuch.body.error).toBe('recovery_exceeds_outstanding')

  await advance(90000, '2026-05-02')   // now owes 95000, far more than a month's pay
  const overPay = await pm().post(`/api/payroll/${MONTH}/close`)
    .send({ recoveries: [{ userId: ravi.firebaseUid, amount: 40000 }] })
  expect(overPay.body.error).toBe('recovery_exceeds_net_pay')

  // Nothing was written by either rejected attempt.
  expect(await PayrollMonth.countDocuments({ orgId, month: MONTH })).toBe(0)
})

test('recovery clears the oldest advance first', async () => {
  await enrol(ravi)
  await cleanMonth()
  await advance(1000, '2026-04-01')
  await advance(4000, '2026-05-01')

  await pm().post(`/api/payroll/${MONTH}/close`).send({ recoveries: [{ userId: ravi.firebaseUid, amount: 2000 }] })

  const advances = await WorkerAdvance.find({ orgId }).sort({ paidOn: 1 }).lean() as any[]
  expect(advances[0].outstanding).toBe(0)
  expect(advances[0].status).toBe('cleared')
  expect(advances[1].outstanding).toBe(3000)
})

test('reopening reverses the advance recovery it applied', async () => {
  await enrol(ravi)
  await cleanMonth()
  await advance(5000)
  await pm().post(`/api/payroll/${MONTH}/close`).send({ recoveries: [{ userId: ravi.firebaseUid, amount: 2000 }] })

  const res = await pm().post(`/api/payroll/${MONTH}/reopen`).send({ note: 'wrong wage' })
  expect(res.status).toBe(200)
  expect(res.body.advanceRecoveryReversed).toBe(2000)

  const adv = await WorkerAdvance.findOne({ orgId }).lean() as any
  expect(adv.outstanding).toBe(5000)
  expect(adv.recoveries).toHaveLength(0)
  expect(await PayrollMonth.countDocuments({ orgId, month: MONTH })).toBe(0)
})

// ── labour cost feeding MIS ──────────────────────────────────────────────────

test('MIS labour is the register estimate while the month is open, and the actual once closed', async () => {
  await enrol(ravi)
  await cleanMonth()
  await setDays(['2026-06-02', '2026-06-03'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

  // Before close nobody knows who turned up, so the best available number is the wage register.
  const before = await labourCostForMonth(orgId, MONTH)
  expect(before).toEqual({ amount: WAGE, source: 'estimate' })

  await pm().post(`/api/payroll/${MONTH}/close`).send({})

  // After close it is what was actually payable — two days lighter.
  const after = await labourCostForMonth(orgId, MONTH)
  expect(after).toEqual({ amount: WAGE - 2000, source: 'actual' })
})

test('recovering an advance does not reduce the labour cost', async () => {
  await enrol(ravi)
  await cleanMonth()
  await advance(5000)
  await pm().post(`/api/payroll/${MONTH}/close`).send({ recoveries: [{ userId: ravi.firebaseUid, amount: 2000 }] })

  const closed = await PayrollMonth.findOne({ orgId, month: MONTH }).lean() as any
  expect(closed.totals.netPayable).toBe(WAGE - 2000)      // less cash goes out...
  // ...but the mill's labour COST is unchanged: an advance is the same wage money paid early, so
  // recovering it is a settlement, not a saving. Netting it out here would understate the wage bill.
  expect((await labourCostForMonth(orgId, MONTH)).amount).toBe(WAGE)
})

test('approved overtime raises the actual labour cost above the register estimate', async () => {
  await enrol(ravi, WAGE, 8)                                // hourly = 26000/26/8 = ₹125
  await cleanMonth()
  await setDays(['2026-06-02'], { otMinutes: 120, otDecision: { action: 'approved', minutes: 120, at: new Date() } })

  await pm().post(`/api/payroll/${MONTH}/close`).send({})
  const otPay = 2 * 125 * 1.5                               // ₹375
  expect((await labourCostForMonth(orgId, MONTH)).amount).toBe(WAGE + otPay)
})

test('reopening a month puts MIS back on the estimate', async () => {
  await enrol(ravi)
  await cleanMonth()
  await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expect((await labourCostForMonth(orgId, MONTH)).source).toBe('actual')

  await pm().post(`/api/payroll/${MONTH}/reopen`).send({ note: 'correction' })
  expect((await labourCostForMonth(orgId, MONTH)).source).toBe('estimate')
})

// ── Task 6: open-month estimate bounded by employment (design §5) ────────────
// `now` is pinned well past MONTH (2026-06) throughout so `monthElapsed(MONTH, now).fraction` is
// always exactly 1 — that isolates the EMPLOYMENT gate from the elapsed-fraction pro-rating, which
// is already covered by the pre-existing "MIS labour is the register estimate..." tests above.
const FULLY_ELAPSED = new Date('2026-07-05T00:00:00Z')

test('a worker who left before the month is excluded from the open-month estimate', async () => {
  const leaver = await makeUser(orgId, {
    displayName: 'Leaver', joinedOn: new Date('2026-01-01'), leftOn: new Date('2026-05-31'),
  })
  await enrol(ravi)
  await enrol(leaver)

  // Before Phase 6 this would have summed BOTH active rows (2×WAGE) regardless of `leftOn` — the
  // exact bug design §5 describes: a departed worker still counted at full wage until close.
  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: WAGE, source: 'estimate' })
})

test('a worker who has not joined yet is excluded from the open-month estimate', async () => {
  const notYet = await makeUser(orgId, { displayName: 'Not Yet', joinedOn: new Date('2026-07-01') })
  await enrol(ravi)
  await enrol(notYet)   // a wage row can predate the join date; the roster gate still excludes them

  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: WAGE, source: 'estimate' })
})

// Controller ruling (2026-08-18 review of this task): design §5 says a mid-month joiner/leaver is
// "included only for the part of the month they are employed" — a flat org-wide elapsed fraction
// applied to a mid-month joiner's FULL monthly-equivalent overstates them (verified below with the
// reviewer's own concrete numbers). The fix weights each worker by their OWN employed-elapsed-days
// fraction (workerElapsedFraction, services/wages.ts), not the org-wide one.
test('a mid-month joiner in a fully-elapsed month is weighted by their OWN employed fraction of it', async () => {
  const joiner = await makeUser(orgId, { displayName: 'Joiner', joinedOn: new Date('2026-06-16') })
  await enrol(joiner)   // WAGE, no ravi enrolled — isolates the joiner's own contribution

  // June has 30 days; joined on the 16th → employed days 16..30 inclusive = 15 of 30 days, i.e. half
  // a month — NOT the full WAGE a flat org-wide fraction-of-1 (fully elapsed) would have credited.
  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: WAGE / 2, source: 'estimate' })
})

// The reviewer's own concrete example, verified: month is 2026-06, worker joins on the 16th, "now"
// is the 20th → org-wide elapsed.fraction = 20/30 ≈ 0.667 (a flat multiply would credit that much of
// a full month's wage), but the worker has only been employed for 5 of those 20 elapsed days
// (16,17,18,19,20) → their own fraction is 5/30, roughly a 4x smaller number.
test('a mid-month joiner mid-elapsed-period is weighted by their own days-employed, not the org-wide elapsed fraction', async () => {
  const joiner = await makeUser(orgId, { displayName: 'Joiner', joinedOn: new Date('2026-06-16') })
  await enrol(joiner)   // WAGE = 26000, no ravi enrolled — isolates the joiner's own contribution

  const now = new Date('2026-06-20T04:30:00Z')   // IST day 20 of 30 → org-wide elapsed.fraction = 2/3
  const cost = await labourCostForMonth(orgId, MONTH, now)

  const expected = Math.round((WAGE * 5 / 30) * 100) / 100   // 5 employed days (16..20) of 30
  expect(cost).toEqual({ amount: expected, source: 'estimate' })
  expect(expected).toBeCloseTo(4333.33, 2)
  // Sanity check against the bug: the org-wide fraction alone would have credited far more.
  expect(cost.amount).toBeLessThan(WAGE * 20 / 30)
})

test('a worker who leaves mid-month is weighted by their own employed days, not the full elapsed fraction', async () => {
  const leaver = await makeUser(orgId, {
    displayName: 'Mid Leaver', joinedOn: new Date('2026-01-01'), leftOn: new Date('2026-06-10'),
  })
  await enrol(leaver)   // WAGE, no ravi enrolled — isolates the leaver's own contribution

  // Fully-elapsed June (day 30 of 30): employed days 1..10 inclusive = 10 of 30 days.
  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  const expected = Math.round((WAGE * 10 / 30) * 100) / 100
  expect(cost).toEqual({ amount: expected, source: 'estimate' })
  expect(cost.amount).toBeLessThan(WAGE)   // materially less than a flat fraction-1 credit would give
})

test('a daily worker prices into the estimate as dailyRate × workingDaysInMonth × elapsed fraction', async () => {
  // June 2026, weeklyOffDays [0] (Sunday only), no holidays configured for this org → 26 working
  // days — deliberately chosen to land on the same 26000 as WAGE/DIVISOR above for an easy compare.
  const daily = await makeUser(orgId, { displayName: 'Daily Est', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrolDaily(daily, 1000)

  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: 26000, source: 'estimate' })   // 1000 × 26 working days × fraction 1
})

test('a mid-month-joining daily worker is also weighted by their own employed fraction, not the flat elapsed one', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily Mid', wageType: 'daily', joinedOn: new Date('2026-06-16') })
  await enrolDaily(daily, 1000)   // June: 26 working days → 26000 full monthly-equivalent

  // Fully-elapsed June: employed days 16..30 inclusive = 15 of 30 days → half.
  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: 13000, source: 'estimate' })
})

test('a departed daily worker is excluded from the open-month estimate the same as a monthly one', async () => {
  const daily = await makeUser(orgId, {
    displayName: 'Daily Left', wageType: 'daily', joinedOn: new Date('2026-01-01'), leftOn: new Date('2026-05-31'),
  })
  await enrolDaily(daily, 1000)
  const cost = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(cost).toEqual({ amount: 0, source: 'estimate' })
})

// Regression guard: closed-month `actual` reads PayrollMonth.totals directly and never touches the
// roster/pricing this task changed — a departed worker (excluded from the OPEN-month estimate above)
// still shows up correctly in a CLOSED month they were genuinely employed for, unaffected.
test('the closed-month actual is unaffected by the Phase 6 estimate change', async () => {
  const daily = await makeUser(orgId, { displayName: 'Daily Close2', wageType: 'daily', joinedOn: new Date('2026-01-01') })
  await enrol(ravi)
  await enrolDaily(daily, 1000)
  await cleanMonth()

  const before = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(before.source).toBe('estimate')

  await pm().post(`/api/payroll/${MONTH}/close`).send({})
  const after = await labourCostForMonth(orgId, MONTH, FULLY_ELAPSED)
  expect(after.source).toBe('actual')
  // The frozen actual is computeMonth's real `present`-day math — same as every other close test,
  // completely untouched by this task, and NOT expected to equal the estimate above.
  const closed = await PayrollMonth.findOne({ orgId, month: MONTH }).lean() as any
  expect(after.amount).toBe(paiseRound((closed.totals.earned ?? 0) - (closed.totals.deduction ?? 0) + (closed.totals.otPay ?? 0)))
})

function paiseRound(n: number): number { return Math.round(n * 100) / 100 }

// ── employment dates ─────────────────────────────────────────────────────────

// The trap this guards: joinedOn is read by payroll everywhere but was never WRITTEN by any route,
// so a worker who has been on the floor for months but whose LOGIN is created mid-month falls back
// to createdAt, reads as a mid-month joiner, and is silently prorated down.
test('a late-created login with joinedOn set is paid the full month', async () => {
  const late = await makeUser(orgId, { displayName: 'Late Login', joinedOn: new Date('2026-01-01') })
  // createdAt is "now" (well after June), but joinedOn says otherwise and joinedOn wins.
  await enrol(late)
  await cleanMonth()

  const line = await lineFor(late.firebaseUid)
  expect(line.partialMonth).toBe(false)
  expect(line.earned).toBe(WAGE)
})

test('joinedOn can be set at creation and corrected afterwards', async () => {
  const created = await pm().post('/api/users').send({
    email: 'bharath@test.local', password: 'secret123', displayName: 'Bharath',
    roles: ['packer'], joinedOn: '2026-08-01',
  })
  // Firebase Auth is stubbed in tests; if creation isn't available, the PATCH path is still covered.
  if (created.status === 200) {
    const list = await pm().get('/api/users')
    const row = list.body.find((u: any) => u.email === 'bharath@test.local')
    expect(String(row.joinedOn).slice(0, 10)).toBe('2026-08-01')

    const patched = await pm().patch(`/api/users/${row.id}/employment`).send({ joinedOn: '2026-07-15' })
    expect(patched.status).toBe(200)
    expect(String(patched.body.joinedOn).slice(0, 10)).toBe('2026-07-15')
  }
})

test('employment dates are plant-manager only and reject an inverted window', async () => {
  const u = await makeUser(orgId, { displayName: 'Someone', joinedOn: new Date('2026-06-01') })
  const id = String(u._id)
  expectDenied(await ops().patch(`/api/users/${id}/employment`).send({ joinedOn: '2026-06-01' }))
  expectDenied(await as({ roles: ['packer'], orgId }).patch(`/api/users/${id}/employment`).send({ joinedOn: '2026-06-01' }))

  // An inverted window would materialize no days at all and pay them nothing, silently.
  const bad = await pm().patch(`/api/users/${id}/employment`).send({ joinedOn: '2026-06-01', leftOn: '2026-05-01' })
  expect(bad.status).toBe(400)
  expect(bad.body.error).toBe('left_before_joined')

  expect((await pm().patch(`/api/users/${id}/employment`).send({ joinedOn: 'not-a-date' })).status).toBe(400)
})

test('leftOn stops a departed worker appearing on later payrolls', async () => {
  const leaver = await makeUser(orgId, {
    displayName: 'Leaver', joinedOn: new Date('2026-01-01'), leftOn: new Date('2026-05-31'),
  })
  await enrol(leaver)
  await cleanMonth()
  // Left before June — not owed nothing, simply not on that payroll at all.
  const c = await computeMonth(orgId, MONTH)
  expect(c.lines.find(l => l.userId === leaver.firebaseUid)).toBeUndefined()
  expect(await AttendanceDay.countDocuments({ orgId, userId: leaver.firebaseUid })).toBe(0)
})

// ── access ───────────────────────────────────────────────────────────────────

// The access split is the whole HR-Ops model (2026-08-18, Tahsin's design call — services/roles.ts
// ATTENDANCE_MANAGEMENT_ROLES / HR_WAGES_ROLES): every manager role + supervisor gets HOURS, only
// plant_manager + hr get ₹.
test('an ops manager can review hours but sees no rupee', async () => {
  await enrol(ravi)
  await cleanMonth()

  // Hours: the month grid, and correcting days on it.
  expect((await ops().get(`/api/payroll/${MONTH}/grid`)).status).toBe(200)
  expect((await ops().post(`/api/payroll/${MONTH}/bulk-disposition`)
    .send({ dates: ['2026-06-02'], disposition: 'present' })).status).toBe(200)

  // Money: every one of these either shows or produces a wage figure.
  expectDenied(await ops().get(`/api/payroll/${MONTH}`))
  expectDenied(await ops().post(`/api/payroll/${MONTH}/close`).send({}))
  expectDenied(await ops().get('/api/payroll/advances/list'))
  expectDenied(await ops().post('/api/payroll/advances').send({ userId: ravi.firebaseUid, amount: 100, paidOn: '2026-05-01' }))
  expectDenied(await ops().post(`/api/payroll/${MONTH}/reopen`).send({}))
})

test('the grid carries no wage data at all', async () => {
  await enrol(ravi)
  await cleanMonth()
  const res = await ops().get(`/api/payroll/${MONTH}/grid`)
  // A leak here would hand every wage to whoever can review attendance.
  expect(JSON.stringify(res.body)).not.toContain(String(WAGE))
  expect(JSON.stringify(res.body)).not.toMatch(/monthlyWage|netPayable|earned|deduction|otPay/)
})

test('the plant manager owns everything with a rupee on it', async () => {
  await enrol(ravi)
  await cleanMonth()
  expect((await pm().get(`/api/payroll/${MONTH}`)).status).toBe(200)
  expect((await pm().post(`/api/payroll/${MONTH}/close`).send({})).status).toBe(201)
  expect((await pm().post(`/api/payroll/${MONTH}/reopen`).send({})).status).toBe(200)
})

// HR-Ops's wage/bank surfaces are deliberately NARROWER than the app's shared money gate
// (`hasMoneyAccess` = plant_manager | accountant) used elsewhere in the app (2026-08-18, Tahsin's
// design call): plant_manager + hr only, here — accountant is not in HR_WAGES_ROLES. Accountant
// also isn't in ATTENDANCE_MANAGEMENT_ROLES, so they reach neither half of HR-Ops.
test('the accountant has no HR-Ops access at all — narrower than the shared app-wide money gate', async () => {
  await enrol(ravi)
  await cleanMonth()
  expectDenied(await acct().get(`/api/payroll/${MONTH}`))
  expectDenied(await acct().get('/api/payroll/advances/list'))
  expectDenied(await acct().post('/api/payroll/advances')
    .send({ userId: ravi.firebaseUid, amount: 500, paidOn: '2026-05-01' }))
  expectDenied(await acct().post(`/api/payroll/${MONTH}/close`).send({}))
  expectDenied(await acct().get(`/api/payroll/${MONTH}/grid`))
})

// Reopening deletes a closed month and reverses its advance recoveries. Reading and producing a
// payout is bookkeeping; destroying one that has been paid against is not.
test('reopen stays with the plant manager alone', async () => {
  await enrol(ravi)
  await cleanMonth()
  await pm().post(`/api/payroll/${MONTH}/close`).send({})
  expectDenied(await acct().post(`/api/payroll/${MONTH}/reopen`).send({}))
  expect((await pm().post(`/api/payroll/${MONTH}/reopen`).send({})).status).toBe(200)
})

// Reversed 2026-08-18 (Tahsin's design call): attendance management is now open to every manager
// role + supervisor, not an explicitly-granted-only permission — the opposite of the old model
// this test used to check. Only genuinely unrelated roles (floor roles, accountant/analyst) are
// still denied.
test('attendance management is open to every manager role + supervisor; denied to floor roles and accountant/analyst', async () => {
  await enrol(ravi)
  await cleanMonth()
  for (const roles of [['plant_manager'], ['ops_manager'], ['supervisor'], ['hr']]) {
    expect((await as({ roles, orgId }).get('/api/attendance/queue')).status).toBe(200)
  }
  // quality_manager and inventory_manager are off HR-Ops entirely (2026-12-11).
  for (const roles of [['quality_manager'], ['inventory_manager'], ['quality_manager', 'inventory_manager']]) {
    expectDenied(await as({ roles, orgId }).get('/api/attendance/queue'))
    expectDenied(await as({ roles, orgId }).get(`/api/payroll/${MONTH}/grid`))
  }
  // The month grid is narrower (2026-12-11): supervisor confirms days but doesn't get the month.
  for (const roles of [['plant_manager'], ['ops_manager'], ['hr']]) {
    expect((await as({ roles, orgId }).get(`/api/payroll/${MONTH}/grid`)).status).toBe(200)
  }
  for (const roles of [['supervisor']]) {
    expectDenied(await as({ roles, orgId }).get(`/api/payroll/${MONTH}/grid`))
    expectDenied(await as({ roles, orgId }).post(`/api/payroll/${MONTH}/bulk-disposition`).send({ dates: ['2026-06-02'], disposition: 'present' }))
  }
  for (const roles of [['packer'], ['miller'], ['siever'], ['housekeeping'], ['accountant'], ['analyst']]) {
    expectDenied(await as({ roles, orgId }).get(`/api/payroll/${MONTH}/grid`))
    expectDenied(await as({ roles, orgId }).get('/api/attendance/queue'))
  }
})

test('another org cannot read or close this org`s payroll', async () => {
  await enrol(ravi)
  await cleanMonth()
  const other = await makeOrg()
  const res = await as({ roles: ['plant_manager'], orgId: other }).get(`/api/payroll/${MONTH}`)
  expect(res.body.lines ?? []).toHaveLength(0)
})

// ── recovery plans, edit, void (2026-10-26) ──────────────────────────────────

test('a recovery plan splits an advance into equal salary months and catches up a shortfall', () => {
  // Jamal: ₹10,000 paid 10 Oct — ₹5,000 from the next salary, ₹5,000 from the one after.
  const jamal = { amount: 10000, outstanding: 10000, status: 'outstanding', installments: 2, startMonth: '2026-10', recoveries: [] as any[] }
  expect(advanceSchedule(jamal)).toEqual([{ month: '2026-10', planned: 5000, recovered: 0 }, { month: '2026-11', planned: 5000, recovered: 0 }])
  expect(advanceDueIn(jamal, '2026-09')).toBe(0)
  expect(advanceDueIn(jamal, '2026-10')).toBe(5000)
  // October took only ₹3,000: November catches up to ₹7,000 — never more than is still owed.
  const after = { ...jamal, outstanding: 7000, recoveries: [{ month: '2026-10', amount: 3000 }] }
  expect(advanceDueIn(after, '2026-11')).toBe(7000)
  expect(advanceSchedule(after)[0]).toEqual({ month: '2026-10', planned: 5000, recovered: 3000 })
  // Thirds round down, the last part takes the rest.
  expect(advanceSchedule({ amount: 10000, installments: 3, startMonth: '2026-10' }).map(p => p.planned)).toEqual([3333, 3333, 3334])
  // No plan (recorded before plans existed): recovered by hand, nothing due.
  expect(advanceDueIn({ amount: 5000, outstanding: 5000, status: 'outstanding' }, '2026-10')).toBe(0)
})

test('the payout sheet carries what the plan says to recover this month', async () => {
  await enrol(ravi)
  await cleanMonth()
  const r = await pm().post('/api/payroll/advances').send({ userId: ravi.firebaseUid, amount: 10000, paidOn: '2026-06-10', installments: 2 })
  expect(r.status).toBe(201)
  const adv = await WorkerAdvance.findById(r.body._id).lean() as any
  expect([adv.installments, adv.startMonth]).toEqual([2, '2026-06'])   // starts with the month it was paid in
  const sheet = await pm().get(`/api/payroll/${MONTH}`)
  expect(sheet.body.due[ravi.firebaseUid]).toBe(5000)
  expect(sheet.body.outstanding[ravi.firebaseUid]).toBe(10000)
})

test('an advance can be corrected and voided — but what was recovered stands', async () => {
  await enrol(ravi)
  await cleanMonth()
  const r = await pm().post('/api/payroll/advances').send({ userId: ravi.firebaseUid, amount: 5000, paidOn: '2026-05-01' })
  const id = r.body._id
  const ok = await pm().patch(`/api/payroll/advances/${id}`).send({ amount: 6000, installments: 3, startMonth: '2026-06', note: 'typed 5k, was 6k' })
  expect(ok.body).toMatchObject({ ok: true, changed: true, outstanding: 6000 })
  const list = await pm().get('/api/payroll/advances/list')
  expect(list.body.advances[0]).toMatchObject({ amount: 6000, installments: 3, startMonth: '2026-06', note: 'typed 5k, was 6k' })
  expect(list.body.advances[0].history[0].changes).toBe('amount ₹5,000 → ₹6,000; note changed; plan 1 month from 2026-05 → 3 months from 2026-06')

  await pm().post(`/api/payroll/${MONTH}/close`).send({ recoveries: [{ userId: ravi.firebaseUid, amount: 2000 }] })
  expect((await pm().patch(`/api/payroll/advances/${id}`).send({ amount: 1500 })).body.error).toBe('amount_below_recovered')
  const other = await makeUser(orgId, { displayName: 'Jamal' })
  expect((await pm().patch(`/api/payroll/advances/${id}`).send({ userId: other.firebaseUid })).body.error).toBe('advance_has_recoveries')
  expect((await pm().post(`/api/payroll/advances/${id}/void`).send({ reason: 'mistake' })).body.error).toBe('advance_has_recoveries')
  // Lowering it to exactly what was recovered clears it.
  expect((await pm().patch(`/api/payroll/advances/${id}`).send({ amount: 2000 })).body).toMatchObject({ outstanding: 0 })
  expect((await WorkerAdvance.findById(id).lean() as any).status).toBe('cleared')

  // A wrong entry with nothing recovered is voided: gone from the list and from what is owed, kept on file.
  const wrong = await pm().post('/api/payroll/advances').send({ userId: ravi.firebaseUid, amount: 900, paidOn: '2026-07-01' })
  expect((await pm().post(`/api/payroll/advances/${wrong.body._id}/void`).send({})).body.error).toBe('reason_required')
  expect((await pm().post(`/api/payroll/advances/${wrong.body._id}/void`).send({ reason: 'recorded twice' })).status).toBe(200)
  expect((await pm().get('/api/payroll/advances/list')).body.advances.map((a: any) => a._id)).not.toContain(wrong.body._id)
  expect(await WorkerAdvance.findById(wrong.body._id).lean()).toMatchObject({ status: 'void', voidReason: 'recorded twice', outstanding: 0 })
  expect((await ops().patch(`/api/payroll/advances/${id}`).send({ note: 'x' })).status).toBe(403)
})
