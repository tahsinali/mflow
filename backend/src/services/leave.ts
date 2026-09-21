import LeaveLedger from '../models/LeaveLedger'
import Organization from '../models/Organization'
import {
  effectiveWageRows, enrolledWorkers, employedInRange, monthBounds, orgToday,
  type EnrolledWorker,
} from './attendanceCalendar'
import { wageTypesForWorkers } from './wages'

// Casual and annual leave balances, for MONTHLY employees.
//
// A balance is never stored — it is the sum of LeaveLedger, always (see that model for why). This
// file owns the three things that write to it: the monthly accrual, a day taken, and a day given
// back.

// THE LIST OF LEAVE TYPES, and the only place it is written down.
//
// Adding one is deliberately a one-line change here plus a label on the frontend. It used to be
// far more than that: a balance was a literal `{ casual, annual }` and every consumer destructured
// it, so `sick` (added 2026-09-21, Shobhit) touched eighteen call sites. Everything below is now
// keyed by type and loops, so a fourth type — bereavement, maternity — costs this line, the two
// schema enums (LeaveLedger.type, AttendanceDay.leaveType/leaveRequest.type), a rate field on
// Organization + WorkerWage, and a display label.
export type LeaveType = 'casual' | 'annual' | 'sick'
export const LEAVE_TYPES: LeaveType[] = ['casual', 'annual', 'sick']

/** The org-settings field holding a type's accrual rate, and the per-worker override field on
 *  WorkerWage — the same name on both by convention, so neither has to be enumerated. */
export const rateField = (type: LeaveType) => `${type}PerMonth` as const

/** Days per month, per type. A rate of 0 is meaningful: that type accrues nothing. */
export type LeaveRates = Record<LeaveType, number>

export const zeroRates = (): LeaveRates =>
  Object.fromEntries(LEAVE_TYPES.map(t => [t, 0])) as LeaveRates

export interface LeavePolicy {
  /** Org-default accrual rates. Per-worker overrides live on WorkerWage — see ratesForMonth. */
  rates: LeaveRates
  /** 'YYYY-MM'. No accrual happens at all until this is set — see accrueThrough. */
  accrualFrom?: string
  wfhBackdateDays: number
}

export async function leavePolicy(orgId: string): Promise<LeavePolicy> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.leave').lean() as any
  const l = org?.settings?.leave ?? {}
  return {
    rates: Object.fromEntries(
      LEAVE_TYPES.map(t => [t, Number(l[rateField(t)] ?? 0)]),
    ) as LeaveRates,
    accrualFrom: l.accrualFrom || undefined,
    wfhBackdateDays: Number(l.wfhBackdateDays ?? 7),
  }
}

/** Does this org accrue anything at all? Rates with no `accrualFrom` credit nothing, forever —
 *  surfaced as a misconfiguration rather than left silent (services/payroll.ts openItems). */
export const hasAnyRate = (policy: LeavePolicy): boolean =>
  LEAVE_TYPES.some(t => policy.rates[t] > 0)

/** Is this org actually running leave balances?
 *
 *  Gated on `accrualFrom` — the same switch that turns accrual on — so an org that has not adopted
 *  the feature behaves exactly as it did before it shipped: paid leave needs no type, debits
 *  nothing, and costs nothing. Without this gate the deploy would make a leave type mandatory on
 *  every approved-leave day for every org, including the ones with no policy for it to draw on,
 *  which is a new required field for no benefit.
 *
 *  Rates alone are NOT enough to switch it on: rates with no floor accrue nothing at all (see
 *  accrueThrough), so requiring a type then would debit balances that nothing ever credits. That
 *  combination is surfaced instead — services/payroll.ts openItems leaveAccrualUnconfigured. */
export async function leaveTrackingEnabled(orgId: string): Promise<boolean> {
  return trackingFromPolicy(await leavePolicy(orgId))
}

/** The same question answered off a policy already in hand — for a caller that has just read one
 *  and must not read it again (routes/attendance.ts /me/today). One definition of "leave is on",
 *  so a screen can never disagree with the route that would refuse it. */
export const trackingFromPolicy = (policy: LeavePolicy): boolean => Boolean(policy.accrualFrom)

const DAY_MS = 86_400_000
const monthOf = (date: string) => date.slice(0, 7)
const daysBetween = (from: string, to: string) =>
  Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1

/** Step back one month from a 'YYYY-MM'. */
export function prevMonth(month: string): string {
  const d = new Date(Date.parse(`${month}-01T00:00:00Z`))
  d.setUTCMonth(d.getUTCMonth() - 1)
  return d.toISOString().slice(0, 7)
}

/** Inclusive list of 'YYYY-MM' between two months. */
export function eachMonth(from: string, to: string): string[] {
  const out: string[] = []
  if (from > to) return out
  let m = from
  // Bounded so a bad `accrualFrom` can never walk the loop forever; 600 months is 50 years.
  for (let i = 0; i < 600 && m <= to; i++) { out.push(m); m = nextMonth(m) }
  return out
}

