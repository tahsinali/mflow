import AttendancePunch from '../models/AttendancePunch'
import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import { wageForWorkerMonth, type ResolvedWage } from './wages'
import { otState, otEligible, submitOt, syncPendingOtMinutes, withdrawUnsettledOt, reopenApprovedIfReduced } from './otApproval'
import { isNonWorkingDay } from './calendarDay'

/** Empty by design — see recomputeDay: the only worker who can book an off-day shift as overtime is
 *  a daily one, and a daily worker observes no holidays. */
const NO_HOLIDAYS: Set<string> = new Set()

// Geo-fenced attendance: the geometry, the local-time arithmetic, and the derivation of a day
// from its raw punches. Everything here is server-side on purpose — see AttendancePunch for why
// neither the timestamp nor the verdict may come from the client.

export interface AttendanceSettings {
  enabled: boolean
  lat?: number
  lng?: number
  radiusM: number
  minAccuracyM: number
  shiftStartMinutes: number
  shiftEndMinutes: number
  arrivalGraceMinutes: number
  otThresholdMinutes: number
  enforceRadius: boolean
  requireLocation: boolean
  absenceDivisor: number
  otMultiplier: number
  timezone: string
}

// Defaults are the ones a small Indian mill can run on unchanged; every one is overridable from
// Setup so the payroll rules never require a deploy to tune (design decision 7).
const DEFAULTS: AttendanceSettings = {
  enabled: false,
  radiusM: 200,          // generous: a metal-roofed mill gives 50–200m of GPS error
  minAccuracyM: 500,     // a fix worse than this is 'unknown', never 'outside'
  shiftStartMinutes: 9 * 60,
  shiftEndMinutes: 18 * 60,
  arrivalGraceMinutes: 15,
  otThresholdMinutes: 30,
  enforceRadius: true,    // refuse confirmed-outside punches
  requireLocation: true,  // and refuse punches with no usable fix — see punchDecision
  absenceDivisor: 26,
  otMultiplier: 1,
  timezone: 'Asia/Kolkata',
}

export async function attendanceSettings(orgId: string): Promise<AttendanceSettings> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.attendance settings.timezone').lean() as any
  const a = org?.settings?.attendance ?? {}
  return {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== null)),
    timezone: org?.settings?.timezone || DEFAULTS.timezone,
  } as AttendanceSettings
}

// ── geometry ─────────────────────────────────────────────────────────────────

const R_EARTH_M = 6371008.8

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)))
}

export interface GeoInput { lat?: number | null; lng?: number | null; accuracyM?: number | null }
export interface GeoVerdict { verdict: 'inside' | 'outside' | 'unknown'; distanceM?: number }

// Classify a punch's location. Never throws and never rejects — the worst outcome is 'unknown',
// which queues a review rather than blocking the worker (design decision 1).
export function classifyLocation(s: AttendanceSettings, geo: GeoInput): GeoVerdict {
  const { lat, lng, accuracyM } = geo
  const hasFix = typeof lat === 'number' && typeof lng === 'number' &&
    Number.isFinite(lat) && Number.isFinite(lng)
  const fenceSet = typeof s.lat === 'number' && typeof s.lng === 'number'
  // No fix, no fence configured yet, or a fix too vague to mean anything → we genuinely do not
  // know where this person was. Do not guess, and above all do not call it 'outside'.
  if (!hasFix || !fenceSet) return { verdict: 'unknown' }
  if (typeof accuracyM === 'number' && Number.isFinite(accuracyM) && accuracyM > s.minAccuracyM) {
    return { verdict: 'unknown', distanceM: Math.round(haversineM(lat!, lng!, s.lat!, s.lng!)) }
  }
  const distanceM = Math.round(haversineM(lat!, lng!, s.lat!, s.lng!))
  return { verdict: distanceM <= s.radiusM ? 'inside' : 'outside', distanceM }
}

