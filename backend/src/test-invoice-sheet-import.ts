import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import ExcelJS from 'exceljs'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import ClientTerms from './models/ClientTerms'
import ImportedInvoice from './models/ImportedInvoice'
import GrnDocument from './models/GrnDocument'
import GrnParseCache from './models/GrnParseCache'
import AccountEntry from './models/AccountEntry'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn, looseInvoiceKey } from './services/grnParse'
import { parseInvoiceSheet, parseAmount, parseSheetDate, paymentOf } from './services/invoiceSheetImport'

// Pre-MFlow invoices from the Google Sheet (spec 2026-10-18-imported-invoices-from-sheet.md).
const FC = '29AAGCF0834Q1Z4', MK = '29AAPCM0407K1Z7'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`

type R = [inv: string, date: Date | string, po: string, total: number | string, received?: number | string | null, receivedOn?: string | null, pending?: number | string | null]
// The sheet's shape: two title rows, the header on row 3, then one row per invoice.
async function sheet(rows: R[]): Promise<string> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('B2B Summary')
  ws.addRow(['', '', 'Loss', 0]); ws.addRow([])
  ws.addRow(['Invoice Number', 'Invoice Date', 'PO', 'Invoice total', 'GRN', 'Received on', 'UTR', 'Txn ID', 'Received from vendor', 'GRN Date', '# days to payout', 'flag/Vendor', 'Pending'])
  for (const [inv, date, po, total, received, receivedOn, pending] of rows) ws.addRow([inv, date, po, total, null, receivedOn ?? null, null, null, received ?? null, null, null, null, pending ?? null])
  wb.addWorksheet('15Oct Kora 3').addRow(['RAINIER FOODS AND HEALTH PRIVATE LIMITED'])
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
}
const challan = (orgId: string, gstin: string, po: string, inv: string, at: string) => Challan.create({
  orgId, clientGstin: gstin, clientName: gstin === MK ? 'MOKSH ENTERPRISES PRIVATE LIMITED' : 'Firstclub Technology PVT. LTD', poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
  externalInvoiceNo: inv, dispatchedAt: new Date(at),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }],
})
const grn = async (orgId: string, gstin: string, hash: string, inv: string, value: number, date = '14/10/2026') => {
  const parsed = normalizeParsedGrn({ client: { name: 'x', gstin }, lines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: inv, invoiceDate: date, lineAmount: value, unitRate: value / 1.05, gstRate: 5 }] })
  const r = await fileGrnDocument({ orgId, parsed, fileHash: hash.padEnd(64, '0'), source: 'upload', uploadedBy: 'u' })
  if (!r.ok) throw new Error(r.error)
}
async function setup() {
  const o = await makeOrg()
  await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', shortName: 'FirstClub', channel: 'firstclub', paymentTermsDays: 10 })
  await ClientTerms.create({ orgId: o, clientGstin: MK, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED' })
  return o
}

describe('invoice sheet parsing', () => {
  test('amounts, dates and the summary tab are read the way the sheet writes them', async () => {
    expect(parseAmount(' ₹ 1,234.50 ')).toBe(1234.5)
    expect(parseAmount('₹ (3,791)')).toBe(-3791)
    expect(parseAmount('₹ -')).toBe(0)
    expect(parseAmount('Blinkit')).toBeNull()
    expect(parseSheetDate('09-06-2025')).toBe('2025-06-09')
    expect(parseSheetDate(new Date(Date.UTC(2026, 9, 3)))).toBe('2026-10-03')
    expect(parseSheetDate('Blinkit')).toBeNull()
    const rows = await parseInvoiceSheet(await sheet([['MS1172', '03-10-2026', 'BLRPO151218', '₹ 12,000.00', 11988, '11-10-2026', 12]]))
    expect(rows).toEqual([expect.objectContaining({ sheetRow: 4, sheetInvoiceNo: 'MS1172', invoiceDate: '2026-10-03', poNumber: 'BLRPO151218', total: 12000, receivedAmount: 11988, receivedOn: '11-10-2026', pending: 12 })])
    expect(looseInvoiceKey('MS001233')).toBe(looseInvoiceKey('MS1233_F'))
  })

  test('payment: unpaid owes the total; ~0.1% short (TDS) is settled; a real shortfall stays open', () => {
    expect(paymentOf({ total: 10000, receivedOn: null, receivedAmount: null, pending: null })).toEqual({ paid: false, outstanding: 10000, arStatus: 'open' })
    expect(paymentOf({ total: 27295.4, receivedOn: '11-10-2026', receivedAmount: 27269.32, pending: 26 })).toMatchObject({ paid: true, arStatus: 'settled' })
    expect(paymentOf({ total: 7476, receivedOn: '11-10-2026', receivedAmount: 4950, pending: 2526 })).toEqual({ paid: true, outstanding: 2526, arStatus: 'open' })
  })
})

describe('POST /api/billing/invoice-import', () => {
  beforeAll(async () => { await connectDB() })

  test('preview: cutoff, client from MFlow or suggested by PO shape, number clash plan; nothing written', async () => {
    const o = await setup()
    await challan(o, MK, 'BLRPO1', 'MS001233', '2026-10-13T10:00:00+05:30')
    await Invoice.create({ orgId: o, invoiceNo: 'MS001233', invoiceDate: new Date('2026-10-13'), clientGstin: MK, poNumber: 'BLRPO1', issuedBy: 'u',
      challanId: (await Challan.findOne({ orgId: o, externalInvoiceNo: 'MS001233' }))!._id })
    await challan(o, FC, 'PO-185818-FRHBLRKKH01', 'MS0999', '2026-08-01T10:00:00+05:30')
    await challan(o, MK, 'BLRPO2', 'MS0998', '2026-08-01T10:00:00+05:30')
    const data = await sheet([
      ['MS0500', '01-08-2026', 'PO-185818', 5000],                       // before the cutoff — ignored
      ['MS1233', '13-10-2026', 'PO-185818', 41896.72],                  // FirstClub; clashes with MFlow's MS001233 (Moksh)
      ['MS1172', '03-10-2026', 'BLRPO2', 12000, 11988, '11-10-2026', 12],  // Moksh via the dispatch's PO; TDS-short → settled
      ['MS1173', '04-10-2026', 'BLRPO9', 3000],                          // PO unknown → suggested Moksh by shape
    ])
    const res = await as(pm(o)).post('/api/billing/invoice-import/preview').send({ fileName: 'x.xlsx', dataBase64: data })
    expect(res.status).toBe(200)
    expect(res.body.summary).toMatchObject({ parsed: 4, beforeCutoff: 1, inScope: 3, toImport: 3 })
    const by = Object.fromEntries(res.body.rows.map((r: any) => [r.sheetInvoiceNo, r]))
    expect(by.MS1233).toMatchObject({ invoiceNo: 'MS1233_F', clientGstin: FC, clientSource: 'mflow', arStatus: 'open', outstanding: 41896.72, renames: [expect.objectContaining({ from: 'MS001233', to: 'MS1233_M' })] })
    expect(by.MS1172).toMatchObject({ clientGstin: MK, arStatus: 'settled', paid: true })
    expect(by.MS1173).toMatchObject({ clientGstin: MK, clientSource: 'suggested' })
    expect(by.MS1173.issues.map((i: any) => i.code)).toContain('client_unresolved')
    expect(await ImportedInvoice.countDocuments({ orgId: o })).toBe(0)
    expect((await Invoice.findOne({ orgId: o }))!.invoiceNo).toBe('MS001233')
  })

  test('commit: imports, renames the clash, books receivables; register joins GRNs within the client only', async () => {
    const o = await setup()
    const mk = await challan(o, MK, 'BLRPO1', 'MS001233', '2026-10-13T10:00:00+05:30')
    await Invoice.create({ orgId: o, invoiceNo: 'MS001233', invoiceDate: new Date('2026-10-13'), clientGstin: MK, poNumber: 'BLRPO1', issuedBy: 'u', challanId: mk._id })
    await challan(o, FC, 'PO-185818-FRHBLRKKH01', 'MS0999', '2026-08-01T10:00:00+05:30')
    const data = await sheet([
      ['MS1233', '13-10-2026', 'PO-185818', 2100],
      ['MS1180', '04-10-2026', 'PO-185818', 1050, 1049, '12-10-2026', 1],
      ['MS1181', '04-10-2026', 'PO-185818', 525],
    ])
    await grn(o, FC, 'g1', 'MS1233', 2100)       // FirstClub's GRN prints the bare number
    await grn(o, MK, 'g2', 'MS001233', 1050)     // Moksh's GRN for MFlow's own invoice
    await grn(o, FC, 'g3', 'MS1180', 945)        // short against the sheet invoice

    const res = await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data, decisions: { 6: { skip: true } } })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, imported: 2, renamed: ['MS001233 → MS1233_M'], receivablesOpen: 1, receivablesSettled: 1 })
    expect((await Invoice.findOne({ orgId: o }))!.invoiceNo).toBe('MS1233_M')
    expect((await Challan.findById(mk._id))!.externalInvoiceNo).toBe('MS1233_M')
    const ar = await AccountEntry.find({ orgId: o, 'source.kind': 'imported_invoice' }).lean() as any[]
    expect(ar.map(e => [e.source.ref, e.status, e.amount]).sort()).toEqual([['MS1180', 'settled', 1050], ['MS1233_F', 'open', 2100]])
    expect(ar.find(e => e.source.ref === 'MS1233_F').termsDays).toBe(10)

    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    const f = rows.find(r => r.invoiceNo === 'MS1233_F'), m = rows.find(r => r.invoiceNo === 'MS1233_M'), s = rows.find(r => r.invoiceNo === 'MS1180')
    expect(f).toMatchObject({ clientGstin: FC, invoiceValue: 2100, grnValue: 2100, status: 'received', invoiceNoSource: 'sheet', dispatchInMflow: false,
      dispatchDate: '2026-10-13', dispatchDateAssumed: true })   // no dispatch date in the sheet → the invoice date, flagged
    expect(m).toMatchObject({ clientGstin: MK, grnValue: 1050, dispatchInMflow: true, dispatchDate: '2026-10-13', dispatchDateAssumed: false })
    expect(s).toMatchObject({ invoiceValue: 1050, grnValue: 945, variance: 105, status: 'short' })
    expect(rows.filter(r => r.status === 'no_dispatch' || r.status === 'no_po')).toEqual([])

    // Re-running is idempotent; a receivable a person settled in MFlow is left alone.
    await AccountEntry.updateOne({ orgId: o, 'source.ref': 'MS1233_F' }, { $set: { status: 'settled', settledBy: 'pm-1' } })
    const again = await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data, decisions: { 6: { skip: true } } })
    expect(again.body).toMatchObject({ imported: 0, updated: 2, receivablesKept: 1 })
    expect(await ImportedInvoice.countDocuments({ orgId: o })).toBe(2)
    expect((await AccountEntry.findOne({ orgId: o, 'source.ref': 'MS1233_F' }).lean() as any).status).toBe('settled')
  })

  test('same client, number reused on a different PO: the sheet copy imports as _S; each GRN joins its own PO', async () => {
    const o = await setup()
    const ch = await challan(o, MK, 'BLRPO7', 'MS001253', '2026-10-15T10:00:00+05:30')
    await Invoice.create({ orgId: o, invoiceNo: 'MS001253', invoiceDate: new Date('2026-10-15'), clientGstin: MK, poNumber: 'BLRPO7', issuedBy: 'u', challanId: ch._id })
    await challan(o, MK, 'BLRPO8', 'MS0997', '2026-08-01T10:00:00+05:30')
    const data = await sheet([['MS1253', '14-10-2026', 'BLRPO8', 2100]])
    for (const [po, inv, h] of [['BLRPO8', 'MS1253', 'r1'], ['BLRPO7', 'MS001253', 'r2']]) {
      const parsed = normalizeParsedGrn({ poNumber: po, client: { name: 'x', gstin: MK }, lines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: inv, invoiceDate: '15/10/2026', lineAmount: 2100, unitRate: 2000, gstRate: 5 }] })
      expect(await fileGrnDocument({ orgId: o, parsed, fileHash: h.padEnd(64, '0'), source: 'upload', uploadedBy: 'u', poNumber: po })).toMatchObject({ ok: true })
    }
    const pre = (await as(pm(o)).post('/api/billing/invoice-import/preview').send({ dataBase64: data })).body.rows[0]
    expect(pre).toMatchObject({ invoiceNo: 'MS1253_S', decision: 'import', renames: [] })
    expect(pre.issues.map((i: any) => i.code)).toEqual(['number_reused'])
    expect((await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data })).body).toMatchObject({ imported: 1, renamed: [] })
    expect((await Invoice.findOne({ orgId: o }))!.invoiceNo).toBe('MS001253')
    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    expect(rows.find(r => r.invoiceNo === 'MS1253_S')).toMatchObject({ grnValue: 2100, status: 'received' })
    expect(rows.find(r => r.invoiceNo === 'MS001253')).toMatchObject({ grnValue: 2100, poNumbers: ['BLRPO7'] })
  })

  test('a delivery recorded in MFlow as a dispatch under the sheet number AND imported: the row is worth the sheet invoice, not both', async () => {
    const o = await setup()
    await challan(o, FC, 'PO-179966-FRHHYDMDL01', 'MS1154', '2026-10-01T10:00:00+05:30')   // 10 × ₹100 + 5% = ₹1,050
    await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: await sheet([['MS1154', '01-10-2026', 'PO-179966', 1050]]) })
    await grn(o, FC, 'v1', 'MS1154', 1050, '01/10/2026')
    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows.filter((r: any) => r.invoiceNo === 'MS1154')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ invoiceValue: 1050, grnValue: 1050, variance: 0, status: 'received' })
    expect(rows[0].challanIds).toHaveLength(1)
    expect(rows[0].importedInvoiceIds).toHaveLength(1)
  })

  test('a dispatch and a sheet invoice under one number with no GRN are one row, dated by the invoice (MS1114)', async () => {
    const o = await setup()
    // The dispatch MFlow made from the GRN on 1 Oct; the sheet invoice is dated 25 Sep.
    await challan(o, FC, 'PO-177086-FRHBLRKKH01', 'MS1114', '2026-10-01T10:00:00+05:30')
    await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: await sheet([['MS1114', '25-09-2026', 'PO-177086', 1050]]) })
    const oct = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows.filter((r: any) => r.invoiceNo === 'MS1114')
    expect(oct).toHaveLength(0)
    const sep = (await as(pm(o)).get(`/api/billing/register?from=${encodeURIComponent('2026-09-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-10-01T00:00:00+05:30')}`)).body.rows.filter((r: any) => r.invoiceNo === 'MS1114')
    expect(sep).toHaveLength(1)
    expect(sep[0]).toMatchObject({ date: '2026-09-25', dateSource: 'invoice', invoiceValue: 1050 })
    expect(sep[0].challanIds).toHaveLength(1)
    expect(sep[0].importedInvoiceIds).toHaveLength(1)
  })

  test('a "Dispatch date" column in the sheet is used as the dispatch date', async () => {
    const o = await setup()
    await challan(o, FC, 'PO-185818-FRHBLRKKH01', 'MS0999', '2026-08-01T10:00:00+05:30')
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('B2B Summary')
    ws.addRow(['Invoice Number', 'Invoice Date', 'Dispatch date', 'PO', 'Invoice total'])
    ws.addRow(['MS1190', '06-10-2026', '07-10-2026', 'PO-185818', 1050])
    const data = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
    const pre = (await as(pm(o)).post('/api/billing/invoice-import/preview').send({ dataBase64: data })).body
    expect(pre.rows[0]).toMatchObject({ invoiceDate: '2026-10-06', dispatchDate: '2026-10-07', dispatchDateSource: 'sheet' })
    await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data })
    const row = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows.find((r: any) => r.invoiceNo === 'MS1190')
    expect(row).toMatchObject({ date: '2026-10-06', dispatchDate: '2026-10-07', dispatchDateAssumed: false, status: 'awaiting' })
    const ar = (await as(pm(o)).get('/api/accounts/receivables')).body.entries.find((e: any) => e.source.ref === 'MS1190')
    expect(ar?.dispatch).toMatchObject({ invoiceNo: 'MS1190', poNumbers: ['PO-185818'], dispatchDateAssumed: false })
    expect(ar?.dispatch.dispatchedAt.slice(0, 10)).toBe('2026-10-06')   // IST midnight of 07 Oct, in UTC
  })

  test('Upload GRN on a sheet invoice row: warns on a different number, attaches on confirm; fills in a missing file', async () => {
    const o = await setup()
    await challan(o, FC, 'PO-185818-FRHBLRKKH01', 'MS0999', '2026-08-01T10:00:00+05:30')
    await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: await sheet([
      ['MS1181', '04-10-2026', 'PO-185818', 1050], ['MS1182', '05-10-2026', 'PO-185818', 2100]]) })
    const reg = async () => (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    const r1 = (await reg()).find(r => r.invoiceNo === 'MS1181')
    expect(r1).toMatchObject({ status: 'awaiting', importedInvoiceIds: [expect.any(String)], challanIds: [] })

    // A GRN printing someone else's invoice number: needsConfirm, nothing written; attaches on confirm.
    const H = 'c'.repeat(64)
    await GrnParseCache.create({ orgId: o, fileHash: H, fileUrl: `https://x/grn%2F${o}%2Fa.pdf`, parsedPoNumber: 'PO-185818', parsedInvoiceNos: ['MS7777'],
      parsedClient: { name: 'FirstClub', gstin: FC }, grnNumber: 'G-1', grnDate: null, createdAt: new Date(),
      parsedLines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: 'MS7777', invoiceDate: null, unitRate: 1000, gstRate: 5 }] })
    const first = await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: H, importedInvoiceIds: r1.importedInvoiceIds })
    expect(first.body).toMatchObject({ needsConfirm: true, warnings: ['invoice_mismatch'], row: { invoiceNos: ['MS1181'] } })
    expect(await GrnDocument.countDocuments({ orgId: o })).toBe(0)
    const ok = await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: H, importedInvoiceIds: r1.importedInvoiceIds, confirm: true })
    expect(ok.body).toMatchObject({ ok: true, alreadyInMflow: false, reconciled: 'billing_only' })
    expect((await reg()).find(r => r.invoiceNo === 'MS1181')).toMatchObject({ status: 'received', grnValue: 1050, grnDocs: [expect.objectContaining({ fileUrl: expect.stringContaining('a.pdf') })] })

    // A GRN that came by email (no viewable file) on MS1182: uploading the same GRN number adds the file.
    await fileGrnDocument({ orgId: o, parsed: normalizeParsedGrn({ client: { name: 'x', gstin: FC }, grnNumber: 'G-2', lines: [{ clientSku: 'S1', receivedQty: 2, invoiceNo: 'MS1182', invoiceDate: '05/10/2026', unitRate: 1000, gstRate: 5 }] }),
      fileHash: 'd'.repeat(64), source: 'inbound_email', uploadedBy: 'inbound-email' })
    const r2 = (await reg()).find(r => r.invoiceNo === 'MS1182')
    expect(r2).toMatchObject({ status: 'received', grnDocs: [expect.objectContaining({ fileUrl: null })] })
    const H2 = 'e'.repeat(64)
    await GrnParseCache.create({ orgId: o, fileHash: H2, fileUrl: `https://x/grn%2F${o}%2Fb.pdf`, parsedPoNumber: 'PO-185818', parsedInvoiceNos: ['MS1182'],
      parsedClient: { name: 'FirstClub', gstin: FC }, grnNumber: 'G-2', grnDate: null, createdAt: new Date(),
      parsedLines: [{ clientSku: 'S1', receivedQty: 2, invoiceNo: 'MS1182', invoiceDate: null, unitRate: 1000, gstRate: 5 }] })
    const add = await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: H2, importedInvoiceIds: r2.importedInvoiceIds })
    expect(add.body).toMatchObject({ ok: true, alreadyInMflow: true, fileAdded: true })
    expect(await GrnDocument.countDocuments({ orgId: o })).toBe(2)
    expect((await reg()).find(r => r.invoiceNo === 'MS1182').grnDocs[0].fileUrl).toContain('b.pdf')

    // Exactly one kind of target.
    expect((await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: H2, importedInvoiceIds: r2.importedInvoiceIds, challanIds: [String(new mongoose.Types.ObjectId())] })).status).toBe(400)
  })

  test('a chosen client must be a known one; non plant-manager is forbidden', async () => {
    const o = await setup()
    const data = await sheet([['MS1300', '05-10-2026', 'ZZ-NEW-1', 1000]])
    const pre = (await as(pm(o)).post('/api/billing/invoice-import/preview').send({ dataBase64: data })).body
    expect(pre.rows[0]).toMatchObject({ clientGstin: null, decision: 'skip' })
    const bad = await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data, decisions: { 4: { skip: false, clientGstin: '27AAAAA0000A1Z5' } } })
    expect(bad.body).toMatchObject({ imported: 0 })
    const ok = await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data, decisions: { 4: { skip: false, clientGstin: FC } } })
    expect(ok.body).toMatchObject({ imported: 1 })
    expect((await as({ roles: ['ops_manager'], orgId: o }).post('/api/billing/invoice-import/preview').send({ dataBase64: data })).status).toBe(403)
  })
})

