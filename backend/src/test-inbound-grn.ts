import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import crypto from 'crypto'
import request from 'supertest'
import { connectDB } from './db'
import { createApp } from './app'
import Organization from './models/Organization'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import { pdfHash } from './services/poDedup'
import { resolveInboundOrg, processInboundGrn } from './services/inboundGrn'
import * as emailModule from './services/email'
import type { ParsedGrn } from './services/grnParse'

const app = createApp()
const B64 = 'JVBERi0xLjQK-inbound-fake'
const parsed: ParsedGrn = { poNumber: 'PO1', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }
const deps = { fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 }), parsePdf: async () => parsed, fetchXlsx: async () => null }

// One inbound-enabled org (slug 'A') whose GRN mailbox is grn@in.millstory.in, trusting @acme.com.
// @retailer.com is also allowlisted AND flagged as an xlsx sender (that client emails Excel GRNs).
async function seedOrgA() {
  await Organization.deleteMany({})
  await Organization.create({
    name: 'A', slug: 'A',
    settings: { inboundGrn: { enabled: true, address: 'grn@in.millstory.in', allowedSenders: ['@acme.com', 'jo@direct.com', '@retailer.com'], xlsxSenders: ['@retailer.com'] }, poNotifyEmails: [] },
  })
}

// A dispatched PO1 for org A so resolveGrnToPo can match it (mirrors the manual-GRN contract seed).
async function seedPoA() {
  await Promise.all([PoDraft.deleteMany({ orgId: 'A' }), ProductionJob.deleteMany({ orgId: 'A' }), Challan.deleteMany({ orgId: 'A' }), GrnReceipt.deleteMany({ orgId: 'A' })])
  await PoDraft.create({ orgId: 'A', poNumber: 'PO1', clientName: 'Acme', clientGstin: 'G1', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 20, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO1', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: 'G1', units: 20 }] })
  await Challan.create({ orgId: 'A', clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
}

// ---- org resolution --------------------------------------------------------------------------

test('resolveInboundOrg maps the receiving address (with plus-tag) to the org; disabled/unknown → null', async () => {
  await connectDB(); await seedOrgA()
  expect((await resolveInboundOrg(['grn@in.millstory.in']))?.orgId).toBe('A')
  expect((await resolveInboundOrg(['GRN+vendor42@in.millstory.in']))?.orgId).toBe('A')   // plus-addressing + case
  expect(await resolveInboundOrg(['someoneelse@in.millstory.in'])).toBeNull()
  await Organization.updateOne({ slug: 'A' }, { $set: { 'settings.inboundGrn.enabled': false } })
  expect(await resolveInboundOrg(['grn@in.millstory.in'])).toBeNull()                     // disabled → off
})

// ---- orchestrator ----------------------------------------------------------------------------

test('processInboundGrn auto-files a clean, matched GRN with inbound-email provenance', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const out = await processInboundGrn({ emailId: 'em_1', from: 'Acme AP <ap@acme.com>', to: ['grn@in.millstory.in'], subject: 'GRN PO1' }, deps)
  expect(out).toMatchObject({ status: 'committed', poNumber: 'PO1' })
  const gr = await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1' }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(gr.grns[0]).toMatchObject({ source: 'inbound_email', sourceEmailFrom: 'ap@acme.com', sourceEmailId: 'em_1', fileHash: pdfHash(B64) })
})

test('processInboundGrn auto-files an xlsx GRN from the xlsx sender (no client fields) via the xlsx path', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  // xlsx feed carries no client name/gstin — must still auto-commit on an exact PO match.
  const xlsxParsed: ParsedGrn = { poNumber: 'PO1', client: { name: null, gstin: null }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }
  const fetchPdf = vi.fn(deps.fetchPdf)
  const fetchXlsx = vi.fn(async () => ({ filename: 'grn.xlsx', base64: 'UEsDBBQ-fake-xlsx' }))
  const parseXlsx = vi.fn(async () => xlsxParsed)
  const out = await processInboundGrn({ emailId: 'em_x1', from: 'GRN Bot <bot@retailer.com>', to: ['grn@in.millstory.in'], subject: 'GRN' }, { ...deps, fetchPdf, fetchXlsx, parseXlsx })
  expect(out).toMatchObject({ status: 'committed', poNumber: 'PO1' })
  expect(fetchXlsx).toHaveBeenCalledOnce()
  expect(parseXlsx).toHaveBeenCalledOnce()
  expect(fetchPdf).not.toHaveBeenCalled()   // xlsx sender never touches the PDF/Claude path
  const gr = await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' }).lean() as any
  expect(gr.grns[0].fileHash).toBe(pdfHash('UEsDBBQ-fake-xlsx'))   // dedup hashes the xlsx bytes
})

test('processInboundGrn falls back to the PDF path when an xlsx sender attaches no xlsx', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const fetchXlsx = vi.fn(async () => null)                  // no xlsx on this email
  const fetchPdf = vi.fn(deps.fetchPdf)                      // a PDF is present
  const out = await processInboundGrn({ emailId: 'em_x2', from: 'bot@retailer.com', to: ['grn@in.millstory.in'] }, { ...deps, fetchXlsx, fetchPdf })
  expect(out).toMatchObject({ status: 'committed', poNumber: 'PO1' })
  expect(fetchXlsx).toHaveBeenCalledOnce()
  expect(fetchPdf).toHaveBeenCalledOnce()
})

test('processInboundGrn routes by ATTACHMENT type, not sender — an xlsx is parsed as xlsx even from a non-xlsx-listed sender', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  // Forward-friendly: client GRNs arrive via auto-forward, so evt.from is our own address, never the
  // originator. An attached spreadsheet must take the xlsx path regardless of who forwarded it.
  const xlsxParsed: ParsedGrn = { poNumber: 'PO1', client: { name: null, gstin: null }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }
  const fetchXlsx = vi.fn(async () => ({ filename: 'grn.xlsx', base64: 'UEsDBB-fwd-xlsx' }))
  const parseXlsx = vi.fn(async () => xlsxParsed)
  const fetchPdf = vi.fn(deps.fetchPdf)
  const out = await processInboundGrn({ emailId: 'em_x3', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, { ...deps, fetchXlsx, parseXlsx, fetchPdf })
  expect(out).toMatchObject({ status: 'committed', poNumber: 'PO1' })
  expect(fetchXlsx).toHaveBeenCalledOnce()   // attachment type drives routing now
  expect(parseXlsx).toHaveBeenCalledOnce()
  expect(fetchPdf).not.toHaveBeenCalled()    // xlsx present → PDF path skipped
})

test('processInboundGrn rejects an un-allowlisted sender WITHOUT fetching the attachment', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const fetchPdf = vi.fn(deps.fetchPdf)
  const out = await processInboundGrn({ emailId: 'em_2', from: 'evil@phish.com', to: ['grn@in.millstory.in'] }, { ...deps, fetchPdf })
  expect(out).toEqual({ status: 'rejected', reason: 'sender_not_allowed' })
  expect(fetchPdf).not.toHaveBeenCalled()
  expect(await GrnReceipt.findOne({ orgId: 'A' })).toBeNull()
})

