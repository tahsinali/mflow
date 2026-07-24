import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import { rupees, esc, dedupeEmails, sendResendEmail } from './email'

// Per-item "update the ledger" nudge — the accountability layer over AR/AP. The ledger only goes stale
// one way: an entry stays status:'open' until a human clicks "settle" after the real-world payment or
// collection. This emails the internal finance recipients ONE reminder per open entry, then repeats
// daily until it's settled. Payables start the day BEFORE they fall due (T-1) — a "due tomorrow, get it
// scheduled" heads-up. Receivables start only once 2 days overdue (T+2), giving the customer a short
// grace period before we chase the collection. dueDate already bakes in dispatch + client terms (AR) or
// receipt + vendor hold days (AP). One email per item (not a digest), so each is individually
// actionable. Internal only; best-effort; no-op without RESEND_API_KEY.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

// The IST calendar day (yyyy-mm-dd) an instant falls on. yyyy-mm-dd strings sort chronologically, so
// they compare directly with <=. Used to (a) tell if an entry is due yet and (b) dedupe to one nudge/day.
export function istDayKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)
}

export interface NudgeCandidate {
  _id: unknown
  type: 'receivable' | 'payable'
  amount: number
  dueDate: Date | null
  party?: { name?: string } | null
  source?: { ref?: string } | null
  lastDueNudgeAt?: Date | null
  dueNudgeCount?: number | null
}

// Pure: pick which open entries to nudge right now. Payables qualify from T-1 onward (due tomorrow or
// earlier, IST); receivables only from T+2 onward (2+ days overdue). Skipped if already nudged today
// (daily cadence). `now` is injected for testability. Settled/cancelled entries never reach here
// (the query filters status:'open'). Returns most-overdue-first.
export function selectDueNudges(entries: NudgeCandidate[], now: Date): NudgeCandidate[] {
  const today = istDayKey(now)
  const tomorrow = istDayKey(new Date(now.getTime() + DAY))
  const arStart = istDayKey(new Date(now.getTime() - 2 * DAY)) // receivables: T+2 (2 days overdue)
  const due = entries.filter(e => {
    if (!e.dueDate) return false
    // Payables get the T-1 heads-up (threshold = tomorrow); receivables only start once they're 2 days
    // overdue (T+2) — a short grace period before chasing a collection.
    const threshold = e.type === 'receivable' ? arStart : tomorrow
    if (istDayKey(new Date(e.dueDate)) > threshold) return false
    if (e.lastDueNudgeAt && istDayKey(new Date(e.lastDueNudgeAt)) === today) return false // already nudged today
    return true
  })
  return due.sort((a, b) => new Date(a.dueDate as Date).getTime() - new Date(b.dueDate as Date).getTime())
}

const fmtDate = (d: Date | null) =>
  d ? new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10).split('-').reverse().join('/') : '—'

// Whole IST calendar days an entry is past due (0 on the due date itself).
function daysOverdue(dueDate: Date, now: Date): number {
  const startOf = (d: Date) => {
    const ist = new Date(d.getTime() + IST_OFFSET_MS)
    return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  }
  return Math.round((startOf(now) - startOf(dueDate)) / DAY)
}

