import { test, expect } from 'vitest'
import crypto from 'crypto'
import { verifyResendSignature, senderAllowed, extractEmail, pickGrnAttachment, type InboundAttachment } from './services/resendInbound'
import { decideInboundGrn, parseConfident } from './services/inboundGrn'
import type { GrnResolution } from './services/grnMatch'
import type { ParsedGrn } from './services/grnParse'

const SECRET = `whsec_${Buffer.from('a-test-signing-secret-value').toString('base64')}`

function sign(secret: string, id: string, ts: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')
  return `v1,${sig}`
}

// ---- Svix signature verification -------------------------------------------------------------

test('verifyResendSignature accepts a correctly signed payload', () => {
  const now = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(now.getTime() / 1000)
  const body = JSON.stringify({ type: 'email.received', data: { email_id: 'em_1' } })
  const headers = { id: 'msg_1', timestamp: String(ts), signature: sign(SECRET, 'msg_1', ts, body) }
  expect(verifyResendSignature(SECRET, headers, body, now)).toBe(true)
})

test('verifyResendSignature rejects a tampered body', () => {
  const now = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(now.getTime() / 1000)
  const body = JSON.stringify({ type: 'email.received', data: { email_id: 'em_1' } })
  const headers = { id: 'msg_1', timestamp: String(ts), signature: sign(SECRET, 'msg_1', ts, body) }
  expect(verifyResendSignature(SECRET, headers, body + 'x', now)).toBe(false)
})

test('verifyResendSignature rejects a wrong secret', () => {
  const now = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(now.getTime() / 1000)
  const body = 'hello'
  const headers = { id: 'msg_1', timestamp: String(ts), signature: sign(SECRET, 'msg_1', ts, body) }
  const other = `whsec_${Buffer.from('a-different-secret').toString('base64')}`
  expect(verifyResendSignature(other, headers, body, now)).toBe(false)
})

test('verifyResendSignature rejects a stale timestamp (replay window)', () => {
  const signedAt = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(signedAt.getTime() / 1000)
  const body = 'hello'
  const headers = { id: 'msg_1', timestamp: String(ts), signature: sign(SECRET, 'msg_1', ts, body) }
  const tenMinLater = new Date('2026-07-30T12:10:00Z')   // > 5 min tolerance
  expect(verifyResendSignature(SECRET, headers, body, tenMinLater)).toBe(false)
})

test('verifyResendSignature rejects missing headers / secret', () => {
  const now = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(now.getTime() / 1000)
  expect(verifyResendSignature(SECRET, { id: null, timestamp: String(ts), signature: 'v1,x' }, 'b', now)).toBe(false)
  expect(verifyResendSignature('', { id: 'm', timestamp: String(ts), signature: 'v1,x' }, 'b', now)).toBe(false)
})

test('verifyResendSignature matches any of several space-delimited signatures (rotation)', () => {
  const now = new Date('2026-07-30T12:00:00Z')
  const ts = Math.floor(now.getTime() / 1000)
  const body = 'payload'
  const good = sign(SECRET, 'm', ts, body).split(',')[1]
  const headers = { id: 'm', timestamp: String(ts), signature: `v1,not-it v1,${good}` }
  expect(verifyResendSignature(SECRET, headers, body, now)).toBe(true)
})

// ---- sender allowlist ------------------------------------------------------------------------

test('extractEmail pulls the address out of a display-name form', () => {
  expect(extractEmail('Acme Foods <AP@Acme.com>')).toBe('ap@acme.com')
  expect(extractEmail('plain@x.com')).toBe('plain@x.com')
})

test('senderAllowed matches full address and whole domain, case-insensitively', () => {
  expect(senderAllowed('AP@acme.com', ['ap@acme.com'])).toBe(true)
  expect(senderAllowed('anyone@acme.com', ['@acme.com'])).toBe(true)
  expect(senderAllowed('Jo <jo@acme.com>', ['@ACME.COM'])).toBe(true)
})

test('senderAllowed denies by default (empty list) and rejects non-matches', () => {
  expect(senderAllowed('ap@acme.com', [])).toBe(false)
  expect(senderAllowed('ap@acme.com', undefined)).toBe(false)
  expect(senderAllowed('evil@phish.com', ['@acme.com', 'jo@other.com'])).toBe(false)
  // A domain allowlist must NOT match a look-alike subdomain string.
  expect(senderAllowed('ap@acme.com.evil.com', ['@acme.com'])).toBe(false)
})

// ---- attachment selection --------------------------------------------------------------------