function nextMonth(month: string): string {
  const d = new Date(Date.parse(`${month}-01T00:00:00Z`))
  d.setUTCMonth(d.getUTCMonth() + 1)
  return d.toISOString().slice(0, 7)
}

/**
 * What one month accrues for one worker.
 *
 * A month the worker was employed for in FULL accrues the full rate. A partial month — they joined
 * or left partway through — accrues pro-rata on calendar days, rounded DOWN to the nearest half day.
 * Rounding down rather than to-nearest so the mill never credits leave that was not earned; half-day
 * granularity because a leave balance is taken in whole days and thirds of a day are noise.
 *
 * This is the one knob here most likely to be argued about later, which is exactly why it is one
 * pure function with its own tests rather than three lines inlined in the loop below.
 */
export function accrualForMonth(perMonth: number, employedDays: number, monthDays: number): number {
  if (!(perMonth > 0) || employedDays <= 0 || monthDays <= 0) return 0
  if (employedDays >= monthDays) return perMonth
  return Math.floor((perMonth * employedDays / monthDays) * 2) / 2
}

/** Per-worker accrual rates in force for `month`, falling back to the org policy where a worker has
 *  no override. Undefined on the wage row means "use the org default"; an explicit 0 does not. */
async function ratesForMonth(
  orgId: string, month: string, policy: LeavePolicy,
): Promise<Map<string, LeaveRates>> {
  const out = new Map<string, LeaveRates>()
  for (const row of await effectiveWageRows(orgId, month)) {
    if (!row.userId) continue
    out.set(String(row.userId), Object.fromEntries(LEAVE_TYPES.map(t => {
      const own = row[rateField(t)]
      return [t, own == null ? policy.rates[t] : Number(own)]
    })) as LeaveRates)
  }
  return out
}

export interface AccrualResult { credited: number; months: number; workers: number; blocked?: 'no_accrual_from' }

/**
 * Credit every FULLY-ELAPSED month that has not been credited yet, for every monthly employee.
 *
 * Leave is earned in arrears: a month is credited once it has finished, never in advance. The last
 * creditable month is therefore the one before the org's current month.
 *
 * DRIVEN ON READ, not on a timer — the same decision, for the same reason, as day materialization
 * (services/attendanceCalendar.ts): Cloud Run recycles instances, and one missed setInterval tick
 * would skip a month's credit permanently with nothing to notice it. Opening the Leave tab, the
 * month grid or the payout reconstructs whatever is missing.
 *
 * Idempotent through the unique index on (orgId, userId, type, month) for kind 'accrual'. Two
 * readers racing is the normal case, so a duplicate key is the expected outcome and is swallowed,
 * exactly as materializeRange swallows it.
 *
 * Accrues NOTHING until `settings.leave.accrualFrom` is set, and says so. Without that floor the
 * first read walks back to each worker's joining month and hands the whole roster a windfall — the
 * failure `attendance.dispositionsFrom` was added to stop after the 2026-08-06 deploy. A missing
 * floor is surfaced (services/payroll.ts openItems), never guessed at.
 */
export async function accrueThrough(orgId: string, actorUid: string): Promise<AccrualResult> {
  const policy = await leavePolicy(orgId)
  if (!policy.accrualFrom) return { credited: 0, months: 0, workers: 0, blocked: 'no_accrual_from' }

  const lastMonth = prevMonth(monthOf(await orgToday(orgId)))
  if (policy.accrualFrom > lastMonth) return { credited: 0, months: 0, workers: 0 }

  const workers = await enrolledWorkers(orgId)
  if (!workers.length) return { credited: 0, months: 0, workers: 0 }

  // Monthly only. A daily wager's leave already pays nothing, so a balance would price nothing.
  const wageTypes = await wageTypesForWorkers(orgId, workers.map(w => w.userId))
  const monthly = workers.filter(w => (wageTypes.get(w.userId) ?? 'monthly') === 'monthly')
  if (!monthly.length) return { credited: 0, months: 0, workers: 0 }

  const months = eachMonth(policy.accrualFrom, lastMonth)

  // What is already credited, in one query — so the common case (nothing new to do) costs one read
  // and no writes, however often a page is opened.
  const existing = await LeaveLedger.find({
    orgId, kind: 'accrual', month: { $gte: policy.accrualFrom, $lte: lastMonth },
  }).select('userId type month').lean() as any[]
  const done = new Set(existing.map(r => `${r.userId}|${r.type}|${r.month}`))

  const docs: any[] = []
  for (const month of months) {
    const rates = await ratesForMonth(orgId, month, policy)
    const { first, last } = monthBounds(month)
    const monthDays = daysBetween(first, last)

    for (const w of monthly) {
      if (!employedInRange(w, first, last)) continue
      const employedDays = employedDaysIn(w, first, last)
      const rate = rates.get(w.userId) ?? policy.rates

      for (const type of LEAVE_TYPES) {
        if (done.has(`${w.userId}|${type}|${month}`)) continue
        const days = accrualForMonth(rate[type], employedDays, monthDays)
        // A zero accrual writes no row on purpose: it records nothing, and writing it would claim
        // the (worker, type, month) slot so a policy set later could never backfill that month.
        if (days <= 0) continue
        docs.push({
          orgId, userId: w.userId, userName: w.userName, type, kind: 'accrual',
          days, month, isTest: false, createdBy: actorUid,
          note: employedDays < monthDays ? `pro-rata, ${employedDays}/${monthDays} days employed` : '',
        })
      }
    }
  }

  if (!docs.length) return { credited: 0, months: months.length, workers: monthly.length }

  try {
    await LeaveLedger.insertMany(docs, { ordered: false })
  } catch (err: any) {
    // Another reader credited the same month between our read and our write. The index did its job
    // and the row exists either way, so this is not a failure of the page that triggered it.
    const writeErrors = err?.writeErrors ?? []
    const onlyDuplicates = err?.code === 11000 ||
      (writeErrors.length > 0 && writeErrors.every((e: any) => (e?.err?.code ?? e?.code) === 11000))
    if (!onlyDuplicates) throw err
  }
  return { credited: docs.length, months: months.length, workers: monthly.length }
}