// Whether a classified punch is allowed through. Separated from classifyLocation and kept pure so
// the enforcement policy is testable on its own.
//
// History: Phase 1 shipped with no enforcement at all — location classified a punch but never
// refused it, so a bad GPS fix could never lock an honest worker out at the gate. On 2026-08-05
// Tahsin asked for confirmed-outside punches to be refused outright, accepting that risk. The
// permissive behaviour is still one settings toggle away.
//
// `unknown` is kept as a separate reason from `outside` — "we could not read your location" and
// "you are demonstrably 8 km away" are different things to tell a worker — but as of 2026-08-05
// both are refused by default. Allowing `unknown` through left a one-tap bypass (switch location
// off, punch from anywhere), which defeats the fence; MillStory verified a good fix under the
// mill's metal roof, so the "GPS dies indoors" argument for permitting it doesn't hold there.
//
// The residual cost is real and worth remembering when reading the review queue: a worker WITH
// location enabled but a fix vaguer than `minAccuracyM` also classifies `unknown` and is refused.
// If that starts happening to honest workers, RAISE `minAccuracyM` — that makes more real fixes
// count as usable and judged by distance, instead of being discarded as no-location.
export interface PunchDecision { allowed: boolean; reason?: 'outside_fence' | 'location_required' }

export function punchDecision(s: AttendanceSettings, v: GeoVerdict): PunchDecision {
  if (s.enforceRadius && v.verdict === 'outside') return { allowed: false, reason: 'outside_fence' }
  if (s.requireLocation && v.verdict === 'unknown') return { allowed: false, reason: 'location_required' }
  return { allowed: true }
}

// ── local time ───────────────────────────────────────────────────────────────

// Local calendar date as 'YYYY-MM-DD'. en-CA formats exactly that way.
export function localDateKey(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at)
}

// Minutes since local midnight. hourCycle h23 avoids the '24:00' some ICU builds emit for midnight.
export function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at)
  const h = Number(parts.find(p => p.type === 'hour')?.value ?? 0)
  const m = Number(parts.find(p => p.type === 'minute')?.value ?? 0)
  return h * 60 + m
}

// ── day derivation ───────────────────────────────────────────────────────────

interface Session { dateKey: string; inAt: Date; outAt?: Date; punches: any[] }

// Pair a time-ordered punch stream into sessions. A session is attributed to the local date of
// its punch-IN, so a shift crossing midnight stays one day (see AttendanceDay).
export function pairSessions(punches: any[], timeZone: string): { sessions: Session[]; orphanOuts: any[] } {
  const sessions: Session[] = []
  const orphanOuts: any[] = []
  let open: Session | null = null
  for (const p of punches) {
    if (p.type === 'in') {
      // An 'in' while one is already open means the previous session was never closed. Keep it
      // (unclosed) so the day is flagged, and start the new one.
      if (open) sessions.push(open)
      open = { dateKey: localDateKey(p.at, timeZone), inAt: p.at, punches: [p] }
    } else {
      if (!open) { orphanOuts.push(p); continue }
      open.outAt = p.at
      open.punches.push(p)
      sessions.push(open)
      open = null
    }
  }
  if (open) sessions.push(open)
  return { sessions, orphanOuts }
}

function scheduledMinutes(s: AttendanceSettings): number {
  const span = s.shiftEndMinutes - s.shiftStartMinutes
  return span > 0 ? span : span + 1440   // shift wrapping past midnight
}

/**
 * How long this worker works before a minute counts as overtime.
 *
 * The rule (Shobhit, 2026-08-11): the monthly wage covers the worker's STIPULATED hours, and
 * overtime starts after those. So the baseline is the worker's own `dailyHours`, not the org's
 * shift window — the window is when the mill is open, which is a different question from how long
 * any one person is paid to be there.
 *
 * Before this, the baseline was the org window for everybody while the OT *rate* was per-worker,
 * which meant a 12-hour worker booked 3 hours of "overtime" every single day: ~90 h/month of
 * approvals for hours that were simply their shift.
 *
 * The fallback is the ORG WINDOW, never a hardcoded 8. A row that never had `dailyHours` set is a
 * row nobody has made a decision about, and defaulting it to 8 would hand those workers an hour of
 * daily overtime as a side effect of a schema default. `dailyHoursExplicit` is what tells the two
 * apart — see services/wages.ts.
 *
 * NOTE this is only the LENGTH of the stipulated day. WHETHER anything past it counts as overtime
 * at all is a separate question, answered by `otEligible` — a monthly employee clears this baseline
 * routinely and still books nothing.
 *
 * Takes the ALREADY-RESOLVED wage rather than fetching one. `recomputeDay` needs the same row for
 * three separate questions (this, the shift start, and — before the eligibility gate — the pay
 * model), and each of those used to run its own `wageForWorkerMonth`; on a hot path that runs on
 * every punch that was three copies of one query.
 */
