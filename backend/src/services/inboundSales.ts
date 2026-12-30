import Organization from '../models/Organization'
import { fetchInboundCsvText, fetchInboundEmailText, senderAllowed, extractEmail } from './resendInbound'
import { ChannelSalesParseError } from './channelSalesParse'
import { ingestChannelSalesCsv } from './channelSalesIngest'
import type { InboundEmailEvent } from './inboundGrn'
import { getPotentiallyDelisted, DELISTED_LOOKBACK_DAYS, type DelistedReport } from './channelSalesDelisted'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'

// Orchestrates one inbound `email.received` event into channel sell-through rows. The webhook route
// has already verified the Svix signature; everything here is trust + parse + commit.
//
// Unlike the GRN/PO pipelines this calls NO model — the channel's export is a fixed-schema CSV, so
// the parse is deterministic string code that costs nothing per email and cannot hallucinate a
// number. It also needs no duplicate detection: the ingest layer's unique key makes re-forwarding
// the same (or an overlapping) report a no-op, which is the whole point, since every export restates
// the month to date.

// Gmail sends its forwarding-confirmation (the one carrying the code that ACTIVATES an auto-forward)
// from this fixed address — never the human who configured the forward. Without a carve-out the
// confirmation is rejected as an unknown sender and the forward can never be verified, which is
// exactly what happened on 2026-09-07. It is not a data path: we only surface the code, never ingest.
const FORWARDING_CONFIRMATION_SENDER = 'forwarding-noreply@google.com'

export type InboundSalesStatus = 'committed' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundSalesOutcome {
  status: InboundSalesStatus
  reason: string
  channel?: string
  inserted?: number
  unchanged?: number
  updated?: number
  /** Sale dates the report covers, when it parsed. */
  window?: { from: Date; to: Date } | null
  /** Rows the parser could not use (bad date, blank listing…); the rest still loaded. */
  rowsSkipped?: number
  /** Renamed columns identified by their contents — always spelled out in the receipt. */
  inferred?: { field: string; header: string }[]
}

// Every report that reaches the sales address gets a receipt to the plant managers — loaded or not.
// FirstClub renamed a column in Sep 2026 and every report after it was rejected for a month with only
// a log line to show for it; nobody looks at the log, so the receipt is the alarm.
export const SALES_RECEIPT_ROLES = ['plant_manager']

const REASON_TEXT: Record<string, string> = {
  sender_not_allowed: 'it came from a sender that is not on the allowed list',
  no_csv_attachment: 'the email had no CSV attached',
  forwarding_confirmation: 'it is a Gmail forwarding confirmation, not a report — the code is in the mflow-api service log',
  no_api_key: 'the server could not read the attachment (no email API key)',
  unexpected_error: 'of an unexpected server error (details in the mflow-api log)',
}
const FIELD_TEXT: Record<string, string> = {
  saleDate: 'the sale date', channelSku: 'the listing id', productName: 'the product name',
  city: 'the city', units: 'units sold', gmv: 'GMV',
}
function reasonText(reason: string): string {
  if (reason.startsWith('parse_failed:missing_columns:')) {
    return `the report's columns changed — no column for ${reason.slice('parse_failed:missing_columns:'.length)}. Someone needs to map the new column name`
  }
  if (reason.startsWith('parse_failed:')) return `the report could not be read (${reason.slice('parse_failed:'.length)})`
  return REASON_TEXT[reason] ?? reason
}
const day = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

const shortDay = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const CITY_TEXT: Record<string, string> = { BLR: 'Bangalore', HYD: 'Hyderabad' }

