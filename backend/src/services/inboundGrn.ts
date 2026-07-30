import Organization from '../models/Organization'
import { pdfHash } from './poDedup'
import { parseGrnPdf, type ParsedGrn } from './grnParse'
import { resolveGrnToPo, type GrnResolution } from './grnMatch'
import { commitGrn } from './grnReceipt'
import { fetchInboundPdfBase64, senderAllowed, extractEmail } from './resendInbound'
import { sendResendEmail, resolveRecipients, esc } from './email'

// Orchestrates one inbound `email.received` event into a GRN. The webhook route has already verified
// the Svix signature (proving the request is really from Resend); everything here is trust + parse +
// file. The PDF parse and PO match REUSE the same services the manual GRN page uses, so an auto-filed
// GRN goes through identical reconciliation / HACCP logic — no parallel commit path to drift.

// The event fields we consume (a subset of Resend's data payload).
export interface InboundEmailEvent { emailId: string; from: string; to: string[]; subject?: string }

export type InboundGrnStatus = 'committed' | 'review' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundGrnOutcome { status: InboundGrnStatus; reason: string; poNumber?: string }

// Strip plus-addressing (`grn+foo@x` → `grn@x`) and lower-case, so a tagged address still maps to
// the org that owns the base mailbox.
function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  if (at < 0) return e
  const local = e.slice(0, at).split('+')[0]
  return `${local}${e.slice(at)}`
}

// Find the (enabled) org whose inbound GRN address matches any recipient of this email. Returns the
// org slug (== orgId) + its inboundGrn settings, or null when no org claims the address.
export async function resolveInboundOrg(
  recipients: string[],
): Promise<{ orgId: string; inbound: { allowedSenders: string[] }; settings: any } | null> {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.inboundGrn.enabled': true }).select('slug settings').lean() as any[]
  for (const o of orgs) {
    const addr = normalizeRecipient(String(o?.settings?.inboundGrn?.address ?? ''))
    if (addr && wanted.has(addr)) {
      return { orgId: o.slug, inbound: { allowedSenders: o.settings.inboundGrn.allowedSenders ?? [] }, settings: o.settings }
    }
  }
  return null
}

// Is the parse trustworthy enough to auto-commit without a human? Requires a PO number, a client
// identifier, at least one line, and every line a positive integer-ish quantity. Anything weaker
// routes to human review even when the PO matched.
export function parseConfident(parsed: ParsedGrn): boolean {
  if (!parsed?.poNumber) return false
  if (!parsed.client?.gstin && !parsed.client?.name) return false
  if (!parsed.lines?.length) return false
  return parsed.lines.every(l => Number.isFinite(l.receivedQty) && l.receivedQty > 0)
}

// PURE decision: given the PO-match result + the parse, what should happen? Duplicate ⇒ skip; a clean
// parse matched to exactly one PO ⇒ auto-commit; everything else (no PO, ambiguous, or a shaky
// parse) ⇒ send to a human. No IO — unit-tested directly.
export function decideInboundGrn(
  resolution: GrnResolution, parsed: ParsedGrn,
): { action: 'commit' | 'review' | 'skip'; reason: string } {
  if (resolution.resolution === 'duplicate') return { action: 'skip', reason: 'duplicate' }
  if (!parseConfident(parsed)) return { action: 'review', reason: 'low_confidence' }
  if (resolution.resolution === 'matched') return { action: 'commit', reason: 'matched' }
  return { action: 'review', reason: resolution.resolution }   // no_po | ambiguous
}

const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

// Best-effort operator notification (auto-filed confirmations + "needs a human" handoffs). Reuses the
// org's PO notify recipients; silent when none / no API key (sendResendEmail hard-returns).
async function notify(orgId: string, settings: any, subject: string, lines: string[]): Promise<void> {
  const to = resolveRecipients(settings)
  if (!to.length) return
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${appBase()}/grn" style="color:#2563eb">Open GRN in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${appBase()}/grn`)
}

// Dependency seam so tests can drive the orchestrator without network (Resend fetch + Claude parse).
export interface InboundGrnDeps {
  fetchPdf?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string } | null>
  parsePdf?: (base64: string) => Promise<ParsedGrn>
}