const att = (filename: string, contentType = '', downloadUrl = 'https://dl/x'): InboundAttachment =>
  ({ id: filename, filename, contentType, downloadUrl })
const isPdf = (a: InboundAttachment) =>
  a.contentType.toLowerCase().includes('pdf') || a.filename.toLowerCase().endsWith('.pdf')
const isXlsx = (a: InboundAttachment) => {
  const ct = a.contentType.toLowerCase(), fn = a.filename.toLowerCase()
  return ct.includes('spreadsheetml') || ct.includes('ms-excel') || fn.endsWith('.xlsx') || fn.endsWith('.xls')
}

test('pickGrnAttachment prefers the "grn"-named file among several PDFs', () => {
  const atts = [att('tax-invoice.pdf'), att('GRN-Report.pdf'), att('cover-note.pdf')]
  expect(pickGrnAttachment(atts, isPdf)?.filename).toBe('GRN-Report.pdf')
})

test('pickGrnAttachment "grn" match is case-insensitive and substring', () => {
  expect(pickGrnAttachment([att('invoice.pdf'), att('Consolidated_grn_2026.pdf')], isPdf)?.filename)
    .toBe('Consolidated_grn_2026.pdf')
})

test('pickGrnAttachment applies the same rule to the xlsx path', () => {
  const atts = [att('summary.xlsx'), att('Consolidated-GRN-Report.xlsx')]
  expect(pickGrnAttachment(atts, isXlsx)?.filename).toBe('Consolidated-GRN-Report.xlsx')
})

test('pickGrnAttachment falls back to the first type match when none is "grn"-named', () => {
  // Preserves the prior behaviour for existing senders whose GRN PDF is not named "grn".
  const atts = [att('logo.png', 'image/png'), att('delivery-note.pdf'), att('second.pdf')]
  expect(pickGrnAttachment(atts, isPdf)?.filename).toBe('delivery-note.pdf')
})

test('pickGrnAttachment ignores non-matching types and rows without a download url', () => {
  const atts = [att('grn.zip', 'application/zip'), att('grn-real.pdf', '', '')]
  // The zip is the wrong type; the PDF that has "grn" but no downloadUrl is unusable → null.
  expect(pickGrnAttachment(atts, isPdf)).toBeNull()
})

test('pickGrnAttachment returns null when nothing matches the type', () => {
  expect(pickGrnAttachment([att('grn.zip', 'application/zip')], isPdf)).toBeNull()
})

// ---- decision logic --------------------------------------------------------------------------

const goodParse: ParsedGrn = { poNumber: 'PO1', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'S1', receivedQty: 20 }] }
const res = (r: GrnResolution['resolution'], extra: Partial<GrnResolution> = {}): GrnResolution => ({
  fileHash: 'h', parsedPoNumber: 'PO1', parsedClient: { name: 'Acme', gstin: 'G1' }, resolution: r, ...extra,
})

test('parseConfident requires PO, a client id, lines, and positive quantities', () => {
  expect(parseConfident(goodParse)).toBe(true)
  expect(parseConfident({ ...goodParse, poNumber: null })).toBe(false)
  expect(parseConfident({ ...goodParse, client: { name: null, gstin: null } })).toBe(false)
  expect(parseConfident({ ...goodParse, lines: [] })).toBe(false)
  expect(parseConfident({ ...goodParse, lines: [{ clientSku: 'S1', receivedQty: 0 }] })).toBe(false)
})

test('decideInboundGrn: matched + confident → commit', () => {
  expect(decideInboundGrn(res('matched', { matchedPo: { poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme' } }), goodParse))
    .toEqual({ action: 'commit', reason: 'matched' })
})

test('decideInboundGrn: duplicate → skip (even if otherwise clean)', () => {
  expect(decideInboundGrn(res('duplicate'), goodParse)).toEqual({ action: 'skip', reason: 'duplicate' })
})

test('decideInboundGrn: no_po / ambiguous → review', () => {
  expect(decideInboundGrn(res('no_po'), goodParse)).toEqual({ action: 'review', reason: 'no_po' })
  expect(decideInboundGrn(res('ambiguous', { candidatePos: [] }), goodParse)).toEqual({ action: 'review', reason: 'ambiguous' })
})

test('decideInboundGrn: matched but low-confidence parse → review, not auto-commit', () => {
  const shaky: ParsedGrn = { ...goodParse, lines: [{ clientSku: 'S1', receivedQty: 0 }] }
  expect(decideInboundGrn(res('matched'), shaky)).toEqual({ action: 'review', reason: 'low_confidence' })
})
