import Organization from '../models/Organization'
import Challan from '../models/Challan'
import ClientTerms from '../models/ClientTerms'
import ClientSkuMapping from '../models/ClientSkuMapping'
import CreditNote from '../models/CreditNote'
import { pdfHash } from './poDedup'
import { parseDebitNotePdf, debitNoteArithmeticErrors, isNonGst, type ParsedDebitNote } from './debitNoteParse'
import { fetchInboundDebitNotePdfBase64, senderAllowed, extractEmail } from './resendInbound'
import { sendResendEmail, resolveRoleRecipients, esc, rupees } from './email'
import type { InboundEmailEvent } from './inboundGrn'

// Orchestrates one inbound `email.received` event into a debit note awaiting confirmation (slice 1 of
// docs/superpowers/specs/2026-10-06-credit-note-automation-design.md). Nothing here numbers or issues a
// credit note — a human confirms every one (D2). The job is: never miss a debit note, never mis-file one.
//
// Runs BEFORE the GRN catch-all. Mail is claimed when it arrives at the org's debit-note address, OR at the
// GRN address with a debit-note subject. The second case is the real one: clients auto-forward everything to
// us, so `from` is always our own forwarding mailbox and only the SUBJECT tells a debit note from a GRN (D11).

export type InboundDebitNoteStatus = 'awaiting_confirmation' | 'parked' | 'skipped' | 'rejected' | 'ignored' | 'error'
export interface InboundDebitNoteOutcome { status: InboundDebitNoteStatus; reason: string; number?: string }

// ---- subject discrimination (pure) ---------------------------------------------------------------------

// Moksh/Zoho: "The Debit Note MBF-DN787921 has been created in Moksh Enterprises Private Limited for RAINIER
// FOODS AND HEALTH PRIVATE LIMITED". Tolerant of any stack of Re:/Fwd:/Fw: prefixes.
const PREFIX = /^\s*((re|fwd?|fw)\s*:\s*)+/i
// Since 13 Oct 2026 the number carries a '#' ("The Debit Note #BLR-DN877941 has been created…") — not part of it.
const DEBIT_NOTE_SUBJECT = /^the debit note #?(\S+) has been created in (.+?) for (.+?)\s*$/i
const GRN_SUBJECT = /^grn & purchase return (\S+) \|\| (.+) \|\| (\w+)_(\S+)\s*$/i
// Anything that SMELLS like a debit note but doesn't match the exact template: a reworded subject must be
// parked for a human, never fall through to the GRN parser (D11).
const DEBIT_NOTE_LIKE = /debit\s*note|vendor\s*credit|credit\s*note/i

export type SubjectClass =
  | { kind: 'debit_note'; number: string; issuerName: string; recipientName: string }
  | { kind: 'grn' }
  | { kind: 'debit_note_like' }
  | { kind: 'other' }

export function classifySubject(subject: string | null | undefined): SubjectClass {
  const s = String(subject ?? '').replace(PREFIX, '').trim()
  const dn = DEBIT_NOTE_SUBJECT.exec(s)
  if (dn) return { kind: 'debit_note', number: dn[1], issuerName: dn[2].trim(), recipientName: dn[3].trim() }
  if (GRN_SUBJECT.test(s)) return { kind: 'grn' }
  if (DEBIT_NOTE_LIKE.test(s)) return { kind: 'debit_note_like' }
  return { kind: 'other' }
}

