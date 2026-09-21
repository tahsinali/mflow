import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, esc } from './email'
import { LEAVE_APPROVAL_ROLES } from './roles'

// Leave-application notifications. Modelled directly on services/otApprovalNotify.ts — same
// helpers, same best-effort contract, same mark-vs-approve shape.
//
// Recipients by event:
//   submitted → the approvers (LEAVE_APPROVAL_ROLES)  — action needed
//   approved  → the worker who applied                — the outcome
//   rejected  → same
//
// This leg matters more here than it does for overtime. Overtime is discovered on the month grid
// by somebody who is already looking at the month; a leave application is about a day that has not
// happened yet, and if nobody opens the confirm queue before that day arrives the worker either
// stays away on an absence nobody granted or comes in on leave they thought they had.
//
// Best-effort exactly as the OT and reimbursement pipelines are: sendResendEmail never throws and
// hard-returns without an API key, so dev and tests do no network work. This function swallows its
// own errors too — an email must never fail a worker's application or an approver's click.

export type LeaveEvent = 'submitted' | 'approved' | 'rejected'

export interface LeaveDayLike {
  userId?: string
  userName?: string
  date?: string
  leaveRequest?: {
    state?: string
    type?: string
    reason?: string
    note?: string
    byName?: string
    submittedByName?: string
  } | null
}

const LABEL: Record<LeaveEvent, string> = {
  submitted: 'Leave needs your approval',
  approved: 'Leave approved',
  rejected: 'Leave not approved',
}

const TYPE_LABEL: Record<string, string> = { casual: 'Casual', annual: 'Annual' }

/** "3 Oct" / "3–5 Oct 2026" — a stretch of leave reads as one thing, so it is said as one thing. */
function spanOf(dates: string[]): string {
  if (!dates.length) return ''
  const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  })
  return dates.length === 1 ? fmt(dates[0]) : `${fmt(dates[0])} – ${fmt(dates[dates.length - 1])}`
}

async function emailFor(orgId: string, firebaseUid?: string): Promise<string[]> {
  if (!firebaseUid) return []
  const u = await User.findOne({ orgId, firebaseUid }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

/**
 * One mail for one APPLICATION, not one per day. `days` is every day carrying the group's id, in
 * date order — a three-day application that generated three emails would train the approver to
 * ignore them, which is the same reasoning that made overtime settle-triggered.
 */
export async function notifyLeaveRequest(
  orgId: string, days: LeaveDayLike[], event: LeaveEvent,
): Promise<void> {
  try {
    // Only the days this event actually decided. A group can hold a day that was already settled
    // separately, and saying "3 days approved" when two were is worse than saying nothing.
    const state = event === 'submitted' ? 'pending' : event
    const relevant = days.filter(d => d.leaveRequest?.state === state)
    if (!relevant.length) return

    const first = relevant[0]
    const req = first.leaveRequest ?? {}
    const who = first.userName || 'a worker'
    const span = spanOf(relevant.map(d => d.date ?? '').filter(Boolean))
    const type = TYPE_LABEL[String(req.type ?? '')] ?? String(req.type ?? '')
    const count = `${relevant.length} day${relevant.length === 1 ? '' : 's'}`

    const to = event === 'submitted'
      ? await resolveRoleRecipients(orgId, LEAVE_APPROVAL_ROLES)
      : await emailFor(orgId, first.userId)
    if (!to.length) return

    const reason = event === 'submitted' ? (req.reason || '') : (req.note || '')
    const reasonLabel = event === 'submitted' ? 'Reason' : 'Note'
    const decidedBy = event !== 'submitted' && req.byName ? ` by ${req.byName}` : ''

    const subject = `${LABEL[event]} — ${who}, ${span} (${count} ${type.toLowerCase()})`
    const html = `<p>${esc(LABEL[event])}${esc(decidedBy)}.</p>`
      + `<p><strong>Worker:</strong> ${esc(who)}<br>`
      + `<strong>Dates:</strong> ${esc(span)} (${esc(count)})<br>`
      + `<strong>Balance:</strong> ${esc(type)} leave</p>`
      + (reason ? `<p><strong>${reasonLabel}:</strong> ${esc(reason)}</p>` : '')
      + (event === 'submitted'
        ? '<p>The day is not granted until it is approved, and an undecided day blocks the month from closing.</p>'
        : '')
    const text = `${LABEL[event]}${decidedBy}.\nWorker: ${who}\nDates: ${span} (${count})\nBalance: ${type} leave`
      + (reason ? `\n${reasonLabel}: ${reason}` : '')
      + (event === 'submitted'
        ? '\nThe day is not granted until it is approved, and an undecided day blocks the month from closing.'
        : '')

    await sendResendEmail(to, subject, html, text)
  } catch (err) {
    // Never let a notification failure take down an application or an approval click.
    console.error('[leave] notify failed', err)
  }
}