test('processInboundGrn recovers OUR PO from the email body when the PDF cites the client’s own PO number', async () => {
  await connectDB(); await seedOrgA()
  // Our PO is stored wrapped (PO-<n>-<warehouse>); the GRN PDF parses the CLIENT's own PO number (141088),
  // which is NOT in our system. Our PO number (139015) is only named in the covering email body.
  await Promise.all([PoDraft.deleteMany({ orgId: 'A' }), ProductionJob.deleteMany({ orgId: 'A' }), Challan.deleteMany({ orgId: 'A' }), GrnReceipt.deleteMany({ orgId: 'A' })])
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 10, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO-139015-FRHBLRKKH01', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-139015-FRHBLRKKH01', clientGstin: 'G1', units: 10 }] })
  await PoDraft.create({ orgId: 'A', poNumber: 'PO-139015-FRHBLRKKH01', clientName: 'Acme', clientGstin: 'G1', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'), sourcePos: [{ poNumber: 'PO-139015-FRHBLRKKH01', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
  await Challan.create({ orgId: 'A', clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-139015-FRHBLRKKH01'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })

  const clientPoParsed: ParsedGrn = { poNumber: '141088', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 10, damagedQty: null, rejectedQty: null }] }
  const fetchBody = vi.fn(async () => 'PO Number: 141088\nPO Name: Mill Story Revised Po(139015)-07.08.2026\nInvoice Number: MS0716\nGRN ID: GRN-126088')
  const out = await processInboundGrn(
    { emailId: 'em_fc', from: 'ap@acme.com', to: ['grn@in.millstory.in'], subject: 'GRN Completed — PO: 141088 | INV: MS0716' },
    { ...deps, parsePdf: async () => clientPoParsed, fetchBody })
  expect(out).toMatchObject({ status: 'committed', poNumber: 'PO-139015-FRHBLRKKH01' })
  expect(fetchBody).toHaveBeenCalled()
})