// Pure content builder for one entry's nudge. Wording adapts to AR (collect / mark received) vs AP
// (pay / mark paid), and to whether it's due today or N days overdue.
export function nudgeContent(
  orgName: string, entry: NudgeCandidate, now: Date, appUrl: string,
): { subject: string; html: string; text: string } {
  const isAr = entry.type === 'receivable'
  const party = entry.party?.name || (isAr ? 'a customer' : 'a vendor')
  const ref = entry.source?.ref || ''
  const amt = rupees(entry.amount ?? 0)
  const n = daysOverdue(entry.dueDate as Date, now)
  const notYetDue = n < 0 // T-1: due tomorrow, nothing paid/collected yet — a heads-up, not a settle nudge
  const timing = notYetDue ? 'due tomorrow' : n === 0 ? 'due today' : `${n} ${n === 1 ? 'day' : 'days'} overdue`
  const count = (entry.dueNudgeCount ?? 0) + 1
  const noun = isAr ? 'Receivable from' : 'Payable to'
  const action = isAr
    ? (notYetDue
        ? 'This is due for collection tomorrow. Once received, mark it settled to keep the ledger current.'
        : 'If this has been collected, mark it settled to keep the ledger current. If not, please follow up with the customer.')
    : (notYetDue
        ? 'This payment is due tomorrow — make sure it is scheduled, then mark it settled once paid.'
        : 'If this has been paid, mark it settled to keep the ledger current. If not, it needs paying.')
  const subject = `${noun} ${party} · ${amt} · ${timing}${ref ? ` · ${ref}` : ''}`
  const lead = notYetDue
    ? `This ${isAr ? 'receivable' : 'payable'} is <b>due tomorrow</b>.`
    : `This ${isAr ? 'receivable' : 'payable'} is <b>${esc(timing)}</b> and still <b>open</b> in MFlow.`
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;color:#111">
      <p style="font-size:15px">${lead}</p>
      <p style="font-size:13px;color:#666">${esc(action)}</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;margin:8px 0">
        <tbody>
          <tr><td style="padding:2px 0;color:#666">${isAr ? 'Customer' : 'Vendor'}</td><td style="padding:2px 0;text-align:right"><b>${esc(party)}</b></td></tr>
          <tr><td style="padding:2px 0;color:#666">Amount</td><td style="padding:2px 0;text-align:right"><b>${amt}</b></td></tr>
          <tr><td style="padding:2px 0;color:#666">Due date</td><td style="padding:2px 0;text-align:right"><b>${fmtDate(entry.dueDate)}</b></td></tr>
          ${ref ? `<tr><td style="padding:2px 0;color:#666">Reference</td><td style="padding:2px 0;text-align:right">${esc(ref)}</td></tr>` : ''}
        </tbody>
      </table>
      ${count > 1 ? `<p style="font-size:12px;color:#999">Reminder #${count} — this will repeat daily until the entry is settled.</p>` : ''}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open Accounts in MFlow →</a></p>
    </div>`
  const text = `${notYetDue ? `This ${isAr ? 'receivable' : 'payable'} is due tomorrow.` : `This ${isAr ? 'receivable' : 'payable'} is ${timing} and still open in MFlow.`}\n${action}\n\n`
    + `${isAr ? 'Customer' : 'Vendor'}: ${party}\nAmount: ${amt}\nDue date: ${fmtDate(entry.dueDate)}\n${ref ? `Reference: ${ref}\n` : ''}`
    + `${count > 1 ? `\nReminder #${count} — repeats daily until settled.\n` : ''}`
    + `\n${appUrl}`
  return { subject, html, text }
}

const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/accounts`
const FINANCE_FROM = () => process.env.FINANCE_EMAIL_FROM || undefined

export interface DueReminderSweepResult { orgId: string; sent: number; candidates: number }

// Sweep one org: send one nudge per due, not-yet-nudged-today entry, then stamp lastDueNudgeAt so it
// won't repeat until tomorrow. Runs off the daily /accounts/sweep cron.
export async function dueReminderSweep(orgId: string, now = new Date()): Promise<DueReminderSweepResult> {
  const [org, entries] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name settings').lean() as any,
    AccountEntry.find({ orgId, status: 'open', dueDate: { $ne: null } })
      .select('type amount dueDate party source lastDueNudgeAt dueNudgeCount').lean() as any,
  ])
  const settings = org?.settings ?? {}
  const recipients = dedupeEmails([...(settings.financeNotifyEmails ?? []), ...(settings.payableAlertEmails ?? [])])
  const due = selectDueNudges(entries as NudgeCandidate[], now)
  if (!recipients.length || !due.length) return { orgId, sent: 0, candidates: due.length }

  let sent = 0
  for (const entry of due) {
    const { subject, html, text } = nudgeContent(org?.name ?? orgId, entry, now, APP_URL())
    if (await sendResendEmail(recipients, subject, html, text, FINANCE_FROM())) {
      sent++
      await AccountEntry.updateOne({ _id: entry._id }, { $set: { lastDueNudgeAt: now }, $inc: { dueNudgeCount: 1 } })
    }
  }
  return { orgId, sent, candidates: due.length }
}

// Cron entry point: sweep every org.
export async function dueReminderSweepAllOrgs(now = new Date()): Promise<DueReminderSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: DueReminderSweepResult[] = []
  for (const o of orgs) out.push(await dueReminderSweep((o as any).slug, now))
  return out
}