export async function processInboundGrn(
  evt: InboundEmailEvent, deps: InboundGrnDeps = {},
): Promise<InboundGrnOutcome> {
  const fetchPdf = deps.fetchPdf ?? fetchInboundPdfBase64
  const parsePdf = deps.parsePdf ?? parseGrnPdf

  const org = await resolveInboundOrg(evt.to ?? [])
  if (!org) return { status: 'ignored', reason: 'no_matching_org' }

  // Signature proves it's really Resend; the allowlist proves we trust THIS sender.
  if (!senderAllowed(evt.from, org.inbound.allowedSenders)) {
    await notify(org.orgId, org.settings, 'GRN email from an un-allowlisted sender', [
      `An email with subject "${evt.subject ?? '(no subject)'}" arrived from ${extractEmail(evt.from)} but that sender is not on the inbound GRN allowlist, so it was NOT filed.`,
      'Add the sender under System Admin → Inbound GRN if it is legitimate, or upload the GRN manually.',
    ])
    return { status: 'rejected', reason: 'sender_not_allowed' }
  }

  const apiKey = process.env.RESEND_API_KEY ?? ''
  const pdf = await fetchPdf(evt.emailId, apiKey)
  if (!pdf) {
    await notify(org.orgId, org.settings, 'GRN email had no PDF to file', [
      `An email from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") had no PDF attachment, so nothing was filed.`,
    ])
    return { status: 'error', reason: 'no_pdf' }
  }

  const parsed = await parsePdf(pdf.base64)
  const fileHash = pdfHash(pdf.base64)
  const resolution = await resolveGrnToPo(org.orgId, parsed, fileHash)
  const decision = decideInboundGrn(resolution, parsed)

  if (decision.action === 'skip') {
    return { status: 'skipped', reason: decision.reason }   // duplicate — already filed, stay quiet
  }

  if (decision.action === 'commit') {
    const po = resolution.matchedPo!
    const r = await commitGrn(org.orgId, po.poNumber, po.clientGstin, {
      uploadedBy: 'inbound-email', uploadedByName: `Inbound: ${extractEmail(evt.from)}`,
      fileHash, fileUrl: null, parsedPoNumber: parsed.poNumber ?? null, parsedLines: parsed.lines,
      source: 'inbound_email', sourceEmailFrom: extractEmail(evt.from), sourceEmailId: evt.emailId,
    })
    if (!r.ok) {
      // Lost a race (committed between resolve and commit) or another guard fired → hand to a human.
      await notify(org.orgId, org.settings, `GRN email could not be auto-filed (${po.poNumber})`, [
        `A GRN from ${extractEmail(evt.from)} matched PO ${po.poNumber} but could not be filed automatically (${r.error}).`,
        'Please review and upload it on the GRN page.',
      ])
      return { status: 'review', reason: r.error ?? 'commit_failed', poNumber: po.poNumber }
    }
    await notify(org.orgId, org.settings, `GRN auto-filed against ${po.poNumber}`, [
      `A GRN emailed by ${extractEmail(evt.from)} was parsed and filed automatically against PO ${po.poNumber} (${po.clientName ?? 'client'}).`,
      `Lines received: ${parsed.lines.map(l => `${l.clientSku}×${l.receivedQty}`).join(', ')}.`,
      'Open MFlow to review the reconciliation.',
    ])
    return { status: 'committed', reason: 'matched', poNumber: po.poNumber }
  }

  // review — no PO / ambiguous / low-confidence parse.
  const detail = decision.reason === 'no_po' ? 'no matching PO was found'
    : decision.reason === 'ambiguous' ? 'it matched more than one PO'
    : 'the parse was not confident enough to file automatically'
  await notify(org.orgId, org.settings, 'GRN email needs manual filing', [
    `A GRN from ${extractEmail(evt.from)} ("${evt.subject ?? '(no subject)'}") could not be auto-filed because ${detail}.`,
    parsed.poNumber ? `Parsed PO: ${parsed.poNumber}.` : 'No PO number was read from the document.',
    parsed.lines?.length ? `Parsed lines: ${parsed.lines.map(l => `${l.clientSku}×${l.receivedQty}`).join(', ')}.` : 'No lines were read.',
    'Please upload it on the GRN page.',
  ])
  return { status: 'review', reason: decision.reason }
}
