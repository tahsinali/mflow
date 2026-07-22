import Organization from '../models/Organization'
import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, rupees, esc } from './email'

// Reimbursement workflow notifications. Recipients by event:
//   submitted / resubmitted → accountingEmail + plant_manager(s)  (action needed)
//   approved / paid         → submitter + accountingEmail          (paper trail)
//   sent_back / rejected    → submitter                            (with the reason)
// Best-effort: composes recipients + a small HTML/text body and hands off to sendResendEmail, which
// never throws and stays silent in dev/tests (no API key). Never blocks the request path.

export type ReimbursementEvent =
  | 'submitted' | 'resubmitted' | 'approved' | 'paid' | 'sent_back' | 'rejected'

interface ClaimLike {
  submittedBy: string
  submittedByName?: string
  total?: number
  sendBackReason?: string
  rejectReason?: string
}

async function submitterEmail(orgId: string, firebaseUid: string): Promise<string[]> {
  const u = await User.findOne({ orgId, firebaseUid }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const LABEL: Record<ReimbursementEvent, string> = {
  submitted: 'A reimbursement claim needs your approval',
  resubmitted: 'A reimbursement claim was updated and resubmitted',
  approved: 'Your reimbursement claim was approved',
  paid: 'Your reimbursement claim was paid',
  sent_back: 'Your reimbursement claim needs changes',
  rejected: 'Your reimbursement claim was rejected',
}

export async function notifyReimbursementEvent(orgId: string, claim: ClaimLike, event: ReimbursementEvent): Promise<void> {
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const accounting = dedupeEmails([org?.settings?.accountingEmail])

  let to: string[] = []
  if (event === 'submitted' || event === 'resubmitted') {
    to = dedupeEmails([...accounting, ...(await resolveRoleRecipients(orgId, ['plant_manager']))])
  } else if (event === 'approved' || event === 'paid') {
    to = dedupeEmails([...(await submitterEmail(orgId, claim.submittedBy)), ...accounting])
  } else { // sent_back | rejected
    to = await submitterEmail(orgId, claim.submittedBy)
  }
  if (!to.length) return

  const who = esc(claim.submittedByName || 'A staff member')
  const amt = rupees(Number(claim.total) || 0)
  const reason = event === 'sent_back' ? claim.sendBackReason : event === 'rejected' ? claim.rejectReason : ''
  const reasonHtml = reason ? `<p><strong>Reason:</strong> ${esc(reason)}</p>` : ''
  const reasonText = reason ? `\nReason: ${reason}` : ''

  const subject = `${LABEL[event]} — ${amt}`
  const html = `<p>${esc(LABEL[event])}.</p><p><strong>Claimant:</strong> ${who}<br><strong>Amount:</strong> ${amt}</p>${reasonHtml}`
  const text = `${LABEL[event]}.\nClaimant: ${claim.submittedByName || 'A staff member'}\nAmount: ${amt}${reasonText}`
  await sendResendEmail(to, subject, html, text)
}
