import Organization from '../models/Organization'
import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, rupees, esc } from './email'

// Reimbursement workflow notifications. Recipients by event:
//   submitted / resubmitted → accountingEmail + plant_manager(s)  (action needed)
//   approved                → requestor (FYI) + accountingEmail (a "release payment" instruction)
//   paid                    → submitter + accountingEmail          (paper trail)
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
  decidedByName?: string
  lines?: { categoryLabel?: string }[]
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
  const whoPlain = claim.submittedByName || 'the requestor'
  const who = esc(whoPlain)
  const amt = rupees(Number(claim.total) || 0)

  // Approval is a two-audience event: the requestor gets an FYI, and the accounting mailbox gets an
  // explicit "release payment" instruction — a distinct, action-worded email, not the generic notice.
  if (event === 'approved') {
    const approver = claim.decidedByName ? ` by ${esc(claim.decidedByName)}` : ''
    const submitterTo = await submitterEmail(orgId, claim.submittedBy)
    if (submitterTo.length) {
      const subject = `Your reimbursement claim was approved — ${amt}`
      const html = `<p>Good news — your reimbursement claim for <strong>${amt}</strong> was approved${approver}.</p>`
        + `<p>The office has been asked to release your payment. You'll be notified once it's paid.</p>`
      const text = `Good news — your reimbursement claim for ${amt} was approved${claim.decidedByName ? ` by ${claim.decidedByName}` : ''}.\n`
        + `The office has been asked to release your payment. You'll be notified once it's paid.`
      await sendResendEmail(submitterTo, subject, html, text)
    }
    if (accounting.length) {
      const items = (claim.lines ?? []).map(l => l.categoryLabel).filter(Boolean) as string[]
      const summary = items.length ? items.join(', ') : ''
      const subject = `Please release reimbursement payment — ${amt} to ${whoPlain}`
      const html = `<p>A reimbursement claim has been approved${approver}. Please <strong>release payment of ${amt}</strong> to <strong>${who}</strong>.</p>`
        + (summary ? `<p><strong>Expenses:</strong> ${esc(summary)}</p>` : '')
        + `<p>Once you have paid ${who}, ask a plant manager to mark the claim as paid in MFlow so the books stay in sync.</p>`
      const text = `A reimbursement claim has been approved${claim.decidedByName ? ` by ${claim.decidedByName}` : ''}. `
        + `Please release payment of ${amt} to ${whoPlain}.`
        + (summary ? `\nExpenses: ${summary}` : '')
        + `\nOnce paid, ask a plant manager to mark the claim as paid in MFlow so the books stay in sync.`
      await sendResendEmail(accounting, subject, html, text)
    }
    return
  }

  let to: string[] = []
  if (event === 'submitted' || event === 'resubmitted') {
    to = dedupeEmails([...accounting, ...(await resolveRoleRecipients(orgId, ['plant_manager']))])
  } else if (event === 'paid') {
    to = dedupeEmails([...(await submitterEmail(orgId, claim.submittedBy)), ...accounting])
  } else { // sent_back | rejected
    to = await submitterEmail(orgId, claim.submittedBy)
  }
  if (!to.length) return

  const reason = event === 'sent_back' ? claim.sendBackReason : event === 'rejected' ? claim.rejectReason : ''
  const reasonHtml = reason ? `<p><strong>Reason:</strong> ${esc(reason)}</p>` : ''
  const reasonText = reason ? `\nReason: ${reason}` : ''

  const subject = `${LABEL[event]} — ${amt}`
  const html = `<p>${esc(LABEL[event])}.</p><p><strong>Claimant:</strong> ${who}<br><strong>Amount:</strong> ${amt}</p>${reasonHtml}`
  const text = `${LABEL[event]}.\nClaimant: ${whoPlain}\nAmount: ${amt}${reasonText}`
  await sendResendEmail(to, subject, html, text)
}
