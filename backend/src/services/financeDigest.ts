import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import ClientTerms from '../models/ClientTerms'
import { rupees, esc, dedupeEmails, sendResendEmail } from './email'

// Phase 3 of the operational AR/AP layer: the daily reminder sweep. Reads open/committed entries and
// (1) emails an internal cash digest to the org's financeNotifyEmails, (2) emails opted-in clients a
// polite dunning digest of what they owe. No vendor emails (spec §5). Everything is best-effort and a
// no-op without RESEND_API_KEY. The scalar snapshot also powers the Daily Review "Cash" tile.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

// Start of the current IST day, as a UTC instant. An invoice due *today* is not yet overdue.
function istStartOfDay(now: Date): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS)
}

export interface SnapEntry { type: 'receivable' | 'payable'; status: string; amount: number; dueDate: Date | null }

export interface FinanceSnapshot {
  arOutstanding: number   // all open receivables
  apDue: number           // all open payables (received, due to be paid)
  committed: number       // approved-but-not-received payables (pipeline, no due date)
  in7: number             // receivables coming due in the next 7 days (excl. overdue)
  out7: number            // payables coming due in the next 7 days (excl. overdue)
  overdueIn: number       // receivables already past due
  overdueOut: number      // payables already past due
}

// Pure: bucket open/committed entries into the scalars the digest + tile need. `now` is injected so
// the day boundary (overdue vs upcoming) is testable.
export function financeSnapshot(entries: SnapEntry[], now: Date): FinanceSnapshot {
  const todayStart = istStartOfDay(now).getTime()
  const horizon = todayStart + 7 * DAY
  const s: FinanceSnapshot = { arOutstanding: 0, apDue: 0, committed: 0, in7: 0, out7: 0, overdueIn: 0, overdueOut: 0 }
  for (const e of entries) {
    if (e.status === 'committed' && e.type === 'payable') { s.committed += e.amount; continue }
    if (e.status !== 'open') continue
    if (e.type === 'receivable') s.arOutstanding += e.amount; else s.apDue += e.amount
    if (!e.dueDate) continue
    const t = e.dueDate.getTime()
    const overdue = t < todayStart
    const upcoming = t >= todayStart && t < horizon
    if (e.type === 'receivable') { if (overdue) s.overdueIn += e.amount; else if (upcoming) s.in7 += e.amount }
    else { if (overdue) s.overdueOut += e.amount; else if (upcoming) s.out7 += e.amount }
  }
  return s
}

// Pure anti-spam gate for client dunning: a party is re-mailable only if it has never been reminded
// or the last reminder is older than `minDays` (default 5).
export function shouldRemind(lastReminderAt: Date | null | undefined, now: Date, minDays = 5): boolean {
  if (!lastReminderAt) return true
  return now.getTime() - lastReminderAt.getTime() >= minDays * DAY
}

// ── content builders (pure, unit-testable) ───────────────────────────────────────────────────────

export interface DigestLine { party: string; ref: string; amount: number; dueDate: Date | null }
export interface InternalDigestData {
  orgName: string
  snapshot: FinanceSnapshot
  projectedBalance: number | null // opening cash-on-hand + AR − AP, if an opening balance is set
  overdueIn: DigestLine[]; dueSoonIn: DigestLine[]
  overdueOut: DigestLine[]; dueSoonOut: DigestLine[]
  appUrl: string
}

const fmtDate = (d: Date | null) =>
  d ? new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10).split('-').reverse().join('/') : '—'

function lineTable(title: string, lines: DigestLine[], colour: string): string {
  if (!lines.length) return ''
  const rows = lines.map(l =>
    `<tr><td style="padding:4px 8px">${esc(l.party || '—')}</td>`
    + `<td style="padding:4px 8px;color:#666">${esc(l.ref || '')}</td>`
    + `<td style="padding:4px 8px;text-align:right;white-space:nowrap">${fmtDate(l.dueDate)}</td>`
    + `<td style="padding:4px 8px;text-align:right"><b>${rupees(l.amount)}</b></td></tr>`).join('')
  return `<h3 style="margin:16px 0 4px;font-size:14px;color:${colour}">${esc(title)}</h3>`
    + `<table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee"><tbody>${rows}</tbody></table>`
}

