import crypto from 'crypto'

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

// Fetch the FIRST PDF attachment of an inbound email as base64. Returns null when there's no PDF
// (nothing to auto-file). Detection is content-type first, `.pdf` filename as a fallback.
export async function fetchInboundPdfBase64(
  emailId: string, apiKey: string,
): Promise<{ filename: string; base64: string } | null> {
  const atts = await listInboundAttachments(emailId, apiKey)
  const pdf = atts.find(a =>
    a.downloadUrl && (a.contentType.toLowerCase().includes('pdf') || a.filename.toLowerCase().endsWith('.pdf')))
  if (!pdf) return null
  const resp = await fetch(pdf.downloadUrl)
  if (!resp.ok) throw new Error(`resend attachment download ${resp.status}`)
  const buf = Buffer.from(await resp.arrayBuffer())
  return { filename: pdf.filename || 'grn.pdf', base64: buf.toString('base64') }
}
