import Organization from '../models/Organization'
import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, rupees, esc } from './email'

// Pre-paid expense notifications. The money already left the business account, so there is NO "please
// pay" step — the action asked of the verifiers is to CONFIRM the entry was logged correctly.
// Recipients by event:
//   logged / resubmitted → accountingEmail + plant_manager(s)  ("please verify" — action needed)
//   verified             → logger (FYI) + accountingEmail       (closed / paper trail)
//   sent_back / rejected → logger                               (with the reason)
// Best-effort: composes recipients + a small HTML/text body and hands off to sendResendEmail, which
// never throws and stays silent in dev/tests (no API key). Never blocks the request path.

export type PrepaidExpenseEvent = 'logged' | 'resubmitted' | 'verified' | 'sent_back' | 'rejected'

interface ExpenseLike {
  loggedBy: string
  loggedByName?: string
  payee?: string
  purpose?: string
  total?: number
  sendBackReason?: string
  rejectReason?: string
  decidedByName?: string
  lines?: { categoryLabel?: string }[]
}

async function loggerEmail(orgId: string, firebaseUid: string): Promise<string[]> {
  const u = await User.findOne({ orgId, firebaseUid }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const LABEL: Record<PrepaidExpenseEvent, string> = {
  logged: 'A business-account expense needs verification',
  resubmitted: 'A business-account expense was updated and needs verification',
  verified: 'Your business-account expense was verified',
  sent_back: 'Your business-account expense needs changes',
  rejected: 'Your business-account expense was rejected',
}

export async function notifyPrepaidExpenseEvent(orgId: string, exp: ExpenseLike, event: PrepaidExpenseEvent): Promise<void> {
  const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
  const accounting = dedupeEmails([org?.settings?.accountingEmail])
  const whoPlain = exp.loggedByName || 'a team member'
  const who = esc(whoPlain)
  const payeePlain = exp.payee || ''
  const amt = rupees(Number(exp.total) || 0)

  // "Please verify" is a two-audience event: the accounting mailbox + plant_manager(s) are asked to
  // confirm the expense was recorded correctly against the bank/petty-cash. No payment is requested —
  // the money is already gone.
  if (event === 'logged' || event === 'resubmitted') {
    const to = dedupeEmails([...accounting, ...(await resolveRoleRecipients(orgId, ['plant_manager']))])
    if (!to.length) return
    const items = (exp.lines ?? []).map(l => l.categoryLabel).filter(Boolean) as string[]
    const summary = items.length ? items.join(', ') : ''
    const payeeLine = payeePlain ? `<br><strong>Paid to:</strong> ${esc(payeePlain)}` : ''
    const purposeLine = exp.purpose ? `<br><strong>For:</strong> ${esc(exp.purpose)}` : ''
    const subject = `Please verify a business-account expense — ${amt} logged by ${whoPlain}`
    const html = `<p>${esc(whoPlain)} logged a <strong>${amt}</strong> expense paid from the business account. `
      + `Please <strong>verify it was recorded correctly</strong> (or send it back / reject it in MFlow if not).</p>`
      + `<p><strong>Logged by:</strong> ${who}${payeeLine}${purposeLine}`
      + (summary ? `<br><strong>Items:</strong> ${esc(summary)}` : '') + `</p>`
    const text = `${whoPlain} logged a ${amt} expense paid from the business account. `
      + `Please verify it was recorded correctly (or send it back / reject it in MFlow if not).\n`
      + `Logged by: ${whoPlain}`
      + (payeePlain ? `\nPaid to: ${payeePlain}` : '')
      + (exp.purpose ? `\nFor: ${exp.purpose}` : '')
      + (summary ? `\nItems: ${summary}` : '')
    await sendResendEmail(to, subject, html, text)
    return
  }

  if (event === 'verified') {
    const decider = exp.decidedByName ? ` by ${esc(exp.decidedByName)}` : ''
    const to = dedupeEmails([...(await loggerEmail(orgId, exp.loggedBy)), ...accounting])
    if (!to.length) return
    const subject = `Business-account expense verified — ${amt}`
    const html = `<p>The ${amt} business-account expense logged by ${who} was <strong>verified</strong>${decider}. No further action needed.</p>`
    const text = `The ${amt} business-account expense logged by ${whoPlain} was verified${exp.decidedByName ? ` by ${exp.decidedByName}` : ''}. No further action needed.`
    await sendResendEmail(to, subject, html, text)
    return
  }

  // sent_back | rejected → the logger, with the reason.
  const to = await loggerEmail(orgId, exp.loggedBy)
  if (!to.length) return
  const reason = event === 'sent_back' ? exp.sendBackReason : exp.rejectReason
  const reasonHtml = reason ? `<p><strong>Reason:</strong> ${esc(reason)}</p>` : ''
  const reasonText = reason ? `\nReason: ${reason}` : ''
  const subject = `${LABEL[event]} — ${amt}`
  const html = `<p>${esc(LABEL[event])}.</p><p><strong>Amount:</strong> ${amt}</p>${reasonHtml}`
  const text = `${LABEL[event]}.\nAmount: ${amt}${reasonText}`
  await sendResendEmail(to, subject, html, text)
}
