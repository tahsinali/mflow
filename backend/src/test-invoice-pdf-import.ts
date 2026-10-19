import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import ExcelJS from 'exceljs'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import ImportedInvoice from './models/ImportedInvoice'
import AccountEntry from './models/AccountEntry'
import { normalizeOurInvoice, pdfIssue, type ParsedOurInvoice } from './services/invoicePdfImport'

// One of our invoices raised outside MFlow, uploaded as its PDF on B2B Billing. Claude's read is mocked: the test
// "PDF" is a JSON string of what Claude would return for it.
vi.mock('./services/invoicePdfImport', async importOriginal => {
  const real = await importOriginal<typeof import('./services/invoicePdfImport')>()
  return { ...real, parseOurInvoicePdf: vi.fn(async (b64: string) => real.normalizeOurInvoice(JSON.parse(Buffer.from(b64, 'base64').toString()))) }
})

const US = '29AAKCR1234M1Z5', FC = '29AAGCF0834Q1Z4', HP = '36AADCZ1234H1Z9'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`
const pdf = (o: Record<string, unknown>) => Buffer.from(JSON.stringify({
  documentKind: 'tax_invoice', seller: { name: 'Rainier Foods', gstin: US }, buyer: { name: 'Hyperpure', gstin: HP }, ...o,
})).toString('base64')
const url = (o: string, n: string) => `https://firebasestorage.googleapis.com/v0/b/x/o/invoices%2F${o}%2Fu%2F${n}.pdf?alt=media`

