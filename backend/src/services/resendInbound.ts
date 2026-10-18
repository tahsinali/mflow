import crypto from 'crypto'
import { zipEntryNames } from './podInvoices'

// --- Resend inbound (email.received) plumbing --------------------------------------------------
// Resend delivers inbound mail as a Svix-signed `email.received` webhook whose payload is METADATA
// ONLY (no body, no attachment bytes). We (1) verify the Svix signature so nobody can forge a GRN,
// (2) check the sender against the org's allowlist, and (3) pull the attachment bytes out-of-band
// via Resend's Attachments API (the webhook carries only attachment ids). Kept SDK-free (global
// fetch + node:crypto) to match services/email.ts.

// The three Svix headers on every webhook.
export interface SvixHeaders { id?: string | null; timestamp?: string | null; signature?: string | null }

const TOLERANCE_SECONDS = 5 * 60   // reject replays / clock skew beyond 5 minutes (Svix default)

// Verify a Svix (Resend) webhook signature. The signed content is `${id}.${timestamp}.${body}`,
// HMAC-SHA256'd with the secret's base64 body (secret looks like `whsec_<base64>`). The signature
// header is a space-separated list of `v1,<base64sig>` entries (key rotation) — any match passes.
// Returns false on any missing header, a stale timestamp, or no matching signature. `now` is
// injectable for deterministic tests.
export function verifyResendSignature(
  secret: string, headers: SvixHeaders, body: Buffer | string, now: Date = new Date(),
): boolean {
  const { id, timestamp, signature } = headers
  if (!secret || !id || !timestamp || !signature) return false

  const ts = Number(timestamp)
  if (!Number.isFinite(ts)) return false
  if (Math.abs(Math.floor(now.getTime() / 1000) - ts) > TOLERANCE_SECONDS) return false

  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const payload = Buffer.isBuffer(body) ? body.toString('utf8') : body
  const signedContent = `${id}.${timestamp}.${payload}`
  const expected = crypto.createHmac('sha256', secretBytes).update(signedContent).digest('base64')
  const expectedBuf = Buffer.from(expected)

  // Header entry is `v1,<sig> v1,<sig2> ...`; strip the version prefix and constant-time compare each.
  return signature.split(' ').some(part => {
    const sig = part.includes(',') ? part.split(',')[1] : part
    const got = Buffer.from(sig)
    return got.length === expectedBuf.length && crypto.timingSafeEqual(got, expectedBuf)
  })
}

// Gmail sends the forwarding confirmation (the code that ACTIVATES an auto-forward) from this fixed address,
// never from the human who set the forward up — so it can never be on an inbox's allowlist.
export const FORWARDING_CONFIRMATION_SENDER = 'forwarding-noreply@google.com'

// The mailbox asking to forward to us, read off the confirmation's subject: "(#123) Gmail Forwarding
// Confirmation - Receive Mail from jo@acme.com" (Workspace brands it, e.g. "The Millery Forwarding
// confirmation – Receive mail from …"). null when the subject doesn't name one.
export function forwardingRequester(subject: string | null | undefined): string | null {
  const m = /receive mail from\s+<?([^\s<>()]+@[^\s<>()]+?)>?\s*\)?\s*$/i.exec(String(subject ?? '').trim())
  return m ? m[1].toLowerCase() : null
}

// Pull the bare address out of a `From` value that may be `"Acme Foods <ap@acme.com>"` or plain.
export function extractEmail(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim()
  const m = s.match(/<([^>]+)>/)
  return (m ? m[1] : s).trim().toLowerCase()
}

// Is `from` permitted for this org? An allowlist entry is either a full address (`ap@acme.com`) or a
// whole domain (`@acme.com`). Matching is case-insensitive; the bare address is compared (display
// name stripped). Empty allowlist ⇒ nobody is allowed (deny by default).
export function senderAllowed(from: string, allowed: string[] | undefined): boolean {
  const email = extractEmail(from)
  if (!email || !email.includes('@')) return false
  const domain = email.slice(email.indexOf('@'))   // includes the '@'
  for (const raw of allowed ?? []) {
    const a = String(raw ?? '').trim().toLowerCase()
    if (!a) continue
    if (a.startsWith('@')) { if (domain === a) return true }
    else if (a === email) return true
  }
  return false
}

// Fetch an inbound email's plain-text body (falls back to HTML with tags stripped). Used to recover a PO
// reference that a client names only in the covering email, not in the GRN attachment. Best-effort: the
// caller treats a throw / empty as "no body" and proceeds on the attachment alone.
export async function fetchInboundEmailText(emailId: string, apiKey: string): Promise<string> {
  const resp = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (!resp.ok) throw new Error(`resend email fetch ${resp.status}`)
  const body = await resp.json() as any
  const text = typeof body?.text === 'string' ? body.text : ''
  if (text.trim()) return text
  const html = typeof body?.html === 'string' ? body.html : ''
  return html.replace(/<[^>]+>/g, ' ')   // crude tag-strip so parenthesised refs survive
}

export interface InboundAttachment { id: string; filename: string; contentType: string; downloadUrl: string }