test('processInboundGrn sends an unmatched PO to review (no commit)', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const noMatch: ParsedGrn = { poNumber: 'PO-DOES-NOT-EXIST', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'S1', receivedQty: 5 }] }
  const out = await processInboundGrn({ emailId: 'em_3', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, { ...deps, parsePdf: async () => noMatch })
  expect(out).toEqual({ status: 'review', reason: 'no_po' })
  expect(await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO-DOES-NOT-EXIST' })).toBeNull()
})

test('processInboundGrn skips a duplicate document (already filed)', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  // Pre-file the same file hash against the PO so the org-wide dedup fires.
  await GrnReceipt.create({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'x', fileHash: pdfHash(B64), parsedLines: [] }] })
  const out = await processInboundGrn({ emailId: 'em_4', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, deps)
  expect(out).toEqual({ status: 'skipped', reason: 'duplicate' })
})

test('processInboundGrn reports no_pdf when the email has no PDF attachment', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const out = await processInboundGrn({ emailId: 'em_5', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, { ...deps, fetchPdf: async () => null })
  expect(out).toEqual({ status: 'error', reason: 'no_pdf' })
})

test('processInboundGrn emails ops and returns error (not a silent throw) when parsing blows up', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  await Organization.updateOne({ slug: 'A' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const boom = { ...deps, parsePdf: async () => { throw new Error('corrupt attachment') } }
  const out = await processInboundGrn({ emailId: 'em_boom', from: 'ap@acme.com', to: ['grn@in.millstory.in'], subject: 'GRN PO1' }, boom)
  // Caught, not propagated: graceful error outcome so the webhook acks 200 (no Resend retry-storm).
  expect(out).toEqual({ status: 'error', reason: 'exception' })
  // And a human is told, so the GRN is not silently dropped.
  expect(spy).toHaveBeenCalledTimes(1)
  const [to, subject] = spy.mock.calls[0]
  expect(to).toContain('ops@millstory.in')
  expect(subject).toMatch(/could not be processed/i)
  expect(await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' })).toBeNull()
  spy.mockRestore()
})

test('processInboundGrn ignores mail to an address no org claims', async () => {
  await connectDB(); await seedOrgA()
  const out = await processInboundGrn({ emailId: 'em_6', from: 'ap@acme.com', to: ['nobody@nowhere.com'] }, deps)
  expect(out).toEqual({ status: 'ignored', reason: 'no_matching_org' })
})

// ---- webhook route contract ------------------------------------------------------------------

const SECRET = `whsec_${Buffer.from('route-signing-secret').toString('base64')}`
function sign(id: string, ts: number, body: string): string {
  const key = Buffer.from(SECRET.replace(/^whsec_/, ''), 'base64')
  return `v1,${crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')}`
}
function postSigned(body: string, id = 'm1', ts = Math.floor(Date.now() / 1000), signature?: string) {
  return request(app).post('/api/webhooks/resend-inbound')
    .set('Content-Type', 'application/json')
    .set('svix-id', id).set('svix-timestamp', String(ts)).set('svix-signature', signature ?? sign(id, ts, body))
    .send(body)
}

let prevSecret: string | undefined
beforeEach(() => { prevSecret = process.env.RESEND_INBOUND_SECRET; process.env.RESEND_INBOUND_SECRET = SECRET })
afterEach(() => { if (prevSecret === undefined) delete process.env.RESEND_INBOUND_SECRET; else process.env.RESEND_INBOUND_SECRET = prevSecret })

test('webhook returns 503 when inbound is not configured', async () => {
  delete process.env.RESEND_INBOUND_SECRET
  const res = await postSigned('{}')
  expect(res.status).toBe(503)
})

test('webhook rejects a bad signature with 401 (no processing)', async () => {
  const body = JSON.stringify({ type: 'email.received', data: {} })
  const res = await postSigned(body, 'm1', Math.floor(Date.now() / 1000), 'v1,deadbeef')
  expect(res.status).toBe(401)
})

test('webhook acks and ignores a non-email.received event', async () => {
  const body = JSON.stringify({ type: 'email.delivered', data: {} })
  const res = await postSigned(body)
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ ok: true, ignored: true })
})

