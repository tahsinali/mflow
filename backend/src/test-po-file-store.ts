import { test, expect, vi, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import PoDraft from './models/PoDraft'
import { processInboundPo } from './services/inboundPo'
import { sweepOldGrnFiles } from './services/grnFileStore'
import { productName } from './services/productName'
import * as emailModule from './services/email'
import type { ParsedPo } from './services/poParse'

// Client PO PDFs are kept (30 days, like GRNs) so Sales Orders / Dispatcher can open them (Tahsin 2026-10-21).
const B64 = 'JVBERi0xLjQK-po-file'
const NOW = new Date('2026-08-10T06:00:00.000Z')
const URL_1 = 'https://firebasestorage.googleapis.com/v0/b/bkt/o/po%2FP%2F1-po.pdf?alt=media&token=t1'
const URL_2 = 'https://firebasestorage.googleapis.com/v0/b/bkt/o/po%2FP%2F2-po.pdf?alt=media&token=t2'
const po = (o: Partial<ParsedPo> = {}): ParsedPo => ({
  poNumber: 'MOKSH-1', clientName: 'Moksh', clientGstin: 'GMOK', dispatchDate: '2026-08-12', expiryDate: null,
  lines: [{ clientSku: 'ATTA-1KG', description: 'Sharbati Atta 1kg', qty: 10, hsn: null, unitPrice: 50, gstRate: 5 }], ...o,
})
const deps = (parsed: ParsedPo, url: string) => ({ fetchPdf: async () => ({ filename: 'po.pdf', base64: B64 }), parsePdf: async () => parsed,
  fetchText: async () => 'Revised PO attached', saveFile: vi.fn(async () => url) })
const from = 'Ops <ops@moksh.com>', to = ['po@in.millstory.in']

beforeEach(async () => {
  vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(undefined as any)
  await connectDB()
  await Organization.deleteMany({}); await PoDraft.deleteMany({ orgId: 'P' })
  await Organization.create({ name: 'P', slug: 'P', settings: { inboundPo: { enabled: true, address: 'po@in.millstory.in', allowedSenders: ['@moksh.com'], bufferMinutes: 60 }, poNotifyEmails: [] } })
})

test('an emailed PO keeps its PDF on its member; a second PO is its own Sales Order with its own', async () => {
  const a = await processInboundPo({ emailId: 'e1', from, to, subject: 'PO' }, deps(po(), URL_1), NOW)
  const b = await processInboundPo({ emailId: 'e2', from, to, subject: 'PO' }, deps(po({ poNumber: 'MOKSH-2' }), URL_2), NOW)
  expect(b.draftId).not.toBe(a.draftId)
  expect((await PoDraft.findById(a.draftId).lean() as any).sourcePos.map((s: any) => [s.poNumber, s.fileUrl])).toEqual([['MOKSH-1', URL_1]])
  expect((await PoDraft.findById(b.draftId).lean() as any).sourcePos.map((s: any) => [s.poNumber, s.fileUrl])).toEqual([['MOKSH-2', URL_2]])
})

test('a pointless re-forward stores no file; an applied revision replaces the member\'s file', async () => {
  const a = await processInboundPo({ emailId: 'e1', from, to, subject: 'PO' }, deps(po(), URL_1), NOW)
  const again = deps(po(), URL_2)
  await processInboundPo({ emailId: 'e2', from, to, subject: 'PO' }, again, NOW)
  expect(again.saveFile).not.toHaveBeenCalled()
  const rev = deps(po({ lines: [{ clientSku: 'ATTA-1KG', description: 'Sharbati Atta 1kg', qty: 25, hsn: null, unitPrice: 50, gstRate: 5 }] }), URL_2)
  const out = await processInboundPo({ emailId: 'e3', from, to, subject: 'Revised PO MOKSH-1' }, rev, NOW)
  expect(out.status).toBe('revised')
  const d = await PoDraft.findById(a.draftId).lean() as any
  expect(d.sourcePos[0]).toMatchObject({ poNumber: 'MOKSH-1', fileUrl: URL_2 })
})

test('the 30-day sweep removes old PO files too and marks the member', async () => {
  const a = await processInboundPo({ emailId: 'e1', from, to, subject: 'PO' }, deps(po(), URL_1), NOW)
  const now = new Date('2026-10-21T12:00:00Z'), del = vi.fn(async () => {})
  expect(await sweepOldGrnFiles(now, async () => [{ name: 'po/P/1-po.pdf', metadata: { timeCreated: '2026-09-01T00:00:00Z' }, delete: del }])).toBe(1)
  expect(del).toHaveBeenCalled()
  const s = (await PoDraft.findById(a.draftId).lean() as any).sourcePos[0]
  expect(s.fileUrl).toBeNull(); expect(s.fileRemovedAt).toEqual(now)
})

test('productName: the label with its pack size, unless the label already says it', () => {
  expect(productName('Sharbati Atta', 1000)).toBe('Sharbati Atta 1 kg')
  expect(productName('Masala Sattu Premix', 200)).toBe('Masala Sattu Premix 200 g')
  expect(productName('Sharbati Atta 1Kg', 1000)).toBe('Sharbati Atta 1Kg')
  expect(productName('Khapli Wheat Atta', 2500)).toBe('Khapli Wheat Atta 2.5 kg')
  expect(productName('', 1000)).toBeNull()
})