describe('a suffixed invoice raised outside MFlow on a PO MFlow invoiced under the same number', () => {
  beforeAll(async () => { await connectDB() })

  test('MS1245_FC beside MFlow\'s MS001245 (same client + PO) imports as its own row, with its own GRN; bare MS1245 is still MFlow\'s', async () => {
    const o = await setup()
    const PO = 'PO-196513-FRHBLRKKH01'
    const ch = await challan(o, FC, PO, 'MS001245', '2026-10-15T10:00:00+05:30')
    await Invoice.create({ orgId: o, invoiceNo: 'MS001245', invoiceDate: new Date('2026-10-15'), clientGstin: FC, poNumber: PO, issuedBy: 'u', challanId: ch._id })
    await grn(o, FC, 'h1', 'MS001245', 1050, '15/10/2026')    // GRN for MFlow's invoice
    await grn(o, FC, 'h2', 'MS1245_FC', 400, '15/10/2026')    // GRN for the extra invoice
    const data = await sheet([
      ['MS1245_FC', '15-10-2026', '196513', 420],
      ['MS1245', '15-10-2026', '196513', 1050],                // the sheet's copy of MFlow's own invoice
    ])
    const prev = await as(pm(o)).post('/api/billing/invoice-import/preview').send({ fileName: 'x.xlsx', dataBase64: data })
    const by = Object.fromEntries(prev.body.rows.map((r: any) => [r.sheetInvoiceNo, r]))
    expect(by.MS1245_FC).toMatchObject({ decision: 'import', invoiceNo: 'MS1245_FC', joinKey: 'MS1245FC' })
    expect(by.MS1245_FC.issues.map((i: any) => i.code)).toEqual(['separate_from_mflow'])
    expect(by.MS1245).toMatchObject({ decision: 'skip' })
    expect(by.MS1245.issues.map((i: any) => i.code)).toContain('in_mflow')

    expect((await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data })).body).toMatchObject({ ok: true, imported: 1 })
    expect(await ImportedInvoice.findOne({ orgId: o }).lean()).toMatchObject({ invoiceNo: 'MS1245_FC', looseKey: 'MS1245FC' })

    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    expect(rows.map(r => [r.invoiceNo, r.invoiceValue, r.grnValue]).sort()).toEqual([['MS001245', 1050, 1050], ['MS1245_FC', 420, 400]])

    // Re-importing finds it as imported before, not a new row.
    const again = await as(pm(o)).post('/api/billing/invoice-import/preview').send({ fileName: 'x.xlsx', dataBase64: data })
    expect(again.body.rows.find((r: any) => r.sheetInvoiceNo === 'MS1245_FC').issues.map((i: any) => i.code)).toContain('already_imported')
  })
})
