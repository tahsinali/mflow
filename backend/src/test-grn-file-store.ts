import { test, expect, vi, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import GrnParseCache from './models/GrnParseCache'
import { processInboundGrn } from './services/inboundGrn'
import { grnFileExpired, sweepOldGrnFiles } from './services/grnFileStore'
import * as emailModule from './services/email'
import type { ParsedGrn } from './services/grnParse'

const B64 = 'JVBERi0xLjQK-file-store'
const parsed: ParsedGrn = { poNumber: 'PO1', client: { name: 'Acme', gstin: '29AAPCM0407K1Z7' }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] }
const URL_A = 'https://firebasestorage.googleapis.com/v0/b/bkt/o/grn%2FA%2Finbound-email%2F1-g.pdf?alt=media&token=t1'
const URL_B = 'https://firebasestorage.googleapis.com/v0/b/bkt/o/grn%2FA%2Finbound-email%2F2-g.pdf?alt=media&token=t2'

beforeEach(() => { vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(undefined as any) })

async function seed() {
  await connectDB()
  await Promise.all([Organization.deleteMany({}), PoDraft.deleteMany({}), ProductionJob.deleteMany({}), Challan.deleteMany({}),
    GrnReceipt.deleteMany({}), GrnDocument.deleteMany({}), GrnParseCache.deleteMany({})])
  await Organization.create({ name: 'A', slug: 'A', settings: { inboundGrn: { enabled: true, address: 'grn@in.millstory.in', allowedSenders: ['@acme.com'] }, poNotifyEmails: [] } })
  await PoDraft.create({ orgId: 'A', poNumber: 'PO1', clientName: 'Acme', clientGstin: 'G1', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 20, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO1', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: 'G1', units: 20 }] })
  await Challan.create({ orgId: 'A', clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
}

test('an inbound-email GRN keeps its attachment: the saved URL lands on the GRN document and the PO receipt', async () => {
  await seed()
  const saveFile = vi.fn(async () => URL_A)
  const out = await processInboundGrn({ emailId: 'em_1', from: 'ap@acme.com', to: ['grn@in.millstory.in'], subject: 'GRN PO1' },
    { fetchPdf: async () => ({ filename: 'GRN-123', base64: B64 }), parsePdf: async () => parsed, fetchXlsx: async () => null, saveFile })
  expect(out).toMatchObject({ status: 'committed' })
  expect(saveFile).toHaveBeenCalledWith('A', { filename: 'GRN-123.pdf', base64: B64 })   // extension added when missing
  expect((await GrnDocument.findOne({ orgId: 'A' }).lean() as any).fileUrl).toBe(URL_A)
  expect((await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' }).lean() as any).grns[0].fileUrl).toBe(URL_A)
})

test('a failed save never sinks the GRN — it is filed without a file', async () => {
  await seed()
  const out = await processInboundGrn({ emailId: 'em_2', from: 'ap@acme.com', to: ['grn@in.millstory.in'], subject: 'GRN PO1' },
    { fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 }), parsePdf: async () => parsed, fetchXlsx: async () => null, saveFile: async () => null })
  expect(out).toMatchObject({ status: 'committed' })
  expect((await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' }).lean() as any).grns[0].fileUrl).toBeNull()
})

test('grnFileExpired: 30 days from the GRN receipt date when stamped, else from when the file was written', () => {
  const now = new Date('2026-10-21T12:00:00Z')
  expect(grnFileExpired({ timeCreated: '2026-09-20T11:00:00Z' }, now)).toBe(true)     // 31 days
  expect(grnFileExpired({ timeCreated: '2026-09-22T12:00:00Z' }, now)).toBe(false)    // 29 days
  // a backfilled file written today for a GRN received 31 days ago is already past its time
  expect(grnFileExpired({ timeCreated: '2026-10-21T10:00:00Z', metadata: { grnReceivedAt: '2026-09-20T11:00:00Z' } }, now)).toBe(true)
  expect(grnFileExpired({}, now)).toBe(false)                                         // no date → never deleted
})

test('the sweep deletes only expired files and clears every link to them, marking fileRemovedAt', async () => {
  await seed()
  await processInboundGrn({ emailId: 'em_3', from: 'ap@acme.com', to: ['grn@in.millstory.in'], subject: 'GRN PO1' },
    { fetchPdf: async () => ({ filename: 'g.pdf', base64: B64 }), parsePdf: async () => parsed, fetchXlsx: async () => null, saveFile: async () => URL_A })
  await GrnParseCache.create({ orgId: 'A', fileHash: 'h2', fileUrl: URL_B, parsedLines: [] })
  await GrnParseCache.create({ orgId: 'A', fileHash: 'h1', fileUrl: URL_A, parsedLines: [] })
  const now = new Date('2026-10-21T12:00:00Z')
  const del = { a: vi.fn(async () => {}), b: vi.fn(async () => {}) }
  const removed = await sweepOldGrnFiles(now, async () => [
    { name: 'grn/A/inbound-email/1-g.pdf', metadata: { timeCreated: '2026-09-01T00:00:00Z' }, delete: del.a },   // expired
    { name: 'grn/A/inbound-email/2-g.pdf', metadata: { timeCreated: '2026-10-20T00:00:00Z' }, delete: del.b },   // fresh
  ])
  expect(removed).toBe(1)
  expect(del.a).toHaveBeenCalled(); expect(del.b).not.toHaveBeenCalled()
  const doc = await GrnDocument.findOne({ orgId: 'A' }).lean() as any
  expect(doc.fileUrl).toBeNull(); expect(doc.fileRemovedAt).toEqual(now)
  const g = (await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' }).lean() as any).grns[0]
  expect(g.fileUrl).toBeNull(); expect(g.fileRemovedAt).toEqual(now)
  expect((await GrnParseCache.findOne({ fileHash: 'h1' }).lean() as any).fileUrl).toBeNull()
  expect((await GrnParseCache.findOne({ fileHash: 'h2' }).lean() as any).fileUrl).toBe(URL_B)
})
