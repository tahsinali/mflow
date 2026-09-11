import { test, expect, beforeEach, describe } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import WorkerWage from './models/WorkerWage'
import User from './models/User'
import Organization from './models/Organization'
import { computeMonth, openItems, hasBlockers } from './services/payroll'
import { materializeMonth, materializeRange, workingDaysForWorker, calendarSettings } from './services/attendanceCalendar'

// The wage model decided 2026-08-20, which replaced the flat divisor-26 rules:
//
//   monthly = salaried employee. Full salary; unauthorised leave is docked ONLY past a per-worker
//             grace allowance.
//   daily   = monthlyWage / THAT WORKER'S working days × days present. Can exceed the salary.
//   both    = priced off `monthlyWage`; the retired `dailyRate` is not an input.
//   D       = the month minus the worker's OWN weekly off day minus holidays. There is no
//             org-level off day to fall back on: unset is a blocker, never a guess.
//
// AMENDED 2026-09-12 (docs/superpowers/specs/2026-09-12-payout-page-readable-flow.md). The two
// wage types no longer share a denominator, and it is deliberate:
//
//   monthly → the month IS the org's `absenceDivisor` (26), whatever the calendar holds. Their own
//             off day no longer prices anything, so an unset one no longer blocks the close.
//   daily   → unchanged: their real per-worker working days.
//
// And a working day is now PAID unless it is recorded as unauthorised leave, for both types — so a
// daily wager's absences surface as a `deduction` instead of silently shrinking `earned`. The money
// is identical (`salary − unpaid × rate === paidDays × rate`); only the presentation moved.
//
// June 2026 is the month throughout — 30 days starting on a Monday, so:
//   Sunday off  → 26 working days   (WAGE 26000 ⇒ ₹1000/day, which keeps the arithmetic readable)
//   Tuesday off → 25 working days   (Tuesday falls 5 times)
// Two different divisors in the same month is the whole point of the per-worker field.

const MONTH = '2026-06'
const WAGE = 26000
const SUN = 0, TUE = 2
const WD_SUN = 26, WD_TUE = 25

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
const hr = () => as({ roles: ['hr'], orgId })

beforeEach(async () => {
  await connectDB()
  // weeklyOffDays deliberately EMPTY — this is prod's actual state, and the point is that it no
  // longer matters. Nothing may fall back to it.
  orgId = await makeOrg(undefined, {
    settings: {
      weeklyOffDays: [],
      attendance: { enabled: true, absenceDivisor: 26, otMultiplier: 1.5, otThresholdMinutes: 30 },
    },
  })
})

const mkWorker = async (name: string, opts: { daily?: boolean; joinedOn?: string } = {}) =>
  makeUser(orgId, {
    displayName: name,
    wageType: opts.daily ? 'daily' : 'monthly',
    joinedOn: new Date(opts.joinedOn ?? '2026-01-01'),
  })

async function enrol(user: any, wage: number, offDay: number | undefined, extra: Record<string, unknown> = {}) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: wage, dailyHours: 8, effectiveMonth: '2026-01',
    ...(offDay == null ? {} : { weeklyOffDay: offDay }),
    ...extra, createdBy: 'seed',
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

const setDaysFor = (user: any, dates: string[], set: Record<string, unknown>) =>
  AttendanceDay.updateMany({ orgId, userId: user.firebaseUid, date: { $in: dates } }, { $set: set })

const lineFor = async (userId: string) =>
  (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === userId)!

// ── the divisor is per worker ────────────────────────────────────────────────

describe('working days come from the worker, not the org', () => {
  test('two workers in the same month get different divisors from their own off days', async () => {
    const cal = await calendarSettings(orgId)
    expect(workingDaysForWorker(cal, MONTH, SUN)).toBe(WD_SUN)
    expect(workingDaysForWorker(cal, MONTH, TUE)).toBe(WD_TUE)
  })

  test('an org with NO weekly offs configured changes nothing for a worker who has one', async () => {
    // Regression guard for the `weeklyOffDays ?? [0]` trap: `??` does not fire on `[]`, so anything
    // still reading the org value would count all 30 days here and cut this worker's rate ~13%.
    const cal = await calendarSettings(orgId)
    expect(cal.weeklyOffDays).toEqual([])
    expect(workingDaysForWorker(cal, MONTH, SUN)).toBe(WD_SUN)
  })

  test('a holiday reduces the divisor, and a holiday ON the off day is not counted twice', async () => {
    // 2026-06-03 is a Wednesday, 2026-06-07 a Sunday.
    await Organization.updateOne({ slug: orgId }, { $set: { 'settings.holidays': ['2026-06-03', '2026-06-07'] } })
    const cal = await calendarSettings(orgId)
    expect(workingDaysForWorker(cal, MONTH, SUN)).toBe(WD_SUN - 1)   // only the Wednesday counts
  })

  test('no off day set yields null — never a number substituted from anywhere', async () => {
    const cal = await calendarSettings(orgId)
    expect(workingDaysForWorker(cal, MONTH, undefined)).toBeNull()
  })
})

