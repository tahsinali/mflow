import Organization from '../models/Organization'
import { fetchInboundCsvText, senderAllowed, extractEmail } from './resendInbound'
import { ChannelSalesParseError } from './channelSalesParse'
import { ingestChannelSalesCsv } from './channelSalesIngest'
import type { InboundEmailEvent } from './inboundGrn'

// Orchestrates one inbound `email.received` event into channel sell-through rows. The webhook route
// has already verified the Svix signature; everything here is trust + parse + commit.
//
// Unlike the GRN/PO pipelines this calls NO model — the channel's export is a fixed-schema CSV, so
// the parse is deterministic string code that costs nothing per email and cannot hallucinate a
// number. It also needs no duplicate detection: the ingest layer's unique key makes re-forwarding
// the same (or an overlapping) report a no-op, which is the whole point, since every export restates
// the month to date.

export type InboundSalesStatus = 'committed' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundSalesOutcome {
  status: InboundSalesStatus
  reason: string
  channel?: string
  inserted?: number
  unchanged?: number
  updated?: number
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

  if (!senderAllowed(evt.from, org.allowedSenders)) {
    return { status: 'rejected', reason: 'sender_not_allowed', channel: org.channel }
  }

  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return { status: 'error', reason: 'no_api_key', channel: org.channel }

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