// List an inbound email's attachments (metadata + a short-lived signed download_url). Resend:
// GET /emails/receiving/{emailId}/attachments  →  { data: [{ id, filename, content_type, download_url }] }.
export async function listInboundAttachments(emailId: string, apiKey: string): Promise<InboundAttachment[]> {
  const resp = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}/attachments`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (!resp.ok) throw new Error(`resend attachments list ${resp.status}: ${await resp.text().catch(() => '')}`)
  const body = await resp.json() as any
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  return rows.map((a: any) => ({
    id: String(a?.id ?? ''),
    filename: String(a?.filename ?? ''),
    contentType: String(a?.content_type ?? a?.contentType ?? ''),
    downloadUrl: String(a?.download_url ?? a?.downloadUrl ?? ''),
  }))
}

// Choose which attachment to file from a list, given a type predicate `match`. Disambiguation when
// several attachments share the target type (e.g. GRN + a tax invoice, both PDFs): the actual GRN
// file is always named with "grn" and the siblings never are, so prefer a filename containing
// "grn"; fall back to the first type match when none does. Returns null when nothing matches. Pure
// (no I/O) so the selection rule is unit-testable.
export function pickGrnAttachment(
  atts: InboundAttachment[], match: (a: InboundAttachment) => boolean, prefer = 'grn',
): InboundAttachment | null {
  const candidates = atts.filter(a => a.downloadUrl && match(a))
  return candidates.find(a => a.filename.toLowerCase().includes(prefer)) ?? candidates[0] ?? null
}

// Download the attachment matching `match` as base64. Returns null when none matches (nothing to
// auto-file). Shared by the PDF and xlsx selectors so both use identical list/download plumbing.
async function fetchInboundAttachmentBase64(
  emailId: string, apiKey: string, match: (a: InboundAttachment) => boolean, fallbackName: string,
  prefer = 'grn',
): Promise<{ filename: string; base64: string } | null> {
  const atts = await listInboundAttachments(emailId, apiKey)
  const hit = pickGrnAttachment(atts, match, prefer)
  if (!hit) return null
  const resp = await fetch(hit.downloadUrl)
  if (!resp.ok) throw new Error(`resend attachment download ${resp.status}`)
  const buf = Buffer.from(await resp.arrayBuffer())
  return { filename: hit.filename || fallbackName, base64: buf.toString('base64') }
}

// Fetch the GRN PDF attachment of an inbound email as base64 (prefers a "grn"-named PDF, else the
// first PDF). Detection is content-type first, `.pdf` filename as a fallback.
export function fetchInboundPdfBase64(
  emailId: string, apiKey: string,
): Promise<{ filename: string; base64: string } | null> {
  return fetchInboundAttachmentBase64(emailId, apiKey,
    a => a.contentType.toLowerCase().includes('pdf') || a.filename.toLowerCase().endsWith('.pdf'),
    'grn.pdf')
}

// Fetch a debit-note PDF attachment (prefers a "DN"-named PDF — Moksh names it after the note, e.g.
// "BLR-DN833226.pdf" — else the first PDF).
export function fetchInboundDebitNotePdfBase64(
  emailId: string, apiKey: string,
): Promise<{ filename: string; base64: string } | null> {
  return fetchInboundAttachmentBase64(emailId, apiKey,
    a => a.contentType.toLowerCase().includes('pdf') || a.filename.toLowerCase().endsWith('.pdf'),
    'debit-note.pdf', 'dn')
}

// Fetch the GRN Excel attachment of an inbound email as base64 (one client sends xlsx GRNs; prefers
// a "grn"-named sheet, else the first one). The zip they also attach is ignored — the xlsx is a
// separate top-level attachment. Detection is content-type (spreadsheet MIME) first, `.xlsx`/`.xls`
// filename as a fallback.
export function fetchInboundXlsxBase64(
  emailId: string, apiKey: string,
): Promise<{ filename: string; base64: string } | null> {
  return fetchInboundAttachmentBase64(emailId, apiKey, a => {
    const ct = a.contentType.toLowerCase(), fn = a.filename.toLowerCase()
    return ct.includes('spreadsheetml') || ct.includes('ms-excel') || fn.endsWith('.xlsx') || fn.endsWith('.xls')
  }, 'grn.xlsx')
}

// The file NAMES inside an inbound email's zip attachment (Hyperpure/Blinkit send "GRN_POD_DN_PDFs.zip"); [] when the
// email has no zip. Names only — see podInvoices.ts.
export async function fetchInboundZipNames(emailId: string, apiKey: string): Promise<string[]> {
  const z = await fetchInboundAttachmentBase64(emailId, apiKey, a => {
    const ct = a.contentType.toLowerCase(), fn = a.filename.toLowerCase()
    return ct.includes('zip') || fn.endsWith('.zip')
  }, 'grn.zip', 'pod')
  return z ? zipEntryNames(Buffer.from(z.base64, 'base64')) : []
}

// Fetch a channel sell-through CSV attachment as UTF-8 text. Prefers a "report"-named file (the
// channel's export is "MILL STORY_MTD_Report.csv"), else the first CSV. Text rather than base64
// because the parser downstream is plain string code — no model, no binary decode.
export async function fetchInboundCsvText(
  emailId: string, apiKey: string,
): Promise<{ filename: string; text: string } | null> {
  const hit = await fetchInboundAttachmentBase64(emailId, apiKey, a => {
    const ct = a.contentType.toLowerCase(), fn = a.filename.toLowerCase()
    return ct.includes('csv') || fn.endsWith('.csv')
  }, 'sales.csv', 'report')
  if (!hit) return null
  return { filename: hit.filename, text: Buffer.from(hit.base64, 'base64').toString('utf8') }
}
