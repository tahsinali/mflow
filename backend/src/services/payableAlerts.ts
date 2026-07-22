import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import { rupees, esc, dedupeEmails, sendResendEmail } from './email'

// Per-payment payable due-date alert. Unlike the daily aggregate cash digest (financeDigest.ts), this
// fires ONE direct email per payable at two milestones: the day before the due date (T-1) and on the
// due date (T-0). Each milestone is stamped on the entry (dueAlerts) so it sends at most once. Internal
// only — plant-manager financeNotifyEmails + settings.payableAlertEmails (e.g. accounting@millstory.in).
// Best-effort; no-op without RESEND_API_KEY. No overdue chasing past T-0 (the digest carries overdue).

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

// The IST calendar day (yyyy-mm-dd) an instant falls on. Used to compare "due day" vs "today"
// independent of clock time — a payable due at any time today is T-0 today.
export function istDayKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)
}

export type Milestone = 'dayBefore' | 'dayOf'

export interface AlertCandidate {
  _id: unknown
  amount: number
  dueDate: Date | null
  party?: { name?: string } | null
  source?: { ref?: string } | null
  dueAlerts?: { dayBefore?: Date | null; dayOf?: Date | null } | null
}

export interface DueAlert { entry: AlertCandidate; milestone: Milestone }

// Pure: pick which (entry, milestone) alerts are due to send right now. An entry is T-1 when its due
// day equals tomorrow's IST day, T-0 when it equals today's IST day; each fires only if not already
// stamped. `now` is injected for testability. Overdue entries (due day < today) produce nothing.
export function selectDueAlerts(entries: AlertCandidate[], now: Date): DueAlert[] {
  const today = istDayKey(now)
  const tomorrow = istDayKey(new Date(now.getTime() + DAY))
  const out: DueAlert[] = []
  for (const e of entries) {
    if (!e.dueDate) continue
    const due = istDayKey(new Date(e.dueDate))
    if (due === tomorrow && !e.dueAlerts?.dayBefore) out.push({ entry: e, milestone: 'dayBefore' })
    else if (due === today && !e.dueAlerts?.dayOf) out.push({ entry: e, milestone: 'dayOf' })
  }
  return out
}

const fmtDate = (d: Date | null) =>
  d ? new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10).split('-').reverse().join('/') : '—'

// Pure content builder for one payable alert.
export function payableAlertContent(
  orgName: string, entry: AlertCandidate, milestone: Milestone, appUrl: string,
): { subject: string; html: string; text: string } {
  const vendor = entry.party?.name || 'a vendor'
  const ref = entry.source?.ref || ''
  const when = milestone === 'dayBefore' ? 'due tomorrow' : 'due today'
  const amt = rupees(entry.amount ?? 0)
  const subject = `Payment ${when} · ${vendor} · ${amt}${ref ? ` · ${ref}` : ''}`
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;color:#111">
      <p style="font-size:15px">A payment to <b>${esc(vendor)}</b> is <b>${esc(when)}</b>.</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;margin:8px 0">
        <tbody>
          <tr><td style="padding:2px 0;color:#666">Vendor</td><td style="padding:2px 0;text-align:right"><b>${esc(vendor)}</b></td></tr>
          <tr><td style="padding:2px 0;color:#666">Amount</td><td style="padding:2px 0;text-align:right"><b>${amt}</b></td></tr>
          <tr><td style="padding:2px 0;color:#666">Due date</td><td style="padding:2px 0;text-align:right"><b>${fmtDate(entry.dueDate)}</b></td></tr>
          ${ref ? `<tr><td style="padding:2px 0;color:#666">Reference</td><td style="padding:2px 0;text-align:right">${esc(ref)}</td></tr>` : ''}
        </tbody>
      </table>
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open Cash Flow in MFlow →</a></p>
    </div>`
  const text = `A payment to ${vendor} is ${when}.\n\n`
    + `Vendor: ${vendor}\nAmount: ${amt}\nDue date: ${fmtDate(entry.dueDate)}\n${ref ? `Reference: ${ref}\n` : ''}`
    + `\n${appUrl}`
  return { subject, html, text }
}

const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/accounts`
const FINANCE_FROM = () => process.env.FINANCE_EMAIL_FROM || undefined

export interface PayableAlertSweepResult { orgId: string; sent: number; candidates: number }

// Sweep one org: send every due (entry, milestone) alert, then stamp the milestone so it never resends.
export async function payableAlertSweep(orgId: string, now = new Date()): Promise<PayableAlertSweepResult> {
  const [org, entries] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name settings').lean() as any,
    AccountEntry.find({ orgId, type: 'payable', status: 'open', dueDate: { $ne: null } })
      .select('amount dueDate party source dueAlerts').lean() as any,
  ])
  const settings = org?.settings ?? {}
  const recipients = dedupeEmails([...(settings.financeNotifyEmails ?? []), ...(settings.payableAlertEmails ?? [])])
  const due = selectDueAlerts(entries as AlertCandidate[], now)
  if (!recipients.length || !due.length) return { orgId, sent: 0, candidates: due.length }

  let sent = 0
  for (const { entry, milestone } of due) {
    const { subject, html, text } = payableAlertContent(org?.name ?? orgId, entry, milestone, APP_URL())
    if (await sendResendEmail(recipients, subject, html, text, FINANCE_FROM())) {
      sent++
      await AccountEntry.updateOne({ _id: entry._id }, { $set: { [`dueAlerts.${milestone}`]: now } })
    }
  }
  return { orgId, sent, candidates: due.length }
}

// Cron entry point: sweep every org.
export async function payableAlertSweepAllOrgs(now = new Date()): Promise<PayableAlertSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: PayableAlertSweepResult[] = []
  for (const o of orgs) out.push(await payableAlertSweep((o as any).slug, now))
  return out
}
