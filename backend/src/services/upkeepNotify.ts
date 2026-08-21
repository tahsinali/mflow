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

// Fires from services/complianceExpiry.ts when an item auto-expires — a never-logged occurrence,
// or a failed log sitting unredone past its (possibly extended) grace window. Notification only,
// no email: this is a quieter, cumulative signal (surfaced in the digests) rather than a
// per-incident interruption.
export async function notifyMissed(orgId: string, uid: string, sourceId: string, label: string): Promise<void> {
  try {
    if (!uid) return
    await Notification.create({
      orgId, uid, kind: 'missed', source: 'compliance', sourceId,
      message: `"${label}" was not done in time and has expired.`,
      url: `${APP_URL()}/compliance/mine`,
    })
  } catch (err) {
    console.error('[upkeep notify] missed failed', err)
  }
}