test('webhook verifies signature then dispatches to the pipeline (unknown recipient → ignored)', async () => {
  await connectDB(); await seedOrgA()
  const body = JSON.stringify({ type: 'email.received', data: { email_id: 'em_x', from: 'ap@acme.com', to: ['nobody@nowhere.com'], subject: 'x' } })
  const res = await postSigned(body)
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ ok: true, status: 'ignored', reason: 'no_matching_org' })
})

test('processInboundGrn guards a matched PO whose dispatched SKUs do NOT overlap the GRN → review, not auto-filed', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  // Parse resolves to PO1 (which shipped only S1) but carries a SKU that PO never dispatched — the
  // Firstclub-134688 shape. The guard must route to human review, not auto-file a phantom discrepancy.
  const mismatch: ParsedGrn = { poNumber: 'PO1', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'WRONG9', batchCode: null, receivedQty: 5, damagedQty: null, rejectedQty: null }] }
  const out = await processInboundGrn(
    { emailId: 'em_skuguard', from: 'Acme AP <ap@acme.com>', to: ['grn@in.millstory.in'], subject: 'GRN PO1' },
    { ...deps, parsePdf: async () => mismatch },
  )
  expect(out.status).toBe('review')
  expect(out.reason).toBe('sku_mismatch')
  expect(await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' })).toBeNull()   // nothing filed
})

// ---- Gmail forwarding confirmation -----------------------------------------------------------------

test('forwardingRequester reads the mailbox off both Gmail and Workspace-branded subjects', async () => {
  const { forwardingRequester } = await import('./services/resendInbound')
  expect(forwardingRequester('(#123456789) Gmail Forwarding Confirmation - Receive Mail from Jo@Acme.com')).toBe('jo@acme.com')
  expect(forwardingRequester('(The Millery Forwarding confirmation – Receive mail from shobhit@millstory.in')).toBe('shobhit@millstory.in')
  expect(forwardingRequester('GRN PO1')).toBeNull()
})

test('a Gmail forwarding confirmation is relayed to the allowlisted mailbox that asked, never filed', async () => {
  await connectDB(); await seedOrgA()
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const fetchPdf = vi.fn()
  const out = await processInboundGrn(
    { emailId: 'em_fwd', from: 'Gmail Team <forwarding-noreply@google.com>', to: ['grn@in.millstory.in'], subject: '(#998877) Gmail Forwarding Confirmation - Receive Mail from jo@direct.com' },
    { ...deps, fetchPdf, fetchBody: async () => 'Confirmation code: 998877\nhttps://mail-settings.google.com/mail/vf-xyz' },
  )
  expect(out).toEqual({ status: 'skipped', reason: 'forwarding_confirmation_relayed' })
  expect(fetchPdf).not.toHaveBeenCalled()
  expect(spy).toHaveBeenCalledOnce()
  expect(spy.mock.calls[0][0]).toEqual(['jo@direct.com'])
  expect(spy.mock.calls[0][3]).toContain('998877')
  spy.mockRestore()
})

