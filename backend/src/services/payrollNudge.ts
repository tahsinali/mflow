import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import { esc, resolveRoleRecipients, sendResendEmail } from './email'
import { attendanceSettings } from './attendance'
import { materializeQueueWindow, orgToday, shiftDate } from './attendanceCalendar'
import { monthBounds } from './payroll'

// Payroll nudges — DELIVERY ONLY. Nothing here is load-bearing for correctness.
//
// That split matters. Materialization runs lazily whenever the queue or the grid is opened
// (services/attendanceCalendar.ts), precisely because this sweep cannot be trusted to run: it is a
// setInterval on a Cloud Run instance that gets recycled, so a missed tick is normal and invisible.
// If a day's absences depended on this firing, a payroll month would quietly be missing them. Here
// the worst case of a missed tick is an email nobody got.
//
// Two nudges:
//   1. Daily — the supervisor's queue has aged. The daily habit lapsing is what turns month close
//      back into guesswork, so it's chased early rather than discovered on the 30th.
//   2. Month end — the final reminder that overtime is still undecided. Close refuses while any
//      remains, so this is the warning before that becomes a blocked payout.

// Don't nag over a single day's lag — a supervisor clearing yesterday's queue this afternoon is the
// system working. Chase only once something has genuinely been left behind.
const BACKLOG_NUDGE_DAYS = 3
// The window in which "close the overtime" is actionable: the last days of the month plus the first
// week of the next, which is when the month is actually being closed.
const OT_NUDGE_FROM_DAY_OF_MONTH = 26
const OT_NUDGE_UNTIL_DAY_OF_NEXT = 7

const NUDGE_ROLES = ['supervisor', 'ops_manager', 'plant_manager']

export interface NudgeResult { backlogSent: boolean; otSent: boolean }

export async function runPayrollNudge(orgId: string): Promise<NudgeResult> {
  const s = await attendanceSettings(orgId)
  if (!s.enabled) return { backlogSent: false, otSent: false }

  // Materialize first so the counts reflect reality rather than whatever happened to be written.
  // Cheap and idempotent; this is the one place the sweep does touch data, and re-deriving days is
  // safe by construction.
  await materializeQueueWindow(orgId, 'system')

  const today = await orgToday(orgId)
  const dayOfMonth = Number(today.slice(8, 10))
  let backlogSent = false
  let otSent = false

  // ── 1. aged daily queue ────────────────────────────────────────────────────
  const staleBefore = shiftDate(today, -BACKLOG_NUDGE_DAYS)
  const stale = await AttendanceDay.countDocuments({ orgId, disposition: null, date: { $lt: staleBefore } })
  if (stale > 0) {
    const oldest = await AttendanceDay.findOne({ orgId, disposition: null }).sort({ date: 1 }).select('date').lean() as any
    const to = await resolveRoleRecipients(orgId, NUDGE_ROLES)
    if (to.length) {
      const subject = `${stale} attendance day${stale > 1 ? 's' : ''} still unconfirmed`
      const body = `${stale} day${stale > 1 ? 's' : ''} of attendance ${stale > 1 ? 'have' : 'has'} not been confirmed yet` +
        (oldest ? `, going back to ${oldest.date}` : '') +
        '. Open "Attendance to Confirm" and clear them — a month cannot be closed with days outstanding.'
      backlogSent = await sendResendEmail(to, subject, `<p>${esc(body)}</p>`, body)
    }
  }

  // ── 2. undecided overtime, near close ──────────────────────────────────────
  const inWindow = dayOfMonth >= OT_NUDGE_FROM_DAY_OF_MONTH || dayOfMonth <= OT_NUDGE_UNTIL_DAY_OF_NEXT
  if (inWindow) {
    // Early in a month the month being closed is the PREVIOUS one.
    const month = dayOfMonth <= OT_NUDGE_UNTIL_DAY_OF_NEXT
      ? shiftDate(`${today.slice(0, 8)}01`, -1).slice(0, 7)
      : today.slice(0, 7)
    const { first, last } = monthBounds(month)
    const pending = await AttendanceDay.countDocuments({
      orgId, date: { $gte: first, $lte: last },
      otMinutes: { $gt: 0 }, 'otDecision.at': { $exists: false },
    })
    if (pending > 0) {
      const to = await resolveRoleRecipients(orgId, NUDGE_ROLES)
      if (to.length) {
        const subject = `Final reminder: ${pending} overtime day${pending > 1 ? 's' : ''} undecided for ${month}`
        const body = `${pending} day${pending > 1 ? 's' : ''} of recorded overtime in ${month} ${pending > 1 ? 'have' : 'has'} not been approved or rejected. ` +
          'Payroll for the month cannot be closed until every one is decided — undecided overtime is never silently paid or silently dropped.'
        otSent = await sendResendEmail(to, subject, `<p>${esc(body)}</p>`, body)
      }
    }
  }

  return { backlogSent, otSent }
}

/** Sweep entry point — mirrors runInventorySweepAllOrgs. */
export async function runPayrollNudgeAllOrgs(): Promise<{ orgs: number; backlog: number; ot: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let backlog = 0
  let ot = 0
  for (const o of orgs) {
    try {
      const r = await runPayrollNudge(o.slug as string)
      if (r.backlogSent) backlog++
      if (r.otSent) ot++
    } catch (e) {
      console.error('[payroll nudge]', o.slug, e)
    }
  }
  return { orgs: orgs.length, backlog, ot }
}
