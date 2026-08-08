import Organization from '../models/Organization'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'
import { overdueDetail, attentionRows, type OverdueRow, type AttentionRow } from './complianceDashboard'

// Daily "missed checks" digest for managers. Compliance/upkeep completion is otherwise PULL-only: the
// doer sees their own overdue card and the verifier sees awaiting sign-offs, but a manager only learns
// that scheduled work was skipped by opening the Upkeep dashboard. This is the push channel for that —
// one email per org per IST day summarising what is overdue, what failed, and what has sat unverified.
//
// Reuses the EXACT dashboard computations (overdueDetail + attentionRows) so the email and the screen
// can never disagree. Routed by role (auto-updates with staff), best-effort, a no-op without recipients
// or RESEND_API_KEY. Fired from the nightly compliance overdue sweep's all-orgs path.
const COMPLIANCE_DIGEST_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/compliance/dashboard`
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const MAX_ROWS = 15   // keep the email skimmable; the dashboard has the full list

const istDayKey = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)
const overdueText = (d: number) => (d === 1 ? '1 day' : `${d} days`)

// Claim the right to send today's digest, atomically — a single conditional update so two racing
// callers can't both win. Watermark set BEFORE the send (a failed send waits until tomorrow: under-
// sending a digest is a nuisance, re-sending on every sweep is a reason to mute the sender). Claimed
// only once we know there is something to report AND a recipient, so a clean morning doesn't burn the day.
export async function claimComplianceDigestDay(orgId: string, today: string): Promise<boolean> {
  const claimed = await Organization.findOneAndUpdate(
    { slug: orgId, 'settings.lastComplianceDigestOn': { $ne: today } },
    { $set: { 'settings.lastComplianceDigestOn': today } },
  ).lean()
  return Boolean(claimed)
}

export interface ComplianceDigestData {
  overdue: OverdueRow[]
  failed: AttentionRow[]        // state 'failed' | 'repeat_fail'
  staleAwaiting: AttentionRow[] // awaiting sign-off > 24h
}

// Nothing to say → don't send. A clean day should be silent, not a "0 overdue" email nobody reads.
export function hasComplianceDigestContent(d: ComplianceDigestData): boolean {
  return d.overdue.length > 0 || d.failed.length > 0 || d.staleAwaiting.length > 0
}

// Pure content builder — kept separate so it is unit-testable without a mailer or a DB.
export function complianceDigestContent(orgName: string, d: ComplianceDigestData, appUrl: string): { subject: string; html: string; text: string } {
  const nOver = d.overdue.length, nFail = d.failed.length, nWait = d.staleAwaiting.length
  const parts: string[] = []
  if (nOver) parts.push(`${nOver} overdue`)
  if (nFail) parts.push(`${nFail} failed`)
  if (nWait) parts.push(`${nWait} unverified`)
  const subject = `⚠ Upkeep: ${parts.join(' · ')} · ${orgName}`

  const section = (title: string, colour: string, rows: string[]): string =>
    rows.length ? `<p style="font-size:13px;margin:16px 0 4px;color:${colour}"><b>${title}</b></p>`
      + `<table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${rows.join('')}</tbody></table>` : ''

  const cell = (s: string, style = '') => `<td style="padding:4px 8px;${style}">${s}</td>`
  const overRows = d.overdue.slice(0, MAX_ROWS).map(r =>
    `<tr>${cell(`<b>${esc(r.label)}</b>`)}${cell(esc(r.who), 'color:#666')}`
    + `${cell(overdueText(r.overdueDays), 'text-align:right;white-space:nowrap;color:#b91c1c')}</tr>`)
  const failRows = d.failed.slice(0, MAX_ROWS).map(r =>
    `<tr>${cell(`<b>${esc(r.label)}</b>${r.reason ? ` — ${esc(r.reason)}` : ''}`)}${cell(esc(r.who), 'color:#666')}</tr>`)
  const waitRows = d.staleAwaiting.slice(0, MAX_ROWS).map(r =>
    `<tr>${cell(`<b>${esc(r.label)}</b>`)}${cell(esc(r.who), 'color:#666')}${cell(`${Math.round(r.ageHours / 24)}d`, 'text-align:right;color:#b45309')}</tr>`)

  const more = (n: number) => (n > MAX_ROWS ? `<p style="font-size:12px;color:#888;margin:2px 0">…and ${n - MAX_ROWS} more</p>` : '')
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:640px;color:#111">
      <p style="font-size:15px">Upkeep summary for <b>${esc(orgName)}</b> — checks that need a manager's eye.</p>
      ${section('Overdue — not done', '#b91c1c', overRows)}${more(nOver)}
      ${section('Failed → needs rework', '#b91c1c', failRows)}${more(nFail)}
      ${section('Awaiting sign-off over 24h', '#b45309', waitRows)}${more(nWait)}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open the Upkeep dashboard in MFlow →</a></p>
    </div>`

  const textSection = (title: string, lines: string[]) => lines.length ? `\n${title}\n` + lines.join('\n') + '\n' : ''
  const text = `Upkeep summary for ${orgName}.\n`
    + textSection('Overdue — not done:', d.overdue.slice(0, MAX_ROWS).map(r => `  - ${r.label} · ${r.who} · ${overdueText(r.overdueDays)} overdue`))
    + textSection('Failed — needs rework:', d.failed.slice(0, MAX_ROWS).map(r => `  - ${r.label}${r.reason ? ` — ${r.reason}` : ''} · ${r.who}`))
    + textSection('Awaiting sign-off over 24h:', d.staleAwaiting.slice(0, MAX_ROWS).map(r => `  - ${r.label} · ${r.who} · ${Math.round(r.ageHours / 24)}d`))
    + `\n${appUrl}`
  return { subject, html, text }
}

export interface ComplianceDigestResult { orgId: string; overdue: number; failed: number; staleAwaiting: number; sent: boolean }

// Sweep one org. Reuses the dashboard's overdueDetail + attentionRows, so the email is exactly what a
// manager would see if they opened the screen right then.
export async function complianceDigestSweep(orgId: string, now: Date = new Date()): Promise<ComplianceDigestResult> {
  const [overdue, attention] = await Promise.all([overdueDetail(orgId, now), attentionRows(orgId, now)])
  const failed = attention.filter(r => r.state === 'failed' || r.state === 'repeat_fail')
  const staleAwaiting = attention.filter(r => r.state === 'awaiting' && r.ageHours >= 24)
  const data: ComplianceDigestData = { overdue, failed, staleAwaiting }
  const result: ComplianceDigestResult = { orgId, overdue: overdue.length, failed: failed.length, staleAwaiting: staleAwaiting.length, sent: false }

  if (!hasComplianceDigestContent(data)) return result
  const [org, recipients] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name').lean() as any,
    resolveRoleRecipients(orgId, COMPLIANCE_DIGEST_ROLES),
  ])
  if (!recipients.length) return result
  // Claim the day only now that there's something to report AND someone to tell.
  if (!(await claimComplianceDigestDay(orgId, istDayKey(now)))) return result

  const { subject, html, text } = complianceDigestContent(org?.name ?? orgId, data, APP_URL())
  result.sent = await sendResendEmail(recipients, subject, html, text)
  return result
}

// Cron entry point: sweep every org. Fired from the nightly compliance overdue sweep.
export async function complianceDigestSweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; emailsSent: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let emailsSent = 0
  for (const o of orgs) {
    const r = await complianceDigestSweep((o as any).slug, now)
    if (r.sent) emailsSent++
  }
  return { orgs: orgs.length, emailsSent }
}