test('a forwarding confirmation for a mailbox NOT on the allowlist is not relayed; ops are told instead', async () => {
  await connectDB(); await seedOrgA()
  await Organization.updateOne({ slug: 'A' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundGrn(
    { emailId: 'em_fwd2', from: 'forwarding-noreply@google.com', to: ['grn@in.millstory.in'], subject: '(#1) Gmail Forwarding Confirmation - Receive Mail from stranger@evil.com' },
    { ...deps, fetchBody: async () => 'Confirmation code: 1' },
  )
  expect(out).toEqual({ status: 'rejected', reason: 'forwarding_confirmation_not_allowlisted' })
  expect(spy).toHaveBeenCalledOnce()
  expect(spy.mock.calls[0][0]).toEqual(['ops@millstory.in'])
  expect(spy.mock.calls[0][3]).not.toContain('Confirmation code: 1')   // the code itself never goes out
  spy.mockRestore()
})

// ---- B2B Billing: every readable GRN is filed to GrnDocument (spec 2026-10-08) ----------------------

const GSTIN = '29AAPCM0407K1Z7'
const priced = (po: string | null, sku = 'S1'): ParsedGrn => ({
  poNumber: po, client: { name: 'Acme', gstin: GSTIN }, grnNumber: 'GRN-9', grnDate: '2026-09-04',
  lines: [{ clientSku: sku, receivedQty: 4, invoiceNo: 'MS/1', invoiceDate: '2026-09-03', unitRate: 100, gstRate: 5 }],
})

test('a GRN whose PO is not in MFlow is counted on billing with NO email, and no GrnReceipt', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  await Organization.updateOne({ slug: 'A' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const out = await processInboundGrn({ emailId: 'em_b1', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, { ...deps, parsePdf: async () => priced('PO-MISSED') })
  expect(out).toEqual({ status: 'billed', reason: 'no_po' })
  expect(spy).not.toHaveBeenCalled()
  expect(await GrnReceipt.countDocuments({ orgId: 'A' })).toBe(0)
  const d = await GrnDocument.findOne({ orgId: 'A' }).lean() as any
  expect(d).toMatchObject({ clientGstin: GSTIN, poNumber: null, parsedPoNumber: 'PO-MISSED', grnNumber: 'GRN-9', grnDate: '2026-09-04', source: 'inbound_email', sourceEmailId: 'em_b1' })
  expect(d.lines[0]).toMatchObject({ invoiceNo: 'MS/1', invoiceKey: 'MS1', invoiceDate: '2026-09-03', qty: 4, value: 420, priceSource: 'grn' })
  // A re-forward (new bytes, same printed GRN number) is not double-counted.
  const again = await processInboundGrn({ emailId: 'em_b2', from: 'ap@acme.com', to: ['grn@in.millstory.in'] },
    { ...deps, fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 + 'x' }), parsePdf: async () => priced('PO-MISSED') })
  expect(again.status).toBe('billed')
  expect(await GrnDocument.countDocuments({ orgId: 'A' })).toBe(1)
  spy.mockRestore()
})

test('a matched GRN is filed to both GrnReceipt and GrnDocument; a SKU-guarded one still emails but is billed', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  await Organization.updateOne({ slug: 'A' }, { $set: { 'settings.poNotifyEmails': ['ops@millstory.in'] } })
  const spy = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  const ok = await processInboundGrn({ emailId: 'em_b3', from: 'ap@acme.com', to: ['grn@in.millstory.in'] }, { ...deps, parsePdf: async () => priced('PO1') })
  expect(ok.status).toBe('committed')
  expect(await GrnDocument.findOne({ orgId: 'A', poNumber: 'PO1' })).not.toBeNull()

  spy.mockClear()
  const guarded = await processInboundGrn({ emailId: 'em_b4', from: 'ap@acme.com', to: ['grn@in.millstory.in'] },
    { ...deps, fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 + 'y' }), parsePdf: async () => ({ ...priced('PO1', 'WRONG9'), grnNumber: 'GRN-10' }) })
  expect(guarded).toMatchObject({ status: 'review', reason: 'sku_mismatch' })
  expect(spy).toHaveBeenCalledOnce()
  expect(spy.mock.calls[0][3]).toContain('already counted on B2B Billing')
  expect(await GrnDocument.countDocuments({ orgId: 'A' })).toBe(2)
  spy.mockRestore()
})

test('a GRN with no readable GSTIN and no matched PO still goes to a human (not silently dropped)', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const out = await processInboundGrn({ emailId: 'em_b5', from: 'ap@acme.com', to: ['grn@in.millstory.in'] },
    { ...deps, parsePdf: async () => ({ ...priced('PO-MISSED'), client: { name: 'Acme', gstin: null } }) })
  expect(out).toEqual({ status: 'review', reason: 'no_po' })
  expect(await GrnDocument.countDocuments({ orgId: 'A' })).toBe(0)
})
