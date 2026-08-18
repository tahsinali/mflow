import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import { esc, dedupeEmails, resolveRoleRecipients, sendResendEmail } from './email'
import { attendanceSettings } from './attendance'
import { materializeQueueWindow, orgToday, shiftDate } from './attendanceCalendar'
import { monthBounds } from './payroll'
import { OT_UNSETTLED_OR } from './otApproval'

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

// The daily queue is SUPERVISOR work, so that is the audience. It was originally
// [supervisor, ops_manager, plant_manager], which resolved to 8 people — sweeping in the quality
// manager and the inventory manager, both of whom hold ops_manager as a secondary role and neither
// of whom confirms attendance. Anyone else who wants visibility is added by address via
// settings.attendance.nudgeEmails rather than by widening this.
const NUDGE_ROLES = ['supervisor']

/** Recipients: whoever holds a nudge role, plus any explicitly configured addresses. */
async function nudgeRecipients(orgId: string): Promise<string[]> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.attendance.nudgeEmails').lean() as any
  return dedupeEmails([
    ...(await resolveRoleRecipients(orgId, NUDGE_ROLES)),
    ...(org?.settings?.attendance?.nudgeEmails ?? []),
  ])
}

/**
 * Claim the right to send `kind` today, atomically. Returns false if it has already gone out.
 *
 * This is load-bearing, not a nicety. runSweep() fires on every boot (index.ts) and Cloud Run
 * recycles instances constantly, so without this the same nudge is re-sent on every cold start —
 * which is exactly what happened on 2026-08-06. The conditional update is a single-document
 * operation, so two instances racing cannot both win it.
 *
 * The watermark is set BEFORE the send, so a send that then fails is not retried until tomorrow.
 * That is the deliberate trade: under-sending a reminder is a nuisance, spamming eight people every
 * time the container restarts is a reason to mute the sender.
 */
async function claimDailySend(orgId: string, kind: 'lastBacklogNudgeOn' | 'lastOtNudgeOn', today: string): Promise<boolean> {
  const field = `settings.attendance.${kind}`
  const claimed = await Organization.findOneAndUpdate(
    { slug: orgId, [field]: { $ne: today } },
    { $set: { [field]: today } },
  ).lean()
  return Boolean(claimed)
}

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
    // Recipients are resolved BEFORE the claim: claiming first would burn today's slot on an org
    // with nobody to notify, and the nudge would then be skipped again tomorrow for no reason.
    const to = await nudgeRecipients(orgId)
    if (to.length && await claimDailySend(orgId, 'lastBacklogNudgeOn', today)) {
      const oldest = await AttendanceDay.findOne({ orgId, disposition: null }).sort({ date: 1 }).select('date').lean() as any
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
    // Unsettled = pending OR sent back (services/otApproval.ts). The old `'otDecision.at': absent`
    // test would have missed a sent-back day entirely — it carries a decision timestamp but is not
    // settled, and it blocks close just the same.
    const pending = await AttendanceDay.countDocuments({
      orgId, date: { $gte: first, $lte: last },
      otMinutes: { $gt: 0 }, $or: OT_UNSETTLED_OR,
    })
    if (pending > 0) {
      const to = await nudgeRecipients(orgId)
      if (to.length && await claimDailySend(orgId, 'lastOtNudgeOn', today)) {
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