// Internal "don't miss anything" cash email → financeNotifyEmails.
export function internalDigestContent(d: InternalDigestData): { subject: string; html: string; text: string } {
  const s = d.snapshot
  const subject = `Cash digest · ${d.orgName} · ${rupees(s.overdueIn + s.in7)} in / ${rupees(s.overdueOut + s.out7)} out (next 7d)`
  const kv = (label: string, val: string) =>
    `<tr><td style="padding:2px 0;color:#666">${esc(label)}</td><td style="padding:2px 0;text-align:right"><b>${val}</b></td></tr>`
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:620px;color:#111">
      <p style="font-size:15px">Daily cash snapshot for <b>${esc(d.orgName)}</b>.</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;margin:8px 0">
        <tbody>
          ${kv('Receivables outstanding', rupees(s.arOutstanding))}
          ${kv('Payables due', rupees(s.apDue))}
          ${kv('Committed (awaiting receipt)', rupees(s.committed))}
          ${d.projectedBalance != null ? kv('Projected balance once dues clear', rupees(d.projectedBalance)) : ''}
        </tbody>
      </table>
      <p style="font-size:13px;margin:8px 0">
        <b>Next 7 days:</b> ${rupees(s.in7)} in · ${rupees(s.out7)} out ·
        <b>Overdue:</b> ${rupees(s.overdueIn)} to collect · ${rupees(s.overdueOut)} to pay
      </p>
      ${lineTable('Overdue — money in (collect)', d.overdueIn, '#b45309')}
      ${lineTable('Due next 7 days — money in', d.dueSoonIn, '#111')}
      ${lineTable('Overdue — money out (pay now)', d.overdueOut, '#b91c1c')}
      ${lineTable('Due next 7 days — money out', d.dueSoonOut, '#111')}
      <p style="font-size:13px;margin-top:16px"><a href="${esc(d.appUrl)}" style="color:#2563eb">Open Cash Flow in MFlow →</a></p>
    </div>`
  const listText = (title: string, lines: DigestLine[]) =>
    lines.length ? `\n${title}\n${lines.map(l => `  - ${l.party || '—'} ${l.ref ? `(${l.ref})` : ''} · due ${fmtDate(l.dueDate)} · ${rupees(l.amount)}`).join('\n')}` : ''
  const text = `Daily cash snapshot for ${d.orgName}.\n\n`
    + `Receivables outstanding: ${rupees(s.arOutstanding)}\nPayables due: ${rupees(s.apDue)}\n`
    + `Committed (awaiting receipt): ${rupees(s.committed)}\n`
    + `${d.projectedBalance != null ? `Projected balance once dues clear: ${rupees(d.projectedBalance)}\n` : ''}`
    + `\nNext 7 days: ${rupees(s.in7)} in / ${rupees(s.out7)} out\nOverdue: ${rupees(s.overdueIn)} to collect / ${rupees(s.overdueOut)} to pay\n`
    + listText('Overdue — money in (collect):', d.overdueIn)
    + listText('Due next 7 days — money in:', d.dueSoonIn)
    + listText('Overdue — money out (pay now):', d.overdueOut)
    + listText('Due next 7 days — money out:', d.dueSoonOut)
    + `\n\n${d.appUrl}`
  return { subject, html, text }
}

// Outward client dunning digest (AR, opt-in only). Polite, lists their outstanding invoices.
export function clientDunningContent(clientName: string, orgName: string, lines: DigestLine[], now: Date): { subject: string; html: string; text: string } {
  const total = lines.reduce((a, l) => a + l.amount, 0)
  const overdue = lines.filter(l => l.dueDate && l.dueDate.getTime() < istStartOfDay(now).getTime())
  const subject = `Payment reminder · ${orgName} · ${rupees(total)} outstanding`
  const rows = lines.map(l => {
    const isOverdue = l.dueDate && l.dueDate.getTime() < istStartOfDay(now).getTime()
    return `<tr><td style="padding:4px 8px">${esc(l.ref || '—')}</td>`
      + `<td style="padding:4px 8px;text-align:right;white-space:nowrap;color:${isOverdue ? '#b91c1c' : '#666'}">${fmtDate(l.dueDate)}${isOverdue ? ' (overdue)' : ''}</td>`
      + `<td style="padding:4px 8px;text-align:right"><b>${rupees(l.amount)}</b></td></tr>`
  }).join('')
  const html = `
    <div style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;color:#111">
      <p style="font-size:15px">Dear ${esc(clientName || 'Customer')},</p>
      <p style="font-size:14px">This is a friendly reminder from <b>${esc(orgName)}</b> regarding the following ${lines.length === 1 ? 'invoice' : 'invoices'}${overdue.length ? ` (${overdue.length} overdue)` : ''}:</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;border:1px solid #eee">
        <thead><tr style="background:#f7f7f7"><th style="text-align:left;padding:4px 8px">Invoice</th><th style="text-align:right;padding:4px 8px">Due</th><th style="text-align:right;padding:4px 8px">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="font-size:14px;margin:12px 0"><b>Total outstanding: ${rupees(total)}</b></p>
      <p style="font-size:13px;color:#666">If payment is already on its way, please disregard this note. Thank you for your business.</p>
    </div>`
  const text = `Dear ${clientName || 'Customer'},\n\nA friendly reminder from ${orgName} regarding the following invoice(s):\n\n`
    + lines.map(l => `  - ${l.ref || '—'} · due ${fmtDate(l.dueDate)} · ${rupees(l.amount)}`).join('\n')
    + `\n\nTotal outstanding: ${rupees(total)}\n\nIf payment is already on its way, please disregard this note. Thank you.`
  return { subject, html, text }
}

// ── sweep (one org) ──────────────────────────────────────────────────────────────────────────────

export interface FinanceSweepResult {
  orgId: string
  snapshot: FinanceSnapshot
  internalSent: boolean
  clientsReminded: number
}

const APP_URL = () => `${(process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')}/accounts`
// Finance/dunning emails brand their own sender when set (customer-facing dunning shouldn't read
// "Purchasing"); otherwise fall back to the shared PO sender inside sendResendEmail.
const FINANCE_FROM = () => process.env.FINANCE_EMAIL_FROM || undefined

function toDigestLine(e: any): DigestLine {
  return { party: e.party?.name ?? '', ref: e.source?.ref ?? '', amount: e.amount ?? 0, dueDate: e.dueDate ? new Date(e.dueDate) : null }
}

export async function financeSweep(orgId: string, now = new Date()): Promise<FinanceSweepResult> {
  const [org, entries] = await Promise.all([
    Organization.findOne({ slug: orgId }).select('name settings').lean() as any,
    AccountEntry.find({ orgId, status: { $in: ['open', 'committed'] } })
      .select('type status amount dueDate party source lastReminderAt').lean() as any,
  ])
  const settings = org?.settings ?? {}
  const snapshot = financeSnapshot(entries.map((e: any) => ({ type: e.type, status: e.status, amount: e.amount ?? 0, dueDate: e.dueDate ? new Date(e.dueDate) : null })), now)
  const projectedBalance = settings.cashOnHand != null ? settings.cashOnHand + snapshot.arOutstanding - snapshot.apDue : null

  // 1) Internal digest to the org's finance recipients.
  const todayStart = istStartOfDay(now).getTime()
  const horizon = todayStart + 7 * DAY
  const openReceivables = entries.filter((e: any) => e.type === 'receivable' && e.status === 'open' && e.dueDate)
  const openPayables = entries.filter((e: any) => e.type === 'payable' && e.status === 'open' && e.dueDate)
  const inWindow = (e: any) => new Date(e.dueDate).getTime() >= todayStart && new Date(e.dueDate).getTime() < horizon
  const isOverdue = (e: any) => new Date(e.dueDate).getTime() < todayStart
  const byDue = (a: any, b: any) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime()

  const recipients = dedupeEmails(settings.financeNotifyEmails)
  let internalSent = false
  if (recipients.length) {
    const { subject, html, text } = internalDigestContent({
      orgName: org?.name ?? orgId, snapshot, projectedBalance, appUrl: APP_URL(),
      overdueIn: openReceivables.filter(isOverdue).sort(byDue).map(toDigestLine),
      dueSoonIn: openReceivables.filter(inWindow).sort(byDue).map(toDigestLine),
      overdueOut: openPayables.filter(isOverdue).sort(byDue).map(toDigestLine),
      dueSoonOut: openPayables.filter(inWindow).sort(byDue).map(toDigestLine),
    })
    internalSent = await sendResendEmail(recipients, subject, html, text, FINANCE_FROM())
  }

  // 2) Client dunning (opt-in). Group open receivables by client GSTIN; a client is dunned only if
  // opted in (ClientTerms.sendReminders + billingEmail) and not reminded within the anti-spam window.
  let clientsReminded = 0
  const byClient = new Map<string, any[]>()
  for (const e of openReceivables) {
    const key = e.party?.gstin || e.party?.name || ''
    if (!key) continue
    if (!byClient.has(key)) byClient.set(key, [])
    byClient.get(key)!.push(e)
  }
  if (byClient.size) {
    const terms = await ClientTerms.find({ orgId, sendReminders: true }).select('clientGstin clientName billingEmail').lean() as any[]
    const termByGstin = new Map(terms.map(t => [t.clientGstin, t]))
    for (const [key, clientEntries] of byClient) {
      const t = termByGstin.get(key)
      const email = dedupeEmails([t?.billingEmail])
      if (!t || !email.length) continue
      // Only dun if at least one of this client's invoices is out of its anti-spam window.
      const remindable = clientEntries.filter((e: any) => shouldRemind(e.lastReminderAt ? new Date(e.lastReminderAt) : null, now))
      if (!remindable.length) continue
      const lines = clientEntries.slice().sort(byDue).map(toDigestLine)
      const { subject, html, text } = clientDunningContent(t.clientName || clientEntries[0].party?.name || 'Customer', org?.name ?? orgId, lines, now)
      if (await sendResendEmail(email, subject, html, text, FINANCE_FROM())) {
        clientsReminded++
        await AccountEntry.updateMany(
          { _id: { $in: remindable.map((e: any) => e._id) } },
          { $set: { lastReminderAt: now }, $inc: { reminderCount: 1 } })
      }
    }
  }

  return { orgId, snapshot, internalSent, clientsReminded }
}

// Cron entry point: sweep every org.
export async function financeSweepAllOrgs(now = new Date()): Promise<FinanceSweepResult[]> {
  const orgs = await Organization.find().select('slug').lean()
  const out: FinanceSweepResult[] = []
  for (const o of orgs) out.push(await financeSweep((o as any).slug, now))
  return out
}
