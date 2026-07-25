import { sendResendEmail, dedupeEmails, esc } from './email'
import { istStartOfToday } from './compliance'
import Todo from '../models/Todo'
import User from '../models/User'
import Organization from '../models/Organization'

// Notification layer for the to-do feature (spec 2026-07-25): assignment emails fire immediately on
// create/reassign; the daily digest sweep nudges each user about what's overdue or due soon across
// their assigned-shared + personal items. Both are best-effort — mirrors services/email.ts conventions
// (no-op without RESEND_API_KEY, callers fire-and-forget on the assignment path).

async function recipientFor(orgId: string, uid: string): Promise<string[]> {
  const u = await User.findOne({ orgId, firebaseUid: uid, isActive: true }).select('email notifyEmail').lean() as any
  return u ? dedupeEmails([u.notifyEmail || u.email]) : []
}

const fmtDate = (d?: Date | null) => d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'no date'

export async function notifyAssignment(
  orgId: string,
  todo: { title: string; dueDate?: Date | null; assignedTo?: string | null },
  actorUid: string,
): Promise<void> {
  if (!todo.assignedTo || todo.assignedTo === actorUid) return
  const to = await recipientFor(orgId, todo.assignedTo)
  if (!to.length) return
  const subject = `New to-do assigned to you: ${todo.title}`
  const html = `<p>You've been assigned a to-do:</p><p><strong>${esc(todo.title)}</strong><br/>Due: ${esc(fmtDate(todo.dueDate))}</p>`
  const text = `You've been assigned a to-do: ${todo.title} (due ${fmtDate(todo.dueDate)})`
  await sendResendEmail(to, subject, html, text)
}

// Start-of-day (IST) boundaries used to classify overdue vs due-today/tomorrow. Deliberately IST,
// not server-local: Cloud Run runs UTC with no TZ override, so naive `Date.setHours(...)` boundaries
// (server-local midnight == UTC midnight) misclassify anything due in the 00:00–05:30 IST band —
// e.g. an item due today at 2am IST would wrongly look "overdue" against a UTC-midnight floor taken
// at server-local time. `istStartOfToday` (services/compliance.ts) is the same IST-anchor already
// used by the rest of the app's due-date logic.
function windows(now: Date) {
  const startOfToday = istStartOfToday(now)
  const endOfTomorrow = new Date(startOfToday.getTime() + 2 * 24 * 3600 * 1000 - 1) // end of tomorrow, IST
  return { startOfToday, endOfTomorrow }
}

export async function todoDigestSweep(orgId: string, now = new Date()): Promise<{ orgId: string; sent: number }> {
  const { startOfToday, endOfTomorrow } = windows(now)
  // Every open item in the org with a due date on/before tomorrow (overdue OR due soon).
  const items = await Todo.find({
    orgId, status: { $ne: 'completed' }, dueDate: { $ne: null, $lte: endOfTomorrow },
  }).lean() as any[]

  // Bucket per recipient uid: assigned-shared → assignedTo; personal → createdBy.
  const byUser = new Map<string, any[]>()
  for (const t of items) {
    const uid = t.scope === 'shared' ? t.assignedTo : t.createdBy
    if (!uid) continue  // unassigned shared items have no recipient (in-app only, by design)
    if (!byUser.has(uid)) byUser.set(uid, [])
    byUser.get(uid)!.push(t)
  }

  let sent = 0
  for (const [uid, list] of byUser) {
    const to = await recipientFor(orgId, uid)
    if (!to.length) continue
    const overdue = list.filter(t => new Date(t.dueDate) < startOfToday)
    const dueSoon = list.filter(t => new Date(t.dueDate) >= startOfToday)
    const section = (label: string, arr: any[]) => arr.length
      ? `<p><strong>${label} (${arr.length})</strong></p><ul>${arr.map(t =>
          `<li>${esc(t.title)} — ${t.scope === 'shared' ? 'Shared' : 'Personal'}, due ${esc(fmtDate(t.dueDate))}</li>`).join('')}</ul>`
      : ''
    const html = `<p>Your to-dos that need attention:</p>${section('Overdue', overdue)}${section('Due today / tomorrow', dueSoon)}`
    const text = [...overdue, ...dueSoon].map(t => `- ${t.title} (${fmtDate(t.dueDate)})`).join('\n')
    const ok = await sendResendEmail(to, `Your to-dos — ${list.length} need attention`, html, text)
    if (ok) sent++
  }
  return { orgId, sent }
}

export async function todoDigestSweepAllOrgs(now = new Date()): Promise<Array<{ orgId: string; sent: number }>> {
  const orgs = await Organization.find().select('slug').lean() as any[]
  const out = []
  for (const o of orgs) out.push(await todoDigestSweep(o.slug, now))
  return out
}
