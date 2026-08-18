import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, esc } from './email'

// Overtime approval notifications — the `ot_approval` email pipeline. Modelled directly on
// services/reimbursementNotify.ts (same helpers, same best-effort contract); this is the simpler of
// the two, with no accounting-mailbox leg.
//
// Recipients by event:
//   submitted → the approvers (plant_manager + ops_manager)   — action needed
//   sent_back → the marker, plus the people who can adjust overtime — "fix it and resubmit"
//   approved  → the worker whose overtime it is, plus the marker  — the outcome
//   rejected  → same
//
// Best-effort in exactly the way the PO/reimbursement pipelines are: sendResendEmail never throws
// and hard-returns without an API key, so dev and tests do no network work. This function also
// swallows its own errors — an email must never fail a punch or an approval click.

export type OtEvent = 'submitted' | 'sent_back' | 'approved' | 'rejected'

// The two audiences, defined here because this module is where "who hears about overtime" lives.
// The routes gate on the same two lists, so the person a mail is addressed to is by construction a
// person who can act on it.
//
// MARK — "HR, a supervisor, or a manager can also mark or adjust OT" (design §4). `attendance_manager`
//        is this org's HR seat. This is the SUBMIT side.
// APPROVE — deliberately NARROWER, and deliberately not the same list: the point of the workflow is
//        that whoever records the minutes is not whoever authorises paying for them. Confirmed with
//        Tahsin at plan pre-flight (plan §7.2): plant_manager + ops_manager.
export const OT_MARK_ROLES = ['attendance_manager', 'supervisor', 'ops_manager', 'plant_manager']
export const OT_APPROVER_ROLES = ['plant_manager', 'ops_manager']

export interface OtDayLike {
  userId?: string
  userName?: string
  date?: string
  otMinutes?: number
  otDecision?: {
    minutes?: number
    note?: string
    sendBackReason?: string
    submittedBy?: string
    submittedByName?: string
    byName?: string
  } | null
}

async function emailFor(orgId: string, firebaseUid?: string): Promise<string[]> {
  if (!firebaseUid) return []
  const u = await User.findOne({ orgId, firebaseUid }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const LABEL: Record<OtEvent, string> = {
  submitted: 'Overtime needs your approval',
  sent_back: 'Overtime was sent back for correction',
  approved: 'Overtime was approved',
  rejected: 'Overtime was rejected',
}

const fmt = (mins: number) => `${Math.floor(mins / 60)}h ${String(Math.round(mins) % 60).padStart(2, '0')}m`

export async function notifyOtEvent(orgId: string, day: OtDayLike, event: OtEvent): Promise<void> {
  try {
    const dec = day.otDecision ?? {}
    const whoPlain = day.userName || 'a worker'
    const date = day.date || ''
    const minutes = event === 'approved' ? (dec.minutes ?? 0) : (day.otMinutes ?? 0)

    let to: string[] = []
    if (event === 'submitted') {
      to = await resolveRoleRecipients(orgId, OT_APPROVER_ROLES)
    } else if (event === 'sent_back') {
      // Back to whoever put it in the queue. Punch-derived overtime has no human submitter, so it
      // falls back to the roles that CAN change the minutes — otherwise a send-back on auto overtime
      // would be addressed to nobody and the day would sit blocking close in silence.
      const marker = await emailFor(orgId, dec.submittedBy)
      to = marker.length ? marker : await resolveRoleRecipients(orgId, OT_MARK_ROLES)
    } else {
      // The outcome goes to the person whose overtime it is, and to the marker if there was one.
      to = dedupeEmails([...(await emailFor(orgId, day.userId)), ...(await emailFor(orgId, dec.submittedBy))])
    }
    if (!to.length) return

    const reason = event === 'sent_back' ? (dec.sendBackReason || '') : (dec.note || '')
    const reasonLabel = event === 'sent_back' ? 'Reason' : 'Note'
    const reasonHtml = reason ? `<p><strong>${reasonLabel}:</strong> ${esc(reason)}</p>` : ''
    const reasonText = reason ? `\n${reasonLabel}: ${reason}` : ''
    const decidedBy = dec.byName ? ` by ${dec.byName}` : ''

    const subject = `${LABEL[event]} — ${whoPlain}, ${date}, ${fmt(minutes)}`
    const html = `<p>${esc(LABEL[event])}${esc(decidedBy)}.</p>`
      + `<p><strong>Worker:</strong> ${esc(whoPlain)}<br>`
      + `<strong>Date:</strong> ${esc(date)}<br>`
      + `<strong>Overtime:</strong> ${fmt(minutes)}${event === 'approved' && (day.otMinutes ?? 0) !== minutes ? ` of ${fmt(day.otMinutes ?? 0)} recorded` : ''}</p>`
      + reasonHtml
      + (event === 'submitted' ? '<p>Overtime is not paid until it is approved, and an undecided day blocks the month from closing.</p>' : '')
    const text = `${LABEL[event]}${decidedBy}.\nWorker: ${whoPlain}\nDate: ${date}\nOvertime: ${fmt(minutes)}${reasonText}`
      + (event === 'submitted' ? '\nOvertime is not paid until it is approved, and an undecided day blocks the month from closing.' : '')

    await sendResendEmail(to, subject, html, text)
  } catch (err) {
    // Never let a notification failure take down a punch, a hand-mark, or an approval click.
    console.error('[ot] notify failed', err)
  }
}
