import Organization from '../models/Organization'
import { extractEmail, senderAllowed, fetchInboundEmailText, listInboundAttachments } from './resendInbound'
import { sendResendEmail, resolveRoleRecipients, esc } from './email'
import { ingestAdvice, parkEmail, PAYERS, type AdviceOutcome } from './payments'
import type { ParsedAdvice } from './paymentAdviceParse'
import type { InboundEmailEvent } from './inboundGrn'
import { classifySubject } from './inboundDebitNote'

// Payment advices by email (B2B payments spec, D13). Clients' advices are auto-forwarded from shobhit@millstory.in
// to the GRN inbox, so the stage runs BEFORE the debit-note and GRN stages on that address and claims a mail by its
// ORIGINAL sender — Zoho (Noice) or Eternal (Hyperpure, Blinkit). Gmail's filter forward keeps the original From;
// a hand forward puts it in the body ("From: … <sap@zomato.com>"), so both are read. A claimed mail never falls
// through to the GRN catch-all; one that can't be read is parked on the Payments screen, never dropped.

export interface InboundPaymentOutcome { status: 'filed' | 'parked' | 'ignored' | 'rejected' | 'error'; reason: string; results?: AdviceOutcome[] }

const PAYER_SENDERS: string[] = Object.values(PAYERS).map(p => p.sender)

// Pure: is this mail from a payer? `body` is only consulted for a hand forward.
export function payerSenderOf(from: string, body: string | null): string | null {
  const f = extractEmail(from)
  if (PAYER_SENDERS.includes(f)) return f
  if (!body) return null
  const head = body.slice(0, 4000).toLowerCase()
  return PAYER_SENDERS.find(s => head.includes(s)) ?? null
}

async function resolveOrg(recipients: string[]): Promise<any | null> {
  const want = new Set(recipients.map(r => extractEmail(r)).filter(Boolean))
  if (!want.size) return null
  const orgs = await Organization.find({ 'settings.inboundPayment.enabled': true, 'settings.inboundGrn.enabled': true }).select('slug settings company').lean() as any[]
  return orgs.find(o => want.has(extractEmail(String(o.settings?.inboundGrn?.address ?? '')))) ?? null
}

export const PAYMENT_ROLES = ['plant_manager', 'accountant']
const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')
async function notify(orgId: string, subject: string, lines: string[]): Promise<void> {
  const to = await resolveRoleRecipients(orgId, ['plant_manager'])
  if (!to.length) return
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${appBase()}/payments" style="color:#2563eb">Open Payments in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${appBase()}/payments`)
}

export interface InboundPaymentDeps {
  fetchText?: (emailId: string, apiKey: string) => Promise<string>
  fetchPdfs?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string }[]>
  parsePdf?: (b64: string) => Promise<ParsedAdvice>
}

async function fetchAllPdfs(emailId: string, apiKey: string): Promise<{ filename: string; base64: string }[]> {
  const atts = (await listInboundAttachments(emailId, apiKey)).filter(a => a.downloadUrl && (a.contentType.toLowerCase().includes('pdf') || a.filename.toLowerCase().endsWith('.pdf')))
  const out: { filename: string; base64: string }[] = []
  for (const a of atts.slice(0, 10)) {
    const resp = await fetch(a.downloadUrl)
    if (!resp.ok) throw new Error(`resend attachment download ${resp.status}`)
    out.push({ filename: a.filename, base64: Buffer.from(await resp.arrayBuffer()).toString('base64') })
  }
  return out
}

export async function processInboundPayment(evt: InboundEmailEvent, deps: InboundPaymentDeps = {}): Promise<InboundPaymentOutcome> {
  const org = await resolveOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_matching_org' }
  // Moksh's debit notes come out of the same Zoho account — they belong to the debit-note stage, always.
  const subj = classifySubject(evt.subject)
  if (subj.kind === 'debit_note' || subj.kind === 'debit_note_like' || subj.kind === 'grn') return { status: 'ignored', reason: 'not_a_payment_advice' }
  const key = process.env.RESEND_API_KEY ?? ''
  const fetchText = deps.fetchText ?? fetchInboundEmailText
  let payer = payerSenderOf(evt.from, null)
  // A hand forward (or a filter forward that rewrote From) only from a sender the GRN inbox already trusts. Zoho's
  // subject wording isn't pinned down, so the body is read for any trusted mail that might be one — cheap, and a GRN
  // mail simply names no payer.
  if (!payer && senderAllowed(evt.from, org.settings?.inboundGrn?.allowedSenders ?? []) && !/\bgrn\b|purchase\s*order|\bpo\b/i.test(evt.subject ?? '')) {
    payer = payerSenderOf(evt.from, await fetchText(evt.emailId, key).catch(() => ''))
  }
  if (!payer) return { status: 'ignored', reason: 'not_a_payment_advice' }

  try {
    const pdfs = await (deps.fetchPdfs ?? fetchAllPdfs)(evt.emailId, key)
    if (!pdfs.length) {
      await parkEmail(org, evt, 'no_pdf')
      await notify(org.slug, 'Payment advice email had no PDF', [`"${evt.subject ?? '(no subject)'}" from ${payer} arrived with no PDF attached, so nothing could be read. Upload the advice on the Payments page.`])
      return { status: 'parked', reason: 'no_pdf' }
    }
    const results: AdviceOutcome[] = []
    for (const f of pdfs) results.push(await ingestAdvice(org, { base64: f.base64, source: 'inbound_email', emailId: evt.emailId, subject: evt.subject ?? null }, deps.parsePdf))
    const parked = results.filter(r => r.status === 'parked')
    if (parked.length) await notify(org.slug, 'Payment advice needs a look', [
      `"${evt.subject ?? '(no subject)'}" from ${payer}: ${parked.length} advice${parked.length === 1 ? '' : 's'} could not be queued (${parked.map(p => p.reason).join(', ')}).`,
      'It is parked on the Payments page.',
    ])
    return { status: parked.length ? 'parked' : 'filed', reason: results.map(r => r.reason).join(','), results }
  } catch (err) {
    console.error('[inbound-payment] failed', { org: org.slug, emailId: evt.emailId }, err)
    await parkEmail(org, evt, 'exception').catch(e => console.error('[inbound-payment] park failed', e))
    return { status: 'error', reason: 'exception' }
  }
}
