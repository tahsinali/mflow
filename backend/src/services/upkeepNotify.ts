import User from '../models/User'
import Notification from '../models/Notification'
import { dedupeEmails, sendResendEmail, esc } from './email'

// Fires on a send-back from either engine — a ComplianceLog fail, or an Incident sent to rework.
// Two things happen, both best-effort (never throw; a notification failure must never fail the
// verify/review click that triggered it):
//   1. a persisted Notification for the performer/doer (feeds the bell menu, banner, badge)
//   2. a transactional email to the same person, modelled on services/otApprovalNotify.ts
//
// `reject` is deliberately not a case here — the unified flow only exposes verify/send-back.

export interface SendBackEvent {
  orgId: string
  uid: string              // the performer/doer who owes the redo
  source: 'compliance' | 'incident'
  sourceId: string
  label: string             // "Sifter cleaning", "Leaking pipe — Mill floor"
  reason: string
  decidedByName?: string
}

const APP_URL = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

export async function notifySendBack(ev: SendBackEvent): Promise<void> {
  try {
    const user = await User.findOne({ orgId: ev.orgId, firebaseUid: ev.uid }).select('email notifyEmail displayName').lean() as any
    const url = ev.source === 'compliance' ? `${APP_URL()}/compliance/mine` : `${APP_URL()}/incidents`
    const message = `"${ev.label}" was sent back — ${ev.reason}`

    await Notification.create({
      orgId: ev.orgId, uid: ev.uid, kind: 'sent_back', source: ev.source,
      sourceId: ev.sourceId, message, url,
    })

    const to = dedupeEmails([user?.notifyEmail || user?.email])
    if (!to.length) return
    const decidedBy = ev.decidedByName ? ` by ${ev.decidedByName}` : ''
    const subject = `Sent back for rework — ${ev.label}`
    const html = `<p>Your work on <b>${esc(ev.label)}</b> was sent back${esc(decidedBy)} and needs to be redone.</p>`
      + `<p><strong>Reason:</strong> ${esc(ev.reason)}</p>`
      + `<p><a href="${esc(url)}" style="color:#2563eb">Open in MFlow →</a></p>`
    const text = `Your work on ${ev.label} was sent back${decidedBy} and needs to be redone.\nReason: ${ev.reason}\n\n${url}`
    await sendResendEmail(to, subject, html, text)
  } catch (err) {
    console.error('[upkeep notify] send-back failed', err)
  }
}

// A manager reminding the current assignee(s) of an incident that's gone quiet — no ownership
// change, just a nudge. `uids` is already the resolved set of people to notify (named assignees +
// current members of any assigned role); resolving that is the caller's job (routes/incidents.ts),
// since it needs a live role-membership query this service shouldn't own.
export async function notifyNudge(orgId: string, uids: string[], sourceId: string, label: string, byName: string): Promise<void> {
  try {
    const distinct = [...new Set(uids.filter(Boolean))]
    if (!distinct.length) return
    const url = `${APP_URL()}/incidents`
    const message = `${byName} is checking in on "${label}" — still needs to be done.`
    await Notification.insertMany(distinct.map(uid => ({ orgId, uid, kind: 'nudge', source: 'incident', sourceId, message, url })))

    const users = await User.find({ orgId, firebaseUid: { $in: distinct } }).select('email notifyEmail').lean()
    const to = dedupeEmails((users as any[]).map(u => u.notifyEmail || u.email))
    if (!to.length) return
    const subject = `Reminder — ${label}`
    const html = `<p>${esc(byName)} is checking in — <b>${esc(label)}</b> is still assigned to you and hasn't been actioned yet.</p>`
      + `<p><a href="${esc(url)}" style="color:#2563eb">Open in MFlow →</a></p>`
    const text = `${byName} is checking in — ${label} is still assigned to you and hasn't been actioned yet.\n\n${url}`
    await sendResendEmail(to, subject, html, text)
  } catch (err) {
    console.error('[upkeep notify] nudge failed', err)
  }
}

// Fires from services/complianceExpiry.ts when an item auto-expires — a never-logged occurrence,
// or a failed log sitting unredone past its (possibly extended) grace window. Notification only,
// no email: this is a quieter, cumulative signal (surfaced in the digests) rather than a
// per-incident interruption.
export async function notifyMissed(orgId: string, uid: string, sourceId: string, label: string, dueAt: Date): Promise<void> {
  try {
    if (!uid) return
    const due = dueAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
    await Notification.create({
      orgId, uid, kind: 'missed', source: 'compliance', sourceId,
      message: `"${label}" was due ${due} — not done in time, and has expired.`,
      url: `${APP_URL()}/compliance/mine`,
    })
  } catch (err) {
    console.error('[upkeep notify] missed failed', err)
  }
}