function otBaselineMinutes(wage: ResolvedWage | null, s: AttendanceSettings): number {
  return wage?.dailyHoursExplicit ? wage.dailyHours * 60 : scheduledMinutes(s)
}

/**
 * When THIS worker's fixed shift starts, in minutes since local midnight — for late-arrival
 * detection only (`late_in`, below). `dailyHours` covers shift LENGTH and is already per-worker;
 * this is the other half, WHEN it starts, which until now was a single org-wide clock time for
 * everyone regardless of their actual fixed hours.
 *
 * Falls back to the org window (`s.shiftStartMinutes`) when unset — never a hardcoded time. A row
 * with no `shiftStart` is one nobody has assigned a fixed shift to yet, and the org's default
 * window is the best available answer, exactly as `otBaselineMinutes` falls back for shift length.
 */
function shiftStartMinutesFor(wage: ResolvedWage | null, s: AttendanceSettings): number {
  return wage?.shiftStart ?? s.shiftStartMinutes
}

/**
 * How long an open punch-in has to run before we treat it as FORGOTTEN rather than ongoing.
 *
 * This exists because a worker who never punches out reads as `state: 'in'` forever, which
 * silently switches off their punch-in nudge — so the person most likely to forget is exactly the
 * person who stops being reminded.
 *
 * Deliberately an ELAPSED DURATION, never a wall-clock cutoff (Shobhit, 2026-08-12): overtime
 * routinely runs past midnight, and any "stale after 23:00" style rule would tell someone who
 * clocked on at 20:00 that they hadn't punched in — while they were standing at the machine.
 *
 * The threshold is the worker's own stipulated day PLUS a full org shift. To still be genuinely
 * working at that point they would have had to complete their entire day and another whole shift
 * on top; past that, "forgot to punch out" is overwhelmingly the likelier explanation. Derived
 * from existing config rather than a magic number, and it scales with the worker: 21h for someone
 * on a 12-hour day, 17h on an 8-hour one.
 */
export async function openSessionStaleAfterMs(
  orgId: string, userId: string, date: string, s: AttendanceSettings,
): Promise<number> {
  const stipulated = otBaselineMinutes(await wageForWorkerMonth(orgId, userId, date.slice(0, 7)), s)
  return (stipulated + scheduledMinutes(s)) * 60_000
}