// ── monthly: grace before any deduction ──────────────────────────────────────

describe('monthly workers', () => {
  test('a full clean month pays exactly the salary', async () => {
    const ravi = await mkWorker('Ravi')
    await enrol(ravi, WAGE, SUN)
    await cleanMonth()
    const line = await lineFor(ravi.firebaseUid)
    expect(line.earned).toBe(WAGE)
    expect(line.deduction).toBe(0)
    expect(line.netPayable).toBe(WAGE)
    expect(line.workingDays).toBe(WD_SUN)
    expect(line.dailyRate).toBe(WAGE / WD_SUN)
  })

  test('unauthorised days INSIDE the grace allowance cost nothing', async () => {
    const ravi = await mkWorker('Ravi')
    await enrol(ravi, WAGE, SUN, { absenceGraceDays: 2 })
    await cleanMonth()
    await setDaysFor(ravi, ['2026-06-02', '2026-06-03'],
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const line = await lineFor(ravi.firebaseUid)
    expect(line.unauthorisedDays).toBe(2)         // still recorded and reported
    expect(line.chargeableAbsenceDays).toBe(0)    // but nothing is charged
    expect(line.deduction).toBe(0)
    expect(line.netPayable).toBe(WAGE)
  })

  test('only the days PAST the grace are docked, at salary ÷ their own working days', async () => {
    const ravi = await mkWorker('Ravi')
    await enrol(ravi, WAGE, SUN, { absenceGraceDays: 2 })
    await cleanMonth()
    await setDaysFor(ravi, ['2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05'],
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const line = await lineFor(ravi.firebaseUid)
    expect(line.unauthorisedDays).toBe(4)
    expect(line.chargeableAbsenceDays).toBe(2)                 // 4 − 2 grace
    expect(line.deduction).toBe(2 * (WAGE / WD_SUN))
    expect(line.netPayable).toBe(WAGE - 2000)
  })

  test('grace defaults to 0, which reproduces deduct-from-day-one exactly', async () => {
    // The deploy that adds the field must not quietly grant an allowance to anyone.
    const ravi = await mkWorker('Ravi')
    await enrol(ravi, WAGE, SUN)                               // no absenceGraceDays
    await cleanMonth()
    await setDaysFor(ravi, ['2026-06-02'],
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const line = await lineFor(ravi.firebaseUid)
    expect(line.absenceGraceDays).toBe(0)
    expect(line.chargeableAbsenceDays).toBe(1)
    expect(line.deduction).toBe(WAGE / WD_SUN)
  })

  test('a MONTHLY worker is docked at the org divisor, not their own off day (2026-09-12)', async () => {
    const tue = await mkWorker('Tuesday Tara')
    await enrol(tue, WAGE, TUE)
    await cleanMonth()
    await setDaysFor(tue, ['2026-06-03'],                       // a Wednesday
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const line = await lineFor(tue.firebaseUid)
    // Their real calendar is still recorded — it drives their attendance auto-marking — but it is
    // no longer what prices them. A salaried month is a fixed 26 days.
    expect(line.workingDays).toBe(WD_TUE)
    expect(line.plannedDays).toBe(26)
    expect(line.deduction).toBe(WAGE / 26)                      // ₹1000 — the divisor, not WD_TUE
    // This is the reversal: before 2026-09-12 the same row docked ₹1040.
    expect(line.deduction).not.toBe(WAGE / WD_TUE)
  })

  test('a monthly month is 26 days even when the calendar holds fewer', async () => {
    // Their own calendar gives 25 working days; the payout still plans and prices 26. A full month
    // therefore reads 26/26 and pays the stated salary exactly — never a phantom shortfall.
    const tue = await mkWorker('Tuesday Tara')
    await enrol(tue, WAGE, TUE)
    await cleanMonth()

    const line = await lineFor(tue.firebaseUid)
    expect(line.workingDays).toBe(WD_TUE)
    expect(line.plannedDays).toBe(26)
    expect(line.paidDays).toBe(26)
    expect(line.salary).toBe(WAGE)
    expect(line.deduction).toBe(0)
    expect(line.netPayable).toBe(WAGE)
  })

  test('paid leave keeps a monthly employee whole, and is reported so the gap can be explained', async () => {
    const ravi = await mkWorker('Ravi')
    await enrol(ravi, WAGE, SUN, { absenceGraceDays: 2 })
    await cleanMonth()
    await setDaysFor(ravi, ['2026-06-02', '2026-06-03'], { disposition: 'approved_leave', unauthorisedReason: null })
    await setDaysFor(ravi, ['2026-06-04', '2026-06-05'],
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const line = await lineFor(ravi.firebaseUid)
    // Paid leave is INSIDE the numerator, because it is paid. The 2-day gap is the unpaid absence.
    expect(line.plannedDays).toBe(26)
    expect(line.paidDays).toBe(24)
    expect(line.unauthorisedDays).toBe(2)
    // `paidLeaveDays` used to be hardcoded 0 for a monthly line, leaving the Days tooltip unable to
    // say why paid and planned differed.
    expect(line.paidLeaveDays).toBe(2)
    // ...and both absences sit inside the grace allowance, so nothing is charged. This is exactly
    // the row that reads as an arithmetic error without the grace figure beside it.
    expect(line.chargeableAbsenceDays).toBe(0)
    expect(line.deduction).toBe(0)
    expect(line.netPayable).toBe(WAGE)
  })
})

// ── daily: salary ÷ working days × days present ──────────────────────────────

describe('daily workers', () => {
  test('earn per day present, priced off the salary and their own working days', async () => {
    const dave = await mkWorker('Daily Dave', { daily: true })
    await enrol(dave, WAGE, SUN)
    await cleanMonth()
    await setDaysFor(dave, ['2026-06-02'], { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
    await setDaysFor(dave, ['2026-06-04'], { disposition: 'approved_leave', unauthorisedReason: null })

    const present = await AttendanceDay.countDocuments({ orgId, userId: dave.firebaseUid, disposition: 'present' })
    const line = await lineFor(dave.firebaseUid)
    expect(line.wageType).toBe('daily')
    expect(line.dailyRate).toBe(WAGE / WD_SUN)
    // UNAUTHORISED leave (06-02) is unpaid; APPROVED leave (06-04) is paid leave and earns a full
    // day as of 2026-09-07 — the only two concepts a daily worker has.
    expect(line.presentDays).toBe(present)
    expect(line.paidLeaveDays).toBe(1)
    // 2026-09-12: the absence is now SHOWN as a deduction against the full salary instead of
    // silently never being added to `earned`. Same rupees, different presentation — which is the
    // whole point of the payout redesign, and this assertion is what pins it.
    expect(line.plannedDays).toBe(WD_SUN)
    expect(line.paidDays).toBe(WD_SUN - 1)
    expect(line.salary).toBe(WAGE)
    expect(line.deduction).toBe(WAGE / WD_SUN)
    expect(line.netPayable).toBe((WAGE / WD_SUN) * (present + 1))   // unchanged from before
  })

  test('an approved WFH day pays a daily wager a full day (was ₹0)', async () => {
    // The bug: the daily branch counted `disposition === 'present'` alone, so an approved
    // work-from-home day earned a daily wager nothing at all. Nothing special-cases `wfh` now —
    // it simply is not unauthorised, so it is paid.
    const dave = await mkWorker('Daily Dave', { daily: true })
    await enrol(dave, WAGE, SUN)
    await cleanMonth()
    await setDaysFor(dave, ['2026-06-02'], { disposition: 'wfh', unauthorisedReason: null })

    const line = await lineFor(dave.firebaseUid)
    expect(line.paidDays).toBe(WD_SUN)          // nothing lost to the WFH day
    expect(line.deduction).toBe(0)
    expect(line.netPayable).toBe(WAGE)
    expect(line.presentDays).toBe(WD_SUN)       // `wfh` counts as attended for reporting too
  })

  test('a clean month of exactly their working days pays exactly the salary', async () => {
    const dave = await mkWorker('Daily Dave', { daily: true })
    await enrol(dave, WAGE, SUN)
    await cleanMonth()
    // cleanMonth marks the 4 Sundays 'present' too (they were auto-set weekly_off, so they are not
    // null and not overwritten) — mark them off explicitly to get a plain working-days-only month.
    await AttendanceDay.updateMany(
      { orgId, userId: dave.firebaseUid, date: { $in: ['2026-06-07', '2026-06-14', '2026-06-21', '2026-06-28'] } },
      { $set: { disposition: 'weekly_off' } },
    )
    const line = await lineFor(dave.firebaseUid)
    expect(line.presentDays).toBe(WD_SUN)
    expect(line.netPayable).toBe(WAGE)
  })

  // REWRITTEN 2026-09-07. The salary is still a basis and not a ceiling — but an off day worked is
  // no longer a payable DAY. It is overtime, priced by the hours actually worked (see
  // test-offday-ot.ts). `earned` therefore stops at the month's working days, and the extra shows
  // up in `otPay` once approved. HR reported the old behaviour as a bug: it made a worker read
  // "27 days" in a 26-working-day month.
  test('working their own off day is NOT a payable day — it books as overtime instead', async () => {
    const dave = await mkWorker('Daily Dave', { daily: true })
    await enrol(dave, WAGE, SUN)
    await cleanMonth()
    // Every one of June's 30 days marked present, including all four Sundays.
    await AttendanceDay.updateMany({ orgId, userId: dave.firebaseUid }, { $set: { disposition: 'present' } })

    const line = await lineFor(dave.firebaseUid)
    expect(line.presentDays).toBe(WD_SUN)          // 26, not 30
    expect(line.offDayWorkedDays).toBe(30 - WD_SUN)
    expect(line.earned).toBe(WAGE)
    // Nothing was approved, so nothing is paid for those Sundays yet — the approval gate is the
    // whole point, and an unapproved off day must not quietly pay.
    expect(line.otPay).toBe(0)
  })

  test('grace is ignored for a daily worker — it would mean paying for a day not worked', async () => {
    const dave = await mkWorker('Daily Dave', { daily: true })
    await enrol(dave, WAGE, SUN, { absenceGraceDays: 5 })
    await cleanMonth()
    await setDaysFor(dave, ['2026-06-02', '2026-06-03'],
      { disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

    const present = await AttendanceDay.countDocuments({ orgId, userId: dave.firebaseUid, disposition: 'present' })
    const line = await lineFor(dave.firebaseUid)
    // Grace is still ignored — the 5-day allowance buys this daily wager nothing. What changed on
    // 2026-09-12 is only that the 2 unpaid days are now CHARGED visibly rather than silently
    // omitted from `earned`; the take-home is byte-identical either way.
    expect(line.absenceGraceDays).toBe(5)
    expect(line.chargeableAbsenceDays).toBe(2)           // NOT reduced by the allowance
    expect(line.deduction).toBe(2 * (WAGE / WD_SUN))
    expect(line.netPayable).toBe((WAGE / WD_SUN) * present)
  })
})

// ── overtime rides the same divisor ──────────────────────────────────────────

test('overtime is priced off salary ÷ working days ÷ daily hours, for both models', async () => {
  const ravi = await mkWorker('Ravi')
  const tue = await mkWorker('Tuesday Tara')
  await enrol(ravi, WAGE, SUN)
  await enrol(tue, WAGE, TUE)
  await cleanMonth()
  for (const u of [ravi, tue]) {
    await setDaysFor(u, ['2026-06-03'], {
      otMinutes: 60, otDecision: { state: 'approved', minutes: 60 }, otSource: 'human',
    })
  }
  // Both are MONTHLY, so since 2026-09-12 both ride the org divisor and their off days no longer
  // pull them apart: 26000/26/8 = ₹125 × the org's 1.5 multiplier, for each of them.
  expect((await lineFor(ravi.firebaseUid)).otPay).toBe(1 * (WAGE / 26 / 8) * 1.5)
  expect((await lineFor(tue.firebaseUid)).otPay).toBe(1 * (WAGE / 26 / 8) * 1.5)
})

test('a DAILY wager’s overtime still rides their own working days, not the divisor', async () => {
  // The split, shown in one place: same salary, same hours, same month — the daily wager's hour is
  // priced on their real calendar (25 working days) and the monthly employee's on the flat 26.
  const dave = await mkWorker('Daily Dave', { daily: true })
  const tara = await mkWorker('Tuesday Tara')
  await enrol(dave, WAGE, TUE)
  await enrol(tara, WAGE, TUE)
  await cleanMonth()
  for (const u of [dave, tara]) {
    await setDaysFor(u, ['2026-06-03'], {
      otMinutes: 60, otDecision: { state: 'approved', minutes: 60 }, otSource: 'human',
    })
  }
  expect((await lineFor(dave.firebaseUid)).otPay).toBe(1 * (WAGE / WD_TUE / 8) * 1.5)
  expect((await lineFor(tara.firebaseUid)).otPay).toBe(1 * (WAGE / 26 / 8) * 1.5)
})

// ── a missing off day is a blocker, never a guess ────────────────────────────

describe('an unset weekly off day', () => {
  // NARROWED TO DAILY WAGERS 2026-09-12. A daily wager's entire payslip is priced off their own
  // working-day count, so with no off day set there is no rate at all and the line is genuinely
  // unpriceable — that must still block. A monthly employee is now priced off the org's
  // `absenceDivisor` and is paid correctly without one, so holding a whole month's payout for a
  // field that no longer prices anything on their line would be a deadlock, not a safeguard.

  test('makes a DAILY wager unpriceable rather than producing a confident ₹0', async () => {
    const nobody = await mkWorker('No Offday Nina', { daily: true })
    await enrol(nobody, WAGE, undefined)
    await cleanMonth()

    const line = await lineFor(nobody.firebaseUid)
    expect(line.missingOffDay).toBe(true)
    expect(line.workingDays).toBeUndefined()
    expect(line.dailyRate).toBeUndefined()
    expect(line.plannedDays).toBeUndefined()     // no denominator invented for the Days column
    expect(line.paidDays).toBeUndefined()
    expect(line.salary).toBe(0)
    expect(line.earned).toBe(0)
    expect(line.netPayable).toBe(0)
  })

  test('blocks the month close for a DAILY wager, naming them', async () => {
    const nobody = await mkWorker('No Offday Nina', { daily: true })
    await enrol(nobody, WAGE, undefined)
    await cleanMonth()

    const items = await openItems(orgId, MONTH)
    expect(items.workersWithoutOffDay).toContain('No Offday Nina')
    expect(hasBlockers(items)).toBe(true)
  })

  test('does NOT block, and pays in full, for a MONTHLY employee (2026-09-12)', async () => {
    const sal = await mkWorker('No Offday Nadia')
    await enrol(sal, WAGE, undefined)
    await cleanMonth()

    const line = await lineFor(sal.firebaseUid)
    expect(line.missingOffDay).toBe(false)
    expect(line.plannedDays).toBe(26)            // the org divisor, which needs no off day
    expect(line.salary).toBe(WAGE)
    expect(line.netPayable).toBe(WAGE)

    const items = await openItems(orgId, MONTH)
    expect(items.workersWithoutOffDay).toHaveLength(0)
    expect(hasBlockers(items)).toBe(false)
  })

  test('auto-marks nothing, so their off days reach a human instead of being guessed', async () => {
    const nobody = await mkWorker('No Offday Nina')
    await enrol(nobody, WAGE, undefined)
    await materializeMonth(orgId, MONTH, 'seed')

    const sunday = await AttendanceDay.findOne({ orgId, userId: nobody.firebaseUid, date: '2026-06-07' }).lean() as any
    expect(sunday.disposition).toBeNull()        // queued, not silently marked weekly_off
  })

  test('setting one clears the blocker and prices a daily wager', async () => {
    const nobody = await mkWorker('No Offday Nina', { daily: true })
    await enrol(nobody, WAGE, undefined)
    await cleanMonth()
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(true)

    await WorkerWage.updateOne({ orgId, userId: nobody.firebaseUid }, { $set: { weeklyOffDay: SUN } })
    const line = await lineFor(nobody.firebaseUid)
    expect(line.missingOffDay).toBe(false)
    expect(line.salary).toBe(WAGE)
    expect((await openItems(orgId, MONTH)).workersWithoutOffDay).toHaveLength(0)
  })
})

// ── part-month joiners: required by the salary-minus-deduction row ───────────

describe('a part-month joiner is pro-rated, not docked', () => {
  // Without clipping, the redesigned row would show somebody who joined mid-month a half-salary
  // "deduction" for the fortnight they were not employed — the deduction is derived from planned
  // days, so an unclipped denominator invents an absence out of nothing.

  test('a DAILY wager joining mid-month has planned days clipped to their window', async () => {
    const joiner = await mkWorker('Daily Joiner', { daily: true, joinedOn: '2026-06-16' })
    await enrol(joiner, WAGE, SUN)
    await cleanMonth()

    const line = await lineFor(joiner.firebaseUid)
    expect(line.partialMonth).toBe(true)
    // 16–30 June holds 13 working days for a Sunday-off worker (15 days − 2 Sundays).
    expect(line.plannedDays).toBe(13)
    expect(line.paidDays).toBe(13)
    // The RATE is still the full month's — what one day is worth does not depend on when somebody
    // joined. Only the count of days is clipped.
    expect(line.dailyRate).toBe(WAGE / WD_SUN)
    expect(line.salary).toBe((WAGE / WD_SUN) * 13)
    expect(line.deduction).toBe(0)               // the fortnight before joining is NOT an absence
  })

  test('a MONTHLY joiner is pro-rated at the org divisor’s day rate', async () => {
    const joiner = await mkWorker('Monthly Joiner', { joinedOn: '2026-06-16' })
    await enrol(joiner, WAGE, SUN)
    await cleanMonth()

    const line = await lineFor(joiner.firebaseUid)
    expect(line.partialMonth).toBe(true)
    expect(line.plannedDays).toBe(13)
    expect(line.dailyRate).toBe(WAGE / 26)
    expect(line.salary).toBe((WAGE / 26) * 13)
    expect(line.deduction).toBe(0)
  })
})

// ── materialization follows the worker's own off day ─────────────────────────

describe('auto-disposition uses the worker`s own off day', () => {
  test('marks THEIR day off, and leaves the org`s idea of a weekend alone', async () => {
    const tue = await mkWorker('Tuesday Tara')
    await enrol(tue, WAGE, TUE)
    await materializeMonth(orgId, MONTH, 'seed')

    const rows = await AttendanceDay.find({ orgId, userId: tue.firebaseUid }).lean() as any[]
    const byDate = Object.fromEntries(rows.map(r => [r.date, r.disposition]))
    expect(byDate['2026-06-02']).toBe('weekly_off')   // Tuesday — hers
    expect(byDate['2026-06-07']).toBeNull()           // Sunday — not hers, so it queues
  })

  test('changing the off day re-dispositions AUTO rows on the next materialize, no backfill needed', async () => {
    const tara = await mkWorker('Tuesday Tara')
    await enrol(tara, WAGE, SUN)
    await materializeMonth(orgId, MONTH, 'seed')
    const before = await AttendanceDay.findOne({ orgId, userId: tara.firebaseUid, date: '2026-06-07' }).lean() as any
    expect(before.disposition).toBe('weekly_off')

    await WorkerWage.updateOne({ orgId, userId: tara.firebaseUid }, { $set: { weeklyOffDay: TUE } })
    await materializeMonth(orgId, MONTH, 'seed')

    const sunday = await AttendanceDay.findOne({ orgId, userId: tara.firebaseUid, date: '2026-06-07' }).lean() as any
    const tuesday = await AttendanceDay.findOne({ orgId, userId: tara.firebaseUid, date: '2026-06-02' }).lean() as any
    expect(sunday.disposition).toBeNull()             // no longer her day off
    expect(tuesday.disposition).toBe('weekly_off')    // now it is
  })

  test('a HUMAN-set disposition is never re-dispositioned by an off-day change', async () => {
    // This is why tomorrow's backlog fix must not bulk-mark weekly offs: a human mark is permanent
    // against the per-worker correction, so a blanket-Sunday pass would lock the wrong day in.
    const tara = await mkWorker('Tuesday Tara')
    await enrol(tara, WAGE, SUN)
    await materializeMonth(orgId, MONTH, 'seed')
    await AttendanceDay.updateOne(
      { orgId, userId: tara.firebaseUid, date: '2026-06-07' },
      { $set: { disposition: 'approved_leave', dispositionSource: 'human' } },
    )

    await WorkerWage.updateOne({ orgId, userId: tara.firebaseUid }, { $set: { weeklyOffDay: TUE } })
    await materializeMonth(orgId, MONTH, 'seed')

    const sunday = await AttendanceDay.findOne({ orgId, userId: tara.firebaseUid, date: '2026-06-07' }).lean() as any
    expect(sunday.disposition).toBe('approved_leave')   // untouched
  })

  test('off-day resolution is per DATE across a month boundary, not once per run', async () => {
    // Sunday off in June, Tuesday off from July. A window spanning both must use each date's own
    // effective row — using one month's value for the whole run is the silent-wrong-month bug.
    const tara = await mkWorker('Tuesday Tara')
    await enrol(tara, WAGE, SUN)
    await WorkerWage.create({
      orgId, userId: tara.firebaseUid, userName: tara.displayName,
      monthlyWage: WAGE, dailyHours: 8, effectiveMonth: '2026-07', weeklyOffDay: TUE, createdBy: 'seed',
    })
    await materializeRange(orgId, '2026-06-25', '2026-07-10', 'seed')

    const byDate = Object.fromEntries(
      (await AttendanceDay.find({ orgId, userId: tara.firebaseUid }).lean() as any[]).map(r => [r.date, r.disposition]),
    )
    expect(byDate['2026-06-28']).toBe('weekly_off')   // June Sunday
    expect(byDate['2026-06-30']).toBeNull()           // June Tuesday — not yet her day
    expect(byDate['2026-07-05']).toBeNull()           // July Sunday — no longer her day
    expect(byDate['2026-07-07']).toBe('weekly_off')   // July Tuesday
  })
})

// ── the bulk rate endpoint ───────────────────────────────────────────────────

describe('POST /api/reports/wages/bulk', () => {
  const bulk = (rows: any[], effectiveMonth = MONTH) =>
    pm().post('/api/reports/wages/bulk').send({ effectiveMonth, rows })

  test('is gated to the HR wages roles — not ops, not accountant', async () => {
    const ravi = await mkWorker('Ravi')
    const row = { userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN }
    expectDenied(await as({ roles: ['ops_manager'], orgId }).post('/api/reports/wages/bulk').send({ effectiveMonth: MONTH, rows: [row] }))
    expectDenied(await as({ roles: ['accountant'], orgId }).post('/api/reports/wages/bulk').send({ effectiveMonth: MONTH, rows: [row] }))
    expect((await hr().post('/api/reports/wages/bulk').send({ effectiveMonth: MONTH, rows: [row] })).status).toBe(200)
  })

  test('writes every row, including the new fields, and records who changed them', async () => {
    const ravi = await mkWorker('Ravi')
    const tara = await mkWorker('Tara')
    const res = await bulk([
      { userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN, absenceGraceDays: 2, shiftStart: 540 },
      { userId: tara.firebaseUid, monthlyWage: 18000, dailyHours: 12, weeklyOffDay: TUE, absenceGraceDays: 0 },
    ])
    expect(res.status).toBe(200)
    expect(res.body.saved).toBe(2)

    const r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(r.monthlyWage).toBe(WAGE)
    expect(r.weeklyOffDay).toBe(SUN)
    expect(r.absenceGraceDays).toBe(2)
    expect(r.shiftStart).toBe(540)
    expect(r.updatedBy).toBeTruthy()
  })

  test('a bad row fails alone — the good rows around it still save', async () => {
    const ravi = await mkWorker('Ravi')
    const tara = await mkWorker('Tara')
    const res = await bulk([
      { userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN },
      { userId: tara.firebaseUid, monthlyWage: 18000, dailyHours: 99, weeklyOffDay: SUN },   // hours out of range
    ])
    expect(res.status).toBe(200)
    expect(res.body.saved).toBe(1)
    const failed = res.body.results.find((x: any) => !x.ok)
    expect(failed.userId).toBe(tara.firebaseUid)
    expect(failed.error).toBe('wages_invalid')
    expect(await WorkerWage.countDocuments({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH })).toBe(1)
    expect(await WorkerWage.countDocuments({ orgId, userId: tara.firebaseUid, effectiveMonth: MONTH })).toBe(0)
  })

  test('stores a week off and shift start with NO salary — the row is created unpriced', async () => {
    // The bug this fixes: week off, shift start, hours and grace all live on the wage row, and the
    // row used to require a salary — so for 16 of the mill's 17 daily workers a week off could not
    // be saved at all, while the grid still reported a successful save.
    const ravi = await mkWorker('Ravi')
    const res = await bulk([{ userId: ravi.firebaseUid, dailyHours: 8, weeklyOffDay: SUN, shiftStart: 540 }])
    expect(res.status).toBe(200)
    expect(res.body.saved).toBe(1)

    const r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(r.weeklyOffDay).toBe(SUN)
    expect(r.shiftStart).toBe(540)
    // Unpriced, NOT priced at zero — 0 is a real salary that would pay ₹0 and clear the blocker.
    expect(r.monthlyWage == null).toBe(true)
  })

  test('an unpriced worker still BLOCKS the month close and is never paid a confident ₹0', async () => {
    const ravi = await mkWorker('Ravi')
    await bulk([{ userId: ravi.firebaseUid, dailyHours: 8, weeklyOffDay: SUN }])

    const items = await openItems(orgId, MONTH)
    expect(items.workersWithoutWage).toContain('Ravi')
    expect(hasBlockers(items)).toBe(true)

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userName === 'Ravi')!
    expect(line.missingWage).toBe(true)
    expect(line.earned).toBe(0)
    expect(line.netPayable).toBe(0)
  })

  test('a later save can add the salary without disturbing the off day already stored', async () => {
    const ravi = await mkWorker('Ravi')
    await bulk([{ userId: ravi.firebaseUid, dailyHours: 8, weeklyOffDay: SUN, shiftStart: 540 }])
    await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN, shiftStart: 540 }])

    const r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(r.monthlyWage).toBe(WAGE)
    expect(r.weeklyOffDay).toBe(SUN)
    expect(r.shiftStart).toBe(540)
    expect(await WorkerWage.countDocuments({ orgId, userId: ravi.firebaseUid })).toBe(1)   // upsert, not a second row
  })

  test('omitting monthlyWage leaves an existing salary alone; null clears it', async () => {
    // Three-state, same contract as shiftStart/weeklyOffDay. Without the "omitted leaves it alone"
    // half, any partial write would silently un-price a worker who was already priced.
    const ravi = await mkWorker('Ravi')
    await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN }])

    await bulk([{ userId: ravi.firebaseUid, dailyHours: 10, weeklyOffDay: SUN }])
    let r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(r.monthlyWage).toBe(WAGE)
    expect(r.dailyHours).toBe(10)

    await bulk([{ userId: ravi.firebaseUid, monthlyWage: null, dailyHours: 10, weeklyOffDay: SUN }])
    r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(r.monthlyWage == null).toBe(true)
  })

  test('rejects an out-of-range weekly off day rather than storing it', async () => {
    const ravi = await mkWorker('Ravi')
    const res = await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: 7 }])
    expect(res.body.saved).toBe(0)
    expect(res.body.results[0].error).toBe('wages_invalid')
  })

  test('writes User.wageType alongside the rate, as one per-row unit', async () => {
    const ravi = await mkWorker('Ravi')                          // seeded monthly
    await bulk([{ userId: ravi.firebaseUid, wageType: 'daily', monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN }])
    const u = await User.findOne({ orgId, firebaseUid: ravi.firebaseUid }).select('wageType').lean() as any
    expect(u.wageType).toBe('daily')
    // A type flip keeps the salary — under this model the type only chooses which formula divides it.
    const row = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(row.monthlyWage).toBe(WAGE)
  })

  test('the three-state contract holds: omit leaves, null clears, a number sets', async () => {
    const ravi = await mkWorker('Ravi')
    await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN, shiftStart: 540 }])

    // Omitted → untouched.
    await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8 }])
    let row = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(row.weeklyOffDay).toBe(SUN)
    expect(row.shiftStart).toBe(540)

    // Explicit null → cleared.
    await bulk([{ userId: ravi.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: null, shiftStart: null }])
    row = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid, effectiveMonth: MONTH }).lean() as any
    expect(row.weeklyOffDay).toBeUndefined()
    expect(row.shiftStart).toBeUndefined()
  })

  test('a row for a worker in another org is rejected, not paid here', async () => {
    const otherOrg = await makeOrg()
    const outsider = await makeUser(otherOrg, { displayName: 'Outsider' })
    const res = await bulk([{ userId: outsider.firebaseUid, monthlyWage: WAGE, dailyHours: 8, weeklyOffDay: SUN }])
    expect(res.body.saved).toBe(0)
    expect(res.body.results[0].error).toBe('unknown_worker')
  })

  test('a row with no salary ENROLS the worker, unpriced — it is not rejected and not ₹0', async () => {
    // Reversed deliberately (Shobhit, 2026-08-20). This used to be rejected so that a wage row —
    // which is what enrols someone into payroll — could never exist without a rate. The cost was
    // that week off and shift start, which live on the same row, could not be set until a salary
    // was agreed; 16 of 17 daily workers were stuck there, and the grid hid it behind a successful
    // save. Enrolling them unpriced is the trade: `workersWithoutWage` names them and blocks close,
    // so the gap is loud rather than invisible. See the "unpriced worker still BLOCKS" test above.
    const ravi = await mkWorker('Ravi')
    const res = await bulk([{ userId: ravi.firebaseUid, dailyHours: 8, weeklyOffDay: SUN }])
    expect(res.body.saved).toBe(1)
    const r = await WorkerWage.findOne({ orgId, userId: ravi.firebaseUid }).lean() as any
    expect(r.monthlyWage == null).toBe(true)
    expect(r.monthlyWage).not.toBe(0)
  })
})
