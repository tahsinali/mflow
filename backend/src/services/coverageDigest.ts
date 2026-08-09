import Organization from '../models/Organization'
import { computeCoverageFlags } from './coverageFlags'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'

// Daily email for po_uncoverable — the "this firm PO can't be filled from current stock" condition.
// It's a STANDING condition (not a discrete event): it lives derived-only on the Live Alarms board and
// clears the moment stock is received or the PO ships. So we don't persist/page per-PO (that would flap);
// instead a once-a-day sweep emails ONE digest per org listing every currently-uncoverable PO. Routed by
// role (auto-updates with staff), best-effort, no-op without recipients or RESEND_API_KEY. Fired from the
// daily inventory shortage cron (all-orgs path only), so cold-start boot sweeps never re-send.
const COVERAGE_DIGEST_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']
const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/flags`
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

const fmtDate = (iso: string): string => {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10).split('-').reverse().join('/')
}

// Exported: reused by routes/plan.ts (plan-driven milling) for the default `day` query param.
export const istDayKey = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)

// Claim the right to send today's coverage digest, atomically. The host inventory sweep fires every
// ~10 min, so without this the digest would re-send all day. Single-document conditional update, so two
// racing instances can't both win. Watermark set BEFORE the send (a failed send waits until tomorrow —
// under-sending a digest is a nuisance, spamming every 10 min is a reason to mute the sender). Claimed
// only once we know there's something to send + a recipient, so a quiet morning doesn't burn the day.
export async function claimCoverageDigestDay(orgId: string, today: string): Promise<boolean> {
  const claimed = await Organization.findOneAndUpdate(
    { slug: orgId, 'settings.lastCoverageDigestOn': { $ne: today } },
    { $set: { 'settings.lastCoverageDigestOn': today } },
  ).lean()
  return Boolean(claimed)
}

export interface CoverageDigestLine { poNumber: string; dueDate: string; message: string }

// Pure content builder: one row per uncoverable PO, soonest-dispatch first (the input order).
export function coverageDigestContent(orgName: string, lines: CoverageDigestLine[], appUrl: string): { subject: string; html: string; text: string } {
  const n = lines.length
  const subject = `⚠ ${n} PO${n === 1 ? '' : 's'} can't be filled from stock · ${orgName}`
  const rows = lines.map(l =>
    `<tr><td style="padding:4px 8px;white-space:nowrap"><b>${esc(l.poNumber)}</b></td>`
    + `<td style="padding:4px 8px;text-align:right;white-space:nowrap;color:#666">due ${fmtDate(l.dueDate)}</td>`
    + `<td style="padding:4px 8px;color:#b91c1c">${esc(l.message.replace(/^.*?—\s*/, ''))}</td></tr>`).join('')
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:620px;color:#111">
      <p style="font-size:15px"><b>${n} firm PO${n === 1 ? '' : 's'}</b> can't be filled from current stock for <b>${esc(orgName)}</b>.</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${rows}</tbody></table>
      <p style="font-size:13px;margin-top:16px"><a href="${esc(appUrl)}" style="color:#2563eb">Open Live Alarms in MFlow →</a></p>
    </div>`
  const text = `${n} firm PO${n === 1 ? '' : 's'} can't be filled from current stock for ${orgName}.\n\n`
    + lines.map(l => `  - ${l.poNumber} · due ${fmtDate(l.dueDate)} · ${l.message.replace(/^.*?—\s*/, '')}`).join('\n')
    + `\n\n${appUrl}`
  return { subject, html, text }
}

export interface CoverageDigestResult { orgId: string; count: number; sent: boolean }

// Sweep one org: if any PO is uncoverable, email the coverage roles a single digest. Reuses the exact
// board computation (computeCoverageFlags) so the email and the Live Alarms board never disagree.
export async function coverageDigestSweep(orgId: string, now: Date = new Date()): Promise<CoverageDigestResult> {
  const flags = await computeCoverageFlags(orgId, now)
  if (!flags.length) return { orgId, count: 0, sent: false }
  const [org, recipients] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name').lean() as any,
    resolveRoleRecipients(orgId, COVERAGE_DIGEST_ROLES),
  ])
  if (!recipients.length) return { orgId, count: flags.length, sent: false }
  // Cap at one email per org per IST day (the host sweep fires every ~10 min). Claim only now that
  // there's something to report + someone to tell, so an early-morning all-clear doesn't burn the day.
  if (!(await claimCoverageDigestDay(orgId, istDayKey(now)))) return { orgId, count: flags.length, sent: false }
  const lines: CoverageDigestLine[] = flags.map(f => ({
    poNumber: String((f.payload as any).poNumber ?? ''),
    dueDate: String((f.payload as any).dueDate ?? ''),
    message: f.message,
  }))
  const { subject, html, text } = coverageDigestContent(org?.name ?? orgId, lines, APP_URL())
  const sent = await sendResendEmail(recipients, subject, html, text)
  return { orgId, count: flags.length, sent }
}

// Cron entry point: sweep every org.
export async function coverageDigestSweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; uncoverablePos: number; emailsSent: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let uncoverablePos = 0, emailsSent = 0
  for (const o of orgs) {
    const r = await coverageDigestSweep((o as any).slug, now)
    uncoverablePos += r.count
    if (r.sent) emailsSent++
  }
  return { orgs: orgs.length, uncoverablePos, emailsSent }
}