// Recompute one worker-day from its punches and upsert the AttendanceDay. Overwrites every
// derived field; never touches `resolution` or `history`.
//
// A ±36h window around the date is queried rather than an exact local-midnight range: it is
// timezone-arithmetic-free and still catches a session that opened late the previous evening or
// closed in the small hours. Sessions are then filtered to those whose punch-in falls on `date`.
export async function recomputeDay(orgId: string, userId: string, date: string, actorUid: string) {
  const s = await attendanceSettings(orgId)
  const base = new Date(`${date}T00:00:00Z`)
  if (isNaN(base.getTime())) return null
  const from = new Date(base.getTime() - 36 * 3600 * 1000)
  const to = new Date(base.getTime() + 60 * 3600 * 1000)

  // `rejected: { $ne: true }` is load-bearing: a refused attempt must never pair into a session and
  // become worked time. $ne rather than false so rows written before the field existed still count.
  const punches = await AttendancePunch.find({ orgId, userId, rejected: { $ne: true }, at: { $gte: from, $lte: to } })
    .sort({ at: 1 }).lean() as any[]

  const { sessions, orphanOuts } = pairSessions(punches, s.timezone)
  const mine = sessions.filter(x => x.dateKey === date)
  const myOrphans = orphanOuts.filter(p => localDateKey(p.at, s.timezone) === date)

  // No punches at all on this date → nothing to record. "Absent" is a payroll-time judgement
  // (Phase 2), not something a missing row should assert on its own.
  if (mine.length === 0 && myOrphans.length === 0) return null

  const exceptions: { code: string; detail: string }[] = []
  let workedMinutes = 0
  for (const sess of mine) {
    if (!sess.outAt) {
      exceptions.push({ code: 'missing_out', detail: 'Punched in but never punched out.' })
      continue
    }
    workedMinutes += Math.max(0, Math.round((sess.outAt.getTime() - sess.inAt.getTime()) / 60000))
  }
  for (const _ of myOrphans) {
    exceptions.push({ code: 'out_without_in', detail: 'Punched out with no matching punch in.' })
  }

  const dayPunches = [...mine.flatMap(x => x.punches), ...myOrphans]
  const outside = dayPunches.filter(p => p.verdict === 'outside')
  if (outside.length) {
    const worst = Math.max(...outside.map(p => p.distanceM ?? 0))
    exceptions.push({ code: 'geo_outside', detail: `Marked ${worst} m from the mill.` })
  }
  if (dayPunches.some(p => p.verdict === 'unknown')) {
    exceptions.push({ code: 'geo_unknown', detail: 'Location was unavailable for at least one punch.' })
  }

  const firstInAt = mine.length ? mine[0].inAt : undefined
  const closed = mine.filter(x => x.outAt)
  const lastOutAt = closed.length ? closed[closed.length - 1].outAt : undefined

  // ONE wage lookup for the whole recompute — the late-arrival clock and the overtime baseline are
  // both fields on the same row, and this runs on every punch.
  const wage = await wageForWorkerMonth(orgId, userId, date.slice(0, 7))

  if (firstInAt) {
    const shiftStart = shiftStartMinutesFor(wage, s)
    if (localMinutes(firstInAt, s.timezone) > shiftStart + s.arrivalGraceMinutes) {
      exceptions.push({ code: 'late_in', detail: 'Arrived after the grace period.' })
    }
  }

  // Overtime is a DAILY-WAGE entitlement only — a monthly salary already covers the month, so a
  // salaried employee staying late earns nothing extra and books nothing here. See otEligible.
  // Resolved off `User.wageType`, NOT off `wage` above: someone can be typed daily before anyone has
  // entered their rate, and "no rate row yet" must not read as "monthly".
  const eligibleForOt = await otEligible(orgId, userId)

  // A shift worked on a NON-WORKING day — the worker's own weekly off, or a named holiday — is
  // overtime in its ENTIRETY (Shobhit, 2026-09-07). The day is not in their working-day
  // denominator, so none of it is already covered by the monthly wage; every minute of it is extra.
  //
  // Two things are deliberately different from the ordinary weekday rule below:
  //   - the baseline is ZERO, not `dailyHours` — an 8-hour Sunday is 8 hours of overtime, not 0;
  //   - `otThresholdMinutes` does NOT apply. The threshold exists so that punching out seven
  //     minutes late doesn't create an approval task; a 20-minute shift on a rest day is not a
  //     rounding error, it is a day somebody was called in for, and swallowing it forfeits real pay.
  //
  // Holidays are deliberately NOT consulted. Overtime is daily-wage-only (otEligible, just above),
  // and a DAILY worker observes no holidays — a holiday is an ordinary working day for them
  // (Shobhit, 2026-09-07). So the only date that can turn a whole shift into overtime is their own
  // weekly off. That also takes an Organization read off the punch hot path, which runs on every
  // single punch event.
  const offDay = isNonWorkingDay(date, wage?.weeklyOffDay, NO_HOLIDAYS, false)

  // Overtime only counts past the threshold, so punching out seven minutes late does not create
  // an approval task for two people. The baseline is the worker's own stipulated day — see
  // otBaselineMinutes.
  const overBy = workedMinutes - otBaselineMinutes(wage, s)
  const derivedOtMinutes = !eligibleForOt ? 0
    : offDay ? workedMinutes
    : (overBy > s.otThresholdMinutes ? overBy : 0)

  const existing = await AttendanceDay.findOne({ orgId, userId, date }).lean() as any

  // Hand-marked overtime is human-owned, exactly like a human disposition: a recompute records what
  // the punches say but never overwrites what a person typed. Without this, one stray punch on a
  // hand-marked no-punch day would silently erase the minutes somebody entered.
  const humanOt = existing?.otSource === 'human'
  // An INELIGIBLE worker's existing overtime is frozen, not erased. The gate is not retroactive
  // (see otEligible): 16 unsettled monthly-worker submissions existed when it shipped, and zeroing
  // `otMinutes` underneath them would leave `otDecision.state: 'pending'` proposing minutes the day
  // no longer shows — unapprovable, unrejectable, and still blocking the month close. They keep
  // their recorded minutes and are settled by a human through the normal queue. Same carve-out
  // shape as `humanOt`: a recompute records what the punches say, but never overwrites a number a
  // decision has already been attached to.
  const frozenOt = humanOt || (!eligibleForOt && (existing?.otMinutes ?? 0) > 0)
  const otMinutes = frozenOt ? (existing?.otMinutes ?? 0) : derivedOtMinutes
  // A recompute must never overwrite a decision that has already been made. Once resolved, a day
  // stays resolved until a reviewer acts again — and a day a supervisor deliberately marked absent
  // stays absent, however the raw punches happen to pair up.
  const reviewState = existing?.resolution?.at ? 'resolved' : (exceptions.length ? 'open' : 'clean')
  const status = existing?.resolution?.action === 'marked_absent'
    ? 'absent'
    : (exceptions.length ? 'irregular' : 'present')

  // Punches on a date prove presence, so an AUTO disposition is corrected here rather than waiting
  // for the next materialization pass — otherwise a worker who did punch sits in the supervisor's
  // queue until someone happens to open the month grid. A HUMAN disposition is never touched: the
  // same guarantee that protects `resolution` above. A day the supervisor deliberately marked
  // absent stays absent even if punches later appear; that is their call to revisit, not ours.
  const autoDisposition = existing?.dispositionSource === 'human'
    ? {}
    : { disposition: 'present', dispositionSource: 'auto' }

  const day = await AttendanceDay.findOneAndUpdate(
    { orgId, userId, date },
    {
      $set: {
        userName: dayPunches[0]?.userName ?? existing?.userName ?? '',
        firstInAt, lastOutAt, workedMinutes, otMinutes,
        status, exceptions, reviewState,
        ...autoDisposition,
      },
      $setOnInsert: { orgId, userId, date, isTest: false, createdBy: actorUid },
    },
    { upsert: true, new: true },
  )

  // ── overtime: submit once, on the settle ───────────────────────────────────
  // Auto-derived overtime is NOT auto-paid (design §4): it enters the same approval queue as
  // hand-marked overtime and fires the same email. The whole difficulty is that this function runs
  // on EVERY punch event, so the submission has to be raised exactly once per day. See submitOt for
  // how the once-ness is enforced (an atomic filter, not a flag in this process).
  //
  // Hand-marked overtime is left entirely alone here — the OT route owns its submission and its
  // state, and re-running a recompute must not resubmit or re-mail it.
  // `frozenOt`, not `humanOt`: an ineligible worker's day must not be resubmitted, re-synced or
  // withdrawn by a recompute either — every branch below writes to `otDecision`, which is exactly
  // what "the gate is not retroactive" forbids.
  if (!frozenOt && eligibleForOt) {
    // A correction that drops the derived minutes below what was already APPROVED: an approved
    // decision otherwise survives every recompute (it's a human's, and settled), but a recompute
    // that keeps rewriting `otMinutes` underneath it would let the month go on paying for overtime
    // the punches no longer show, with nothing blocking close and nothing flagging it. Reopens for
    // re-approval rather than clamping silently — see reopenApprovedIfReduced. Checked BEFORE the
    // pending/sent_back branches below since this is the one case where the day starts `approved`,
    // not unsettled.
    if (otState(existing) === 'approved') {
      await reopenApprovedIfReduced(orgId, userId, date, otMinutes, actorUid)
    }
    if (otMinutes > 0) {
      // Settled = the day has a closing punch-out. A still-open session contributes no worked
      // minutes, so in practice otMinutes > 0 already implies one, but the check is explicit
      // because "the closing punch-out" is the trigger the design names.
      if (lastOutAt) await submitOt(orgId, userId, date, otMinutes, { uid: actorUid, name: '' }, 'auto')
      // Already in the queue (including a day this same call just reopened above): keep the
      // proposed amount honest as later punches land, silently.
      await syncPendingOtMinutes(orgId, userId, date, otMinutes)
    } else if (otState(existing) === 'pending' || otState(existing) === 'sent_back') {
      // The overtime went away (a correction, a punch withdrawn). An unsettled submission for
      // minutes that no longer exist would block close with nothing an approver could act on.
      await withdrawUnsettledOt(orgId, userId, date)
    }
  }

  return day
}

// Recompute every date a punch could have landed on. A punch just after midnight belongs to the
// previous day's session, so both neighbours are refreshed.
export async function recomputeAround(orgId: string, userId: string, at: Date, actorUid: string) {
  const s = await attendanceSettings(orgId)
  const keys = new Set([
    localDateKey(new Date(at.getTime() - 24 * 3600 * 1000), s.timezone),
    localDateKey(at, s.timezone),
  ])
  for (const k of keys) await recomputeDay(orgId, userId, k, actorUid)
}