/** Calendar days of [first, last] this worker was actually employed for. */
function employedDaysIn(w: EnrolledWorker, first: string, last: string): number {
  const from = w.joinedOn && w.joinedOn > first ? w.joinedOn : first
  const to = w.leftOn && w.leftOn < last ? w.leftOn : last
  return from > to ? 0 : daysBetween(from, to)
}

/** Days available, per type. Keyed rather than named so a new type needs no consumer change —
 *  and so nobody can read a balance for a type that does not exist. */
export type LeaveBalance = Record<LeaveType, number>

const zeroBalance = (): LeaveBalance => zeroRates()

/** userId -> balance, summed from the ledger. Pass `userIds` to scope it; omit for the whole org. */
export async function balancesFor(orgId: string, userIds?: string[]): Promise<Map<string, LeaveBalance>> {
  const match: any = { orgId }
  if (userIds) {
    if (!userIds.length) return new Map()
    match.userId = { $in: userIds }
  }
  const rows = await LeaveLedger.aggregate([
    { $match: match },
    { $group: { _id: { userId: '$userId', type: '$type' }, days: { $sum: '$days' } } },
  ])
  const out = new Map<string, LeaveBalance>()
  for (const r of rows) {
    const uid = String(r._id.userId)
    const cur = out.get(uid) ?? zeroBalance()
    // A row for a type no longer in LEAVE_TYPES is ignored rather than crashing a whole roster's
    // balances: retiring a type must not make history unreadable.
    if (LEAVE_TYPES.includes(r._id.type)) cur[r._id.type as LeaveType] = r.days
    out.set(uid, cur)
  }
  return out
}

export const balanceFor = async (orgId: string, userId: string): Promise<LeaveBalance> =>
  (await balancesFor(orgId, [userId])).get(userId) ?? zeroBalance()

/**
 * Record that an attendance day was taken as leave, replacing whatever was recorded for that day
 * before.
 *
 * Delete-then-insert rather than a compensating entry: the unique index on `dayId` is what
 * guarantees one day costs one day, and it only stays meaningful if a day has at most one live
 * debit. The history of the decision lives on the AttendanceDay's own append-only `history`, which
 * is where a reader looks for it.
 *
 * A BALANCE IS ALLOWED TO GO NEGATIVE (Shobhit, 2026-08-27). Leave is granted on the approver's
 * judgement, not on what the ledger says — so this never refuses, never converts the day to unpaid,
 * and never changes the pay math. A negative balance is surfaced, not enforced.
 */
export async function debitLeaveDay(day: {
  _id: any; orgId: string; userId: string; userName?: string; date: string;
}, type: LeaveType, actorUid: string): Promise<void> {
  await LeaveLedger.deleteMany({ orgId: day.orgId, kind: 'debit', dayId: day._id })
  await LeaveLedger.create({
    orgId: day.orgId, userId: day.userId, userName: day.userName ?? '',
    type, kind: 'debit', days: -1,
    month: monthOf(day.date), date: day.date, dayId: day._id,
    isTest: false, createdBy: actorUid,
  })
}

/** Give the day back — the day stopped being leave, so it stops costing a balance. */
export async function clearLeaveDay(orgId: string, dayId: any): Promise<void> {
  await LeaveLedger.deleteMany({ orgId, kind: 'debit', dayId })
}

/** Workers whose balance has gone below zero. A WARNING on the payout, never a blocker — the
 *  balance is allowed to go negative by design, and a month must not be unclosable because of it. */
export async function negativeBalances(orgId: string, userIds: string[]): Promise<string[]> {
  const balances = await balancesFor(orgId, userIds)
  return [...balances.entries()]
    .filter(([, b]) => LEAVE_TYPES.some(t => b[t] < 0))
    .map(([uid]) => uid)
}