// Company-name matching key: "Rainier Foods & Health Pvt. Ltd" ≡ "RAINIER FOODS AND HEALTH PRIVATE LIMITED".
export function companyKey(name: string | null | undefined): string {
  return String(name ?? '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/).filter(Boolean)
    .map(w => w === 'pvt' ? 'private' : w === 'ltd' ? 'limited' : w === 'co' ? 'company' : w)
    .filter(w => w !== 'm' && w !== 's')   // "M/s"
    .join(' ')
}

// ---- trust decision (pure) -----------------------------------------------------------------------------

export interface TrustContext {
  ourLegalName: string | null
  ourGstin: string | null
  knownClientGstins: Set<string>
}

// Why a parsed debit note can't go straight to the confirmation queue, or null when it can. Asserts BOTH
// parties (§1): it is raised against US, by a client we actually supply — so a notification copied from a
// different vendor's mailbox can never be filed as ours. And its figures add up (debitNoteArithmeticErrors).
export function debitNoteParkReason(p: ParsedDebitNote, subject: SubjectClass, ctx: TrustContext): string | null {
  // Second safety net (§1): the document must describe ITSELF as a debit note.
  if (p.documentKind !== 'debit_note') return `not_a_debit_note:${p.documentKind}`
  if (!p.number) return 'no_note_number'
  if (subject.kind === 'debit_note' && subject.number.toUpperCase() !== p.number.toUpperCase()) return 'subject_number_mismatch'

  // Recipient must be us. Assert on every identity we have configured; with none configured we can't assert.
  if (!ctx.ourLegalName && !ctx.ourGstin) return 'company_identity_unset'
  if (ctx.ourGstin && p.recipient.gstin !== ctx.ourGstin.toUpperCase()) return 'recipient_not_us'
  if (ctx.ourLegalName) {
    const ours = companyKey(ctx.ourLegalName)
    if (p.recipient.name && companyKey(p.recipient.name) !== ours) return 'recipient_not_us'
    if (subject.kind === 'debit_note' && companyKey(subject.recipientName) !== ours) return 'recipient_not_us'
  }

  // Issuer must be a client we supply, and the subject must name the same company the document does.
  if (!p.issuer.gstin || !ctx.knownClientGstins.has(p.issuer.gstin)) return 'unknown_client'
  if (subject.kind === 'debit_note' && p.issuer.name && companyKey(subject.issuerName) !== companyKey(p.issuer.name)) return 'subject_issuer_mismatch'

  // D10: a physical purchase RETURN also needs stock back in and may cite a different invoice — out of scope
  // for v1. Park it with its own reason so the human raises that credit note by hand. (No return sample seen
  // yet; Moksh's shortage notes carry 'QDN' or nothing.)
  if (p.discrepancyType && /return|rtv|\bprn\b/i.test(p.discrepancyType)) return 'purchase_return'
  const errs = debitNoteArithmeticErrors(p)
  if (errs.length) return `arithmetic:${errs.join(',')}`
  // A non-GST note never names one: the confirmer types the invoice the deduction came off.
  if (!p.poNo && !p.claimedInvoiceNo && !isNonGst(p)) return 'no_po_or_invoice'   // nothing to find our invoice by
  return null
}

// ---- org resolution ------------------------------------------------------------------------------------

function normalizeRecipient(addr: string): string {
  const e = extractEmail(addr)
  const at = e.indexOf('@')
  if (at < 0) return e
  return `${e.slice(0, at).split('+')[0]}${e.slice(at)}`
}

// The org with debit-note intake enabled that owns a recipient address — either its dedicated debit-note
// address or its GRN address. `via` says which, since the GRN address only counts with a debit-note subject.
export async function resolveDebitNoteOrg(recipients: string[]): Promise<{ org: any; via: 'debit_note' | 'grn' } | null> {
  const wanted = new Set(recipients.map(normalizeRecipient).filter(Boolean))
  if (!wanted.size) return null
  const orgs = await Organization.find({ 'settings.inboundDebitNote.enabled': true }).select('slug settings company').lean() as any[]
  for (const o of orgs) {
    const dn = normalizeRecipient(String(o?.settings?.inboundDebitNote?.address ?? ''))
    if (dn && wanted.has(dn)) return { org: o, via: 'debit_note' }
  }
  for (const o of orgs) {
    const grn = normalizeRecipient(String(o?.settings?.inboundGrn?.address ?? ''))
    if (grn && o?.settings?.inboundGrn?.enabled && wanted.has(grn)) return { org: o, via: 'grn' }
  }
  return null
}

// ---- notify --------------------------------------------------------------------------------------------

// Access per D18: these roles can act on the Credit Notes screen. Only the plant manager gets the debit-note
// emails (asked 20 Oct 2026) — the others still see every note on the screen.
export { parkText }
export const CREDIT_NOTE_ROLES = ['plant_manager', 'ops_manager', 'accountant']
export const DEBIT_NOTE_MAIL_ROLES = ['plant_manager']
const appBase = () => (process.env.APP_BASE_URL || 'https://mflow.web.app').replace(/\/$/, '')

async function notify(orgId: string, subject: string, lines: string[]): Promise<void> {
  const to = await resolveRoleRecipients(orgId, DEBIT_NOTE_MAIL_ROLES)
  if (!to.length) return
  const html = `<div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;color:#111">`
    + lines.map(l => `<p style="font-size:14px;margin:6px 0">${esc(l)}</p>`).join('')
    + `<p style="font-size:13px;margin-top:12px"><a href="${appBase()}/credit-notes" style="color:#2563eb">Open Credit Notes in MFlow →</a></p></div>`
  await sendResendEmail(to, subject, html, lines.join('\n') + `\n\n${appBase()}/credit-notes`)
}

const PARK_TEXT: Record<string, string> = {
  sender_not_allowed: 'it came from a sender that is not on the inbound allowlist',
  no_pdf: 'the email had no PDF attached',
  subject_unrecognised: 'its subject looks like a debit note but does not match the expected format',
  company_identity_unset: 'our company legal name / GSTIN is not set in Company Profile, so MFlow cannot check the note is addressed to us',
  recipient_not_us: 'it does not appear to be addressed to our company',
  unknown_client: 'it was raised by a GSTIN we have never dispatched to',
  subject_number_mismatch: 'the note number in the email subject differs from the one on the PDF',
  subject_issuer_mismatch: 'the company named in the email subject differs from the one on the PDF',
  no_note_number: 'no debit note number could be read',
  no_po_or_invoice: 'it names neither a PO nor an invoice, so there is nothing to find our invoice by',
  exception: 'of an unexpected error while reading it',
  purchase_return: 'it is a purchase RETURN (goods sent back) — MFlow does not handle returns yet, so raise this credit note by hand and book the stock back in',
}
const parkText = (reason: string) => PARK_TEXT[reason]
  ?? (reason.startsWith('arithmetic:') ? 'its figures did not add up on our read (likely a misread digit)'
    : reason.startsWith('not_a_debit_note:') ? 'the attached document does not appear to be a debit note' : reason)

// ---- orchestrator --------------------------------------------------------------------------------------

export interface InboundDebitNoteDeps {
  fetchPdf?: (emailId: string, apiKey: string) => Promise<{ filename: string; base64: string } | null>
  parsePdf?: (base64: string) => Promise<ParsedDebitNote>
}

// Park a row a human must look at. Keyed on the email id so a Resend retry of the same event can't stack
// duplicates; a later successful upload of the same document lands on the number/hash dedupe instead.
async function park(org: any, evt: InboundEmailEvent, reason: string, extra: Record<string, any> = {}): Promise<void> {
  const isTest = org?.settings?.mode === 'pilot'
  const existing = evt.emailId ? await CreditNote.findOne({ orgId: org.slug, 'debitNote.emailId': evt.emailId }).select('_id').lean() : null
  if (existing) return
  await CreditNote.create({
    orgId: org.slug, isTest, status: 'parked', parkReason: reason,
    clientGstin: extra.clientGstin ?? null, clientName: extra.clientName ?? null,
    debitNote: { source: 'inbound_email', emailId: evt.emailId || null, emailSubject: evt.subject ?? null, ...extra.debitNote },
  })
}

// One debit-note PDF → a CreditNote row, whichever door it came through: the email pipeline, a manual upload,
// or "re-read" on a parked row. `subjectClass: null` means a human brought the document in by hand (upload /
// re-read), which stands in for the email-subject assertion; every document-level check still runs.
export interface IngestInput {
  base64: string
  source: 'inbound_email' | 'upload'
  emailId?: string | null
  subject?: string | null
  subjectClass: SubjectClass | null
  replaceId?: string | null        // the parked row this supersedes (re-read / corrected upload)
  quiet?: boolean                  // a human is watching the screen — skip the notification email
}
export async function ingestDebitNote(
  org: any, input: IngestInput, parsePdf: (b64: string) => Promise<ParsedDebitNote> = parseDebitNotePdf,
): Promise<InboundDebitNoteOutcome & { id?: string }> {
  const orgId: string = org.slug
  const notOwn = input.replaceId ? { _id: { $ne: input.replaceId } } : {}
  const fileHash = pdfHash(input.base64)
  // Dedupe on bytes before paying for a parse (a re-forward of the identical notification).
  if (await CreditNote.exists({ orgId, 'debitNote.fileHash': fileHash, status: { $ne: 'parked' }, ...notOwn })) return { status: 'skipped', reason: 'duplicate_file' }

  const parsed = await parsePdf(input.base64)
  // …and on the note number (same note, re-rendered PDF → different bytes). A dismissed row counts: dismissal is
  // a human decision, and a re-forward must not quietly reopen it. A PARKED row with the same number is
  // superseded instead — that is how a corrected upload clears a parked email.
  let replaceId = input.replaceId ?? null
  if (parsed.number) {
    const same = await CreditNote.findOne({ orgId, 'debitNote.number': parsed.number, ...notOwn }).select('status').lean() as any
    if (same && same.status !== 'parked') return { status: 'skipped', reason: 'duplicate_number', number: parsed.number, id: String(same._id) }
    if (same && !replaceId) replaceId = String(same._id)
  }

  const [ourGstins, termsGstins] = await Promise.all([
    Challan.distinct('clientGstin', { orgId }) as Promise<string[]>,
    ClientTerms.distinct('clientGstin', { orgId }) as Promise<string[]>,
  ])
  const ctx: TrustContext = {
    ourLegalName: org.company?.legalName ?? null,
    ourGstin: org.company?.gstin ?? null,
    knownClientGstins: new Set([...ourGstins, ...termsGstins].filter(Boolean).map(g => g.toUpperCase())),
  }
  // D11: by email, only the exact template subject is trusted; anything else (reworded, or a stray on the
  // dedicated address) is parked for a human even if the document itself looks fine.
  const reason = input.subjectClass && input.subjectClass.kind !== 'debit_note'
    ? 'subject_unrecognised'
    : debitNoteParkReason(parsed, input.subjectClass ?? { kind: 'other' }, ctx)

  // Resolve each line's pack size to the client's SKU when exactly one mapping has that size. Ambiguity is
  // left null — confirmation matches by pack size against the invoice lines anyway.
  const clientGstin = parsed.issuer.gstin
  const skus = clientGstin ? await ClientSkuMapping.find({ orgId, clientGstin }).select('clientSku packSizeGrams').lean() as any[] : []
  const lines = parsed.lines.map(l => {
    const fits = l.packSizeGrams ? skus.filter(s => s.packSizeGrams === l.packSizeGrams) : []
    return { ...l, clientSku: fits.length === 1 ? fits[0].clientSku : null }
  })
  const terms = clientGstin ? await ClientTerms.findOne({ orgId, clientGstin }).select('clientName').lean() as any : null
  const clientName = terms?.clientName ?? parsed.issuer.name

  const debitNote = {
    number: parsed.number, date: parsed.date, referenceNumber: parsed.referenceNumber,
    discrepancyType: parsed.discrepancyType, grnNo: parsed.grnNo, poNo: parsed.poNo,
    claimedInvoiceNo: parsed.claimedInvoiceNo, issuer: parsed.issuer, recipient: parsed.recipient,
    lines, taxRows: parsed.taxRows, taxable: parsed.taxable, adjustment: parsed.adjustment, total: parsed.total,
    appliedBills: parsed.appliedBills, fileHash, pdf: Buffer.from(input.base64, 'base64'),
    source: input.source, emailId: input.emailId ?? null, emailSubject: input.subject ?? null,
  }
  const isTest = org.settings?.mode === 'pilot'
  const status = reason ? 'parked' : 'awaiting_confirmation'
  let id: string
  try {
    // A parked row — from an earlier failed attempt on the same email, or the one being re-read / replaced —
    // is superseded, not duplicated. Only ever deletes PARKED rows.
    const stale: any[] = [{ 'debitNote.emailId': input.emailId || '__none__' }]
    if (replaceId) stale.push({ _id: replaceId })
    await CreditNote.deleteMany({ orgId, status: 'parked', $or: stale })
    const created = await CreditNote.create({ orgId, isTest, status, parkReason: reason, clientGstin, clientName, kind: isNonGst(parsed) ? 'non_gst' : 'gst', debitNote })
    id = String(created._id)
  } catch (e: any) {
    if (e?.code === 11000) return { status: 'skipped', reason: 'duplicate_number', number: parsed.number ?? undefined }   // lost a race
    throw e
  }

  const summary = `${parsed.number ?? '(no number)'} from ${clientName ?? 'unknown client'}`
    + (parsed.total != null ? ` — ${rupees(parsed.total)}` : '')
    + (parsed.poNo ? `, PO ${parsed.poNo}` : '')
  if (reason) {
    if (!input.quiet) await notify(orgId, `Debit note needs a look — ${parsed.number ?? 'unreadable'}`, [
      `Debit note ${summary} could not be queued for confirmation because ${parkText(reason)}.`,
      'It is parked on the Credit Notes page. A credit note must still be raised against it.',
    ])
    return { status: 'parked', reason, number: parsed.number ?? undefined, id }
  }
  if (!input.quiet && isNonGst(parsed)) await notify(orgId, `Debit note received — ${parsed.number}`, [
    `Debit note ${summary} carries no GST (${lines.map(l => l.description).join('; ')}).`,
    'On the Credit Notes page, enter the invoice the client deducted it from, and issue the non-GST credit note.',
  ])
  else if (!input.quiet) await notify(orgId, `Debit note received — ${parsed.number}`, [
    `Debit note ${summary} is awaiting confirmation.`,
    `Lines: ${lines.map(l => `${l.description} × ${l.units}`).join('; ')}.`,
    'Until a credit note is raised against it, we pay output GST on goods the client did not accept.',
  ])
  return { status: 'awaiting_confirmation', reason: 'queued', number: parsed.number!, id }
}

export async function processInboundDebitNote(
  evt: InboundEmailEvent, deps: InboundDebitNoteDeps = {},
): Promise<InboundDebitNoteOutcome> {
  const fetchPdf = deps.fetchPdf ?? fetchInboundDebitNotePdfBase64
  const parsePdf = deps.parsePdf ?? parseDebitNotePdf

  const hit = await resolveDebitNoteOrg(evt.to ?? [])
  if (!hit) return { status: 'ignored', reason: 'no_matching_org' }
  const { org, via } = hit
  const orgId: string = org.slug
  const subject = classifySubject(evt.subject)

  // On the GRN address, only a debit-note(-like) subject is ours; everything else is the GRN pipeline's.
  if (via === 'grn' && subject.kind !== 'debit_note' && subject.kind !== 'debit_note_like') return { status: 'ignored', reason: 'not_a_debit_note_subject' }
  // On the dedicated address, a GRN that strayed here is handed back to the GRN pipeline untouched.
  if (via === 'debit_note' && subject.kind === 'grn') return { status: 'ignored', reason: 'grn_subject' }

  const allowed = [...(org.settings?.inboundDebitNote?.allowedSenders ?? []), ...(via === 'grn' ? org.settings?.inboundGrn?.allowedSenders ?? [] : [])]
  if (!senderAllowed(evt.from, allowed)) {
    await park(org, evt, 'sender_not_allowed')
    await notify(orgId, 'Debit note email from an un-allowlisted sender', [
      `An email "${evt.subject ?? '(no subject)'}" arrived from ${extractEmail(evt.from)}, which is not on the inbound allowlist, so it was NOT read.`,
      'If it is a genuine debit note, upload the PDF on the Credit Notes page. A credit note must still be raised against it.',
    ])
    return { status: 'rejected', reason: 'sender_not_allowed' }
  }

  try {
    // A reworded subject is parked, never guessed at — but still fetch + parse so the human sees the content.
    const file = await fetchPdf(evt.emailId, process.env.RESEND_API_KEY ?? '')
    if (!file) {
      await park(org, evt, 'no_pdf')
      await notify(orgId, 'Debit note email had no PDF', [
        `"${evt.subject ?? '(no subject)'}" arrived with no PDF attached, so nothing could be read.`,
        'Download the debit note from the client portal and upload it on the Credit Notes page.',
      ])
      return { status: 'parked', reason: 'no_pdf' }
    }

    return await ingestDebitNote(org, { base64: file.base64, source: 'inbound_email', emailId: evt.emailId || null, subject: evt.subject ?? null, subjectClass: subject }, parsePdf)
  } catch (err) {
    console.error('[inbound-debit-note] pipeline failed', { orgId, emailId: evt.emailId }, err)
    await park(org, evt, 'exception').catch(e => console.error('[inbound-debit-note] park failed', e))
    await notify(orgId, 'Debit note email could not be processed', [
      `"${evt.subject ?? '(no subject)'}" could not be read because of an unexpected error.`,
      'Open the original email and upload the debit note on the Credit Notes page.',
    ]).catch(e => console.error('[inbound-debit-note] failure-notify failed', e))
    return { status: 'error', reason: 'exception' }
  }
}