// Product and city names come out of the emailed file, and the From header it is trusted on can be
// forged. Keep only characters a product name needs, and no dot except in a plain decimal ("2.5kg"):
// without dots, colons or @ a mail client has nothing to turn into a link. Cut first, so the
// patterns only ever see a short string.
const MAX_DELISTED_ROWS = 40
const MAX_DELISTED_CITIES = 6
function reportName(s: string, max = 100): string {
  const clean = s.slice(0, 300).normalize('NFKC').slice(0, 300)
    .replace(/[^\p{L}\p{M}\p{N} ()&+,'%/.-]/gu, ' ')
    .replace(/[\d.]*\.[\d.]*/g, m => (/^\d+\.\d+$/.test(m) ? m : ' '))
    .replace(/ +/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function delistedSection(d: DelistedReport): { html: string; text: string } {
  const days = `${shortDay(d.from)} or ${shortDay(d.asOf)}`
  const title = `Potentially delisted: no sales on ${days}`
  const note = `Products that sold in the city in the ${DELISTED_LOOKBACK_DAYS} days before, but not on ${days}. Biggest sellers first; slow sellers can miss two days by chance.`
  const text = [title, note]
  let html = `<h3 style="margin:24px 0 4px">${esc(title)}</h3><p>${esc(note)}</p>`
  const th = 'text-align:left;padding:4px 12px 4px 0;border-bottom:1px solid #ccc'
  const td = 'padding:4px 12px 4px 0;border-bottom:1px solid #eee'
  for (const c of d.cities.slice(0, MAX_DELISTED_CITIES)) {
    const name = CITY_TEXT[c.city] ?? reportName(c.city, 20)
    const items = c.items.slice(0, MAX_DELISTED_ROWS).map(i => ({ ...i, productName: reportName(i.productName) }))
    const more = c.items.length > items.length ? `and ${c.items.length - items.length} more` : ''
    const heading = c.reported ? `${name} (${c.items.length})` : name
    html += `<h4 style="margin:16px 0 4px">${esc(heading)}</h4>`
    if (!c.items.length) {
      const line = c.reported
        ? 'None.'
        : `The report has no ${name} sales at all for at least one of these days, so nothing is listed. Check the report.`
      html += `<p>${esc(line)}</p>`
      text.push(`${heading}\n${line}`)
      continue
    }
    html += `<table style="border-collapse:collapse;font-size:13px"><tr><th style="${th}">Product</th><th style="${th}">Last sold</th><th style="${th}">Units, ${DELISTED_LOOKBACK_DAYS} days before</th></tr>`
      + items.map(i => `<tr><td style="${td}">${esc(i.productName)}</td><td style="${td}">${shortDay(i.lastSold)}</td><td style="${td}">${i.priorUnits}</td></tr>`).join('')
      + '</table>' + (more ? `<p>${more}</p>` : '')
    text.push(`${heading}\n` + items.map(i => `- ${i.productName}: last sold ${shortDay(i.lastSold)}, ${i.priorUnits} units in the ${DELISTED_LOOKBACK_DAYS} days before`).join('\n') + (more ? `\n${more}` : ''))
  }
  return { html, text: text.join('\n\n') }
}

// Only our own words, the sender address and (from allowed senders' reports) product names go into the receipt. The subject is shown only for
// allowed senders, and no email body is ever relayed: the From header is spoofable, and a receipt
// sent from our domain must not carry an outsider's text to the plant managers.
export function salesReceiptContent(
  o: InboundSalesOutcome, evt: Pick<InboundEmailEvent, 'from' | 'subject'>,
  delisted?: DelistedReport | null,
): { subject: string; html: string; text: string } {
  const channel = o.channel ?? 'channel'
  const loaded = o.status === 'committed'
  const subject = loaded
    ? `Channel sales loaded — ${channel}${o.window ? `, ${day(o.window.from)} to ${day(o.window.to)}` : ''}`
    : `Channel sales NOT loaded — ${channel}`
  const lines = loaded
    ? [
        o.window ? `Covers ${day(o.window.from)} to ${day(o.window.to)}.` : '',
        `${o.inserted ?? 0} new rows, ${o.unchanged ?? 0} already held, ${o.updated ?? 0} changed.`,
        o.rowsSkipped ? `${o.rowsSkipped} rows could not be read and were left out.` : '',
        o.inferred?.length
          ? `Heads up: the report's column names changed. Read by content — ${o.inferred.map(c => `"${c.header}" as ${FIELD_TEXT[c.field] ?? c.field}`).join(', ')}. Check the Channel Sales page looks right.`
          : '',
      ]
    : [`Nothing was saved because ${reasonText(o.reason)}.`, o.status === 'error' ? 'The email service will retry it.' : '']
  const trusted = o.reason !== 'sender_not_allowed' && o.reason !== 'forwarding_confirmation'
  const meta = `From ${extractEmail(evt.from) || '—'}${trusted ? ` · subject: ${evt.subject || '—'}` : ''}`
  const body = [...lines.filter(Boolean), meta]
  const section = loaded && delisted?.cities.length ? delistedSection(delisted) : null
  const text = body.join('\n\n') + (section ? `\n\n${section.text}` : '')
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#1b1b22">`
    + body.map(l => `<p>${esc(l)}</p>`).join('') + (section?.html ?? '') + `</div>`
  return { subject, html, text }
}

async function sendSalesReceipt(orgId: string, o: InboundSalesOutcome, evt: InboundEmailEvent) {
  try {
    const to = await resolveRoleRecipients(orgId, SALES_RECEIPT_ROLES)
    // The list is an extra: if it fails, the loaded / NOT loaded receipt must still go out.
    const delisted = o.status === 'committed' && o.channel && o.window
      ? await getPotentiallyDelisted(orgId, o.channel, o.window.to).catch(err => {
          console.error('[inbound-sales] potentially-delisted list failed', err)
          return null
        })
      : null
    const c = salesReceiptContent(o, evt, delisted)
    await sendResendEmail(to, c.subject, c.html, c.text)
  } catch (err) {
    console.error('[inbound-sales] receipt email failed', err)   // never let the receipt fail the ingest
  }
}

function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  if (at < 0) return e
  return `${e.slice(0, at).split('+')[0]}${e.slice(at)}`
}

// Find the (enabled) org whose inbound sales address matches any recipient. Returns null when no org
// claims the address — the signal the webhook uses to fall through to the other pipelines.
export async function resolveInboundSalesOrg(recipients: string[]) {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.inboundSales.enabled': true })
    .select('slug settings.inboundSales').lean() as any[]
  for (const o of orgs) {
    const cfg = o?.settings?.inboundSales ?? {}
    const addr = normalizeRecipient(String(cfg.address ?? ''))
    if (addr && wanted.has(addr)) {
      return {
        orgId: o.slug,
        allowedSenders: (cfg.allowedSenders ?? []) as string[],
        channel: String(cfg.channel || 'firstclub'),
      }
    }
  }
  return null
}

export async function processInboundSales(evt: InboundEmailEvent): Promise<InboundSalesOutcome> {
  const org = await resolveInboundSalesOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_org_for_address' }
  try {
    const outcome = await processForOrg(evt, org)
    await sendSalesReceipt(org.orgId, outcome, evt)
    return outcome
  } catch (err) {
    await sendSalesReceipt(org.orgId, { status: 'error', reason: 'unexpected_error', channel: org.channel }, evt)
    throw err
  }
}

async function processForOrg(
  evt: InboundEmailEvent,
  org: NonNullable<Awaited<ReturnType<typeof resolveInboundSalesOrg>>>,
): Promise<InboundSalesOutcome> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return { status: 'error', reason: 'no_api_key', channel: org.channel }

  // Setting up an auto-forward is a legitimate step that arrives from Google, not from a person on
  // the allowlist. Log the body so the operator can read the code out of the service log instead of
  // hunting for a mail that was silently dropped. Never ingested — always terminal.
  if (extractEmail(evt.from).toLowerCase() === FORWARDING_CONFIRMATION_SENDER) {
    const body = await fetchInboundEmailText(evt.emailId, apiKey).catch(() => '')
    console.log(`[inbound-sales] Gmail forwarding confirmation for ${org.orgId} — subject: ${evt.subject ?? '—'}\n${body.slice(0, 2000)}`)
    return { status: 'skipped', reason: 'forwarding_confirmation', channel: org.channel }
  }

  if (!senderAllowed(evt.from, org.allowedSenders)) {
    // Name the subject too: a rejection is otherwise invisible, and the sender alone rarely says
    // WHICH mail was turned away.
    console.warn(`[inbound-sales] rejected ${evt.from} for ${org.orgId} — subject: ${evt.subject ?? '—'}`)
    return { status: 'rejected', reason: 'sender_not_allowed', channel: org.channel }
  }

  const file = await fetchInboundCsvText(evt.emailId, apiKey)
  // A forwarded thread with no CSV (a "did you get this?" reply) is a normal, non-error outcome.
  if (!file) return { status: 'skipped', reason: 'no_csv_attachment', channel: org.channel }

  try {
    const r = await ingestChannelSalesCsv(org.orgId, org.channel, file.text, file.filename)
    return {
      status: 'committed',
      reason: r.inserted ? 'ingested' : 'no_new_rows',
      channel: org.channel,
      inserted: r.inserted, unchanged: r.unchanged, updated: r.updated,
      window: r.window, rowsSkipped: r.rejected.length, inferred: r.inferred,
    }
  } catch (err) {
    // A shape change in the export is a real signal (someone edited the report) — name it in the
    // outcome so it shows in the webhook log rather than looking like a transient failure.
    if (err instanceof ChannelSalesParseError) {
      return { status: 'rejected', reason: `parse_failed:${err.message}`, channel: org.channel }
    }
    throw err   // unexpected → webhook returns 500 → Resend retries
  }
}
