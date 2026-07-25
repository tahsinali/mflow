import User from '../models/User'
import { dedupeEmails, resolveRoleRecipients, sendResendEmail, rupees, esc } from './email'

// Lab-test order notifications, mirroring expenseNotify. Best-effort: composes recipients + a small
// body and hands to sendResendEmail (which never throws and stays silent without an API key). Never
// blocks the request path. Recipients by event:
//   raised  → plant_manager(s)          (please review + approve/reject per item)
//   rework  → requestor                 (an item needs changes — with the reason)
//   approved→ requestor                 (approved — please FILE THE EXPENSE)
//   rejected→ requestor                 (nothing approved)
//   reminder→ requestor + plant_manager (expense still not filed after 2 days) — see the dunning sweep

export type LabOrderEvent = 'raised' | 'rework' | 'approved' | 'rejected' | 'reminder'

interface LabOrderLike {
  _id: any
  requestedBy: string
  requestedByName?: string
  approvedTotal?: number
  items?: { description?: string; status?: string; reviewReason?: string; products?: string[]; cost?: number }[]
}

async function userEmail(orgId: string, firebaseUid: string): Promise<string[]> {
  const u = await User.findOne({ orgId, firebaseUid }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const shortId = (o: LabOrderLike) => String(o._id).slice(-6)

export async function notifyLabOrderEvent(
  orgId: string, order: LabOrderLike, event: LabOrderEvent, ctx?: { reason?: string; itemDescription?: string },
): Promise<void> {
  const whoPlain = order.requestedByName || 'a team member'
  const ref = `lab-test request #${shortId(order)}`

  if (event === 'raised') {
    const to = await resolveRoleRecipients(orgId, ['plant_manager'])
    if (!to.length) return
    const rows = (order.items ?? []).map(i =>
      `<li>${esc(i.description || (i.products ?? []).join(', ') || 'Lab report')} — ${rupees(Number(i.cost) || 0)}</li>`).join('')
    const subject = `Approve a ${ref} from ${whoPlain}`
    const html = `<p>${esc(whoPlain)} raised a ${esc(ref)}. Please review and <strong>approve, rework, or reject each item</strong> in MFlow (Quality → Lab Orders).</p>`
      + (rows ? `<ul>${rows}</ul>` : '')
    const text = `${whoPlain} raised a ${ref}. Review + approve/rework/reject each item in MFlow (Quality > Lab Orders).`
    await sendResendEmail(to, subject, html, text)
    return
  }

  const to = await userEmail(orgId, order.requestedBy)
  if (!to.length) return

  if (event === 'rework') {
    const reason = ctx?.reason || ''
    const subject = `An item in your ${ref} needs changes`
    const html = `<p>An item in your ${esc(ref)}${ctx?.itemDescription ? ` (${esc(ctx.itemDescription)})` : ''} was <strong>sent back for rework</strong>.</p>`
      + (reason ? `<p><strong>What to fix:</strong> ${esc(reason)}</p>` : '')
      + `<p>Update it in MFlow (Quality → Lab Orders) and it returns for approval.</p>`
    const text = `An item in your ${ref} needs changes.${reason ? `\nWhat to fix: ${reason}` : ''}\nUpdate it in MFlow (Quality > Lab Orders).`
    await sendResendEmail(to, subject, html, text)
    return
  }

  if (event === 'approved') {
    const amt = rupees(Number(order.approvedTotal) || 0)
    const subject = `Your ${ref} was approved — file the expense (${amt})`
    const html = `<p>Your ${esc(ref)} was <strong>approved</strong> for ${amt}.</p>`
      + `<p><strong>Next step:</strong> file the expense — a draft is already waiting for you in MFlow under <strong>Expenses</strong>. Review it and submit; the normal expense flow takes over.</p>`
      + `<p>If it isn't filed within 2 days, MFlow will remind you and the managers daily.</p>`
    const text = `Your ${ref} was approved for ${amt}. Next: file the expense — a draft is waiting in MFlow > Expenses. Submit it to complete. Daily reminders start if not filed within 2 days.`
    await sendResendEmail(to, subject, html, text)
    return
  }

  if (event === 'rejected') {
    const subject = `Your ${ref} was rejected`
    const html = `<p>Your ${esc(ref)} was <strong>rejected</strong> — no items were approved.</p>`
      + (ctx?.reason ? `<p><strong>Reason:</strong> ${esc(ctx.reason)}</p>` : '')
    const text = `Your ${ref} was rejected — no items approved.${ctx?.reason ? `\nReason: ${ctx.reason}` : ''}`
    await sendResendEmail(to, subject, html, text)
    return
  }
}

// Dunning email: the approved order's expense is still unfiled after 2 days. Goes to the requestor +
// every plant_manager (the approver is a plant_manager, so the role covers them).
export async function notifyLabOrderReminder(
  orgId: string, order: LabOrderLike, daysOverdue: number,
): Promise<string[]> {
  const to = dedupeEmails([
    ...(await userEmail(orgId, order.requestedBy)),
    ...(await resolveRoleRecipients(orgId, ['plant_manager'])),
  ])
  if (!to.length) return []
  const amt = rupees(Number(order.approvedTotal) || 0)
  const ref = `lab-test request #${shortId(order)}`
  const whoPlain = order.requestedByName || 'the requestor'
  const subject = `Pending: file the expense for approved ${ref} (${amt})`
  const html = `<p>The approved ${esc(ref)} (${amt}, raised by ${esc(whoPlain)}) still has <strong>no expense filed</strong> — ${daysOverdue} day(s) after approval.</p>`
    + `<p>${esc(whoPlain)}: open the draft in MFlow → Expenses and submit it. Managers: nudge if needed.</p>`
  const text = `The approved ${ref} (${amt}, by ${whoPlain}) has no expense filed — ${daysOverdue} day(s) after approval. File the draft in MFlow > Expenses.`
  const ok = await sendResendEmail(to, subject, html, text)
  return ok ? to : []
}
