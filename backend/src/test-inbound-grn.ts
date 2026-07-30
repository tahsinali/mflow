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
import { pdfHash } from './services/poDedup'
import { resolveInboundOrg, processInboundGrn } from './services/inboundGrn'
import type { ParsedGrn } from './services/grnParse'

const app = createApp()
const B64 = 'JVBERi0xLjQK-inbound-fake'
const parsed: ParsedGrn = { poNumber: 'PO1', client: { name: 'Acme', gstin: 'G1' }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }
const deps = { fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 }), parsePdf: async () => parsed }

// One inbound-enabled org (slug 'A') whose GRN mailbox is grn@in.millstory.in, trusting @acme.com.
async function seedOrgA() {
  await Organization.deleteMany({})
  await Organization.create({
    name: 'A', slug: 'A',
    settings: { inboundGrn: { enabled: true, address: 'grn@in.millstory.in', allowedSenders: ['@acme.com', 'jo@direct.com'] }, poNotifyEmails: [] },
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

test('processInboundGrn rejects an un-allowlisted sender WITHOUT fetching the attachment', async () => {
  await connectDB(); await seedOrgA(); await seedPoA()
  const fetchPdf = vi.fn(deps.fetchPdf)
  const out = await processInboundGrn({ emailId: 'em_2', from: 'evil@phish.com', to: ['grn@in.millstory.in'] }, { ...deps, fetchPdf })
  expect(out).toEqual({ status: 'rejected', reason: 'sender_not_allowed' })
  expect(fetchPdf).not.toHaveBeenCalled()
  expect(await GrnReceipt.findOne({ orgId: 'A' })).toBeNull()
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