async function setup() {
  const o = await makeOrg(undefined, { company: { gstin: US } })
  await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', shortName: 'FirstClub' })
  await ClientTerms.create({ orgId: o, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', shortName: 'Hyperpure', paymentTermsDays: 30 })
  return o
}
const read = async (o: string, name: string, body: Record<string, unknown>) => {
  const r = await as(pm(o)).post('/api/billing/invoice-pdf/read').send({ fileName: `${name}.pdf`, fileUrl: url(o, name), dataBase64: pdf(body) })
  expect(r.status).toBe(200)
  return r.body.fileHash as string
}

describe('invoice PDF parsing', () => {
  test('normalises what Claude reads; flags PDFs that are not our invoice', () => {
    const p = normalizeOurInvoice({ documentKind: 'tax_invoice', invoiceNo: ' MS1241 ', invoiceDate: '14/10/2026', poNumber: 'PO No: 52575510001766', grandTotal: '₹ 1,23,456.50',
      seller: { gstin: '29aakcr1234m1z5' }, buyer: { name: 'Hyperpure', gstin: HP } })
    expect(p).toMatchObject({ invoiceNo: 'MS1241', invoiceDate: '2026-10-14', dispatchDate: null, poNumber: '52575510001766', total: 123456.5, seller: { gstin: US } })
    expect(pdfIssue(p, US)).toBeNull()
    expect(pdfIssue(p, '29ZZZZZ0000Z1Z1')).toBe('not_our_invoice')
    expect(pdfIssue({ ...p, documentKind: 'other' }, US)).toBe('not_an_invoice')
    expect(pdfIssue({ ...p, total: null } as ParsedOurInvoice, US)).toBe('unreadable')
  })
})

describe('invoice PDF import', () => {
  let o: string
  beforeAll(async () => { await connectDB() })
  beforeEach(async () => { o = await setup() })

  test('a PDF for a PO MFlow has never seen: the printed buyer GSTIN picks the client; imports unpaid and the row shows up with its PDF', async () => {
    const h = await read(o, 'MS1241', { invoiceNo: 'MS1241', invoiceDate: '14/10/2026', poNumber: '52575510001766', grandTotal: 52500 })
    const pre = (await as(pm(o)).post('/api/billing/invoice-pdf/preview').send({ fileHashes: [h] })).body
    expect(pre.rows).toEqual([expect.objectContaining({ invoiceNo: 'MS1241', poNumber: '52575510001766', total: 52500, clientGstin: HP, decision: 'import', paid: false, dispatchDateSource: 'invoice_date' })])
    expect(pre.files[0]).toMatchObject({ fileHash: h, issue: null, fileUrl: url(o, 'MS1241') })
    const c = (await as(pm(o)).post('/api/billing/invoice-pdf/commit').send({ fileHashes: [h] })).body
    expect(c).toMatchObject({ imported: 1, receivablesOpen: 1 })
    expect(await ImportedInvoice.findOne({ orgId: o }).lean()).toMatchObject({ source: 'pdf', fileUrl: url(o, 'MS1241'), fileHash: h, sheetRow: null, outstanding: 52500, clientGstin: HP })
    const row = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows.find((r: any) => r.invoiceNo === 'MS1241')
    expect(row).toMatchObject({ invoiceNoSource: 'sheet', poNumbers: ['52575510001766'], importedInvoices: [expect.objectContaining({ source: 'pdf', fileUrl: url(o, 'MS1241') })] })
    expect(await AccountEntry.findOne({ orgId: o, 'source.ref': 'MS1241' }).lean()).toMatchObject({ status: 'open', amount: 52500, termsDays: 30, note: 'From the invoice PDF: no payment recorded.' })
    // Committing the same PDF again changes nothing.
    expect((await as(pm(o)).post('/api/billing/invoice-pdf/commit').send({ fileHashes: [h] })).body).toMatchObject({ imported: 0, updated: 0 })
  })

  test('already imported from the sheet: not re-imported (payment kept); the PDF is linked to it', async () => {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('B2B Summary')
    ws.addRow(['Invoice Number', 'Invoice Date', 'PO', 'Invoice total', 'Received on', 'Received from vendor'])
    ws.addRow(['MS1190', '06-10-2026', 'PO-185818', 1050, '10-10-2026', 1050])
    await Challan.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub', poNumbers: ['PO-185818'], status: 'dispatched', gstMode: 'inter', createdBy: 's', externalInvoiceNo: 'MS0999',
      dispatchedAt: new Date('2026-08-01'), lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 1, unitSellPrice: 1000, gstRate: 5 }] })
    expect((await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64') })).body).toMatchObject({ imported: 1 })
    const h = await read(o, 'MS1190', { invoiceNo: 'MS1190', invoiceDate: '06/10/2026', poNumber: 'PO-185818', grandTotal: 1050, buyer: { gstin: FC } })
    const pre = (await as(pm(o)).post('/api/billing/invoice-pdf/preview').send({ fileHashes: [h], decisions: { 1: { skip: false } } })).body
    expect(pre.rows[0]).toMatchObject({ decision: 'skip' })
    expect(pre.summary.toImport).toBe(0)
    expect((await as(pm(o)).post('/api/billing/invoice-pdf/commit').send({ fileHashes: [h], decisions: { 1: { skip: false } } })).body).toMatchObject({ imported: 0, updated: 0, linked: 1 })
    expect(await ImportedInvoice.findOne({ orgId: o }).lean()).toMatchObject({ source: 'sheet', fileUrl: url(o, 'MS1190'), payment: { receivedAmount: 1050 }, outstanding: 0 })
  })

  test('PDFs that are not ours, not invoices, or too old are reported per file and never imported', async () => {
    const a = await read(o, 'a', { invoiceNo: 'X1', invoiceDate: '14/10/2026', grandTotal: 100, seller: { gstin: '29ZZZZZ0000Z1Z1' } })
    const b = await read(o, 'b', { documentKind: 'other', invoiceNo: 'GRN1', invoiceDate: '14/10/2026', grandTotal: 100 })
    const c = await read(o, 'c', { invoiceNo: 'MS0900', invoiceDate: '14/08/2026', grandTotal: 100 })
    const pre = (await as(pm(o)).post('/api/billing/invoice-pdf/preview').send({ fileHashes: [a, b, c] })).body
    expect(pre.files.map((f: any) => f.issue)).toEqual(['not_our_invoice', 'not_an_invoice', 'before_cutoff'])
    expect(pre.rows).toEqual([])
    expect((await as(pm(o)).post('/api/billing/invoice-pdf/commit').send({ fileHashes: [a, b, c] })).body).toMatchObject({ imported: 0 })
    expect(await ImportedInvoice.countDocuments({ orgId: o })).toBe(0)
  })

  test('a file URL outside this org\'s invoices folder is refused; non plant-manager is forbidden', async () => {
    const bad = await as(pm(o)).post('/api/billing/invoice-pdf/read').send({ fileName: 'x.pdf', fileUrl: url('other-org', 'x'), dataBase64: pdf({ invoiceNo: 'X' }) })
    expect(bad.status).toBe(400)
    // the old substring check let a non-storage link through as long as it contained the folder
    for (const fileUrl of [`javascript:alert(1)//invoices/${o}/x.pdf`, `https://evil.example.com/invoices%2F${o}%2Fx.pdf`]) {
      const r = await as(pm(o)).post('/api/billing/invoice-pdf/read').send({ fileName: 'x.pdf', fileUrl, dataBase64: pdf({ invoiceNo: 'X' }) })
      expect(r.status).toBe(400)
    }
    expect((await as({ roles: ['ops_manager'], orgId: o }).post('/api/billing/invoice-pdf/read').send({ dataBase64: pdf({}) })).status).toBe(403)
  })
})
