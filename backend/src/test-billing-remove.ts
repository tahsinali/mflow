import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import ExcelJS from 'exceljs'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import GrnDocument from './models/GrnDocument'
import GrnParseCache from './models/GrnParseCache'
import AccountEntry from './models/AccountEntry'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn } from './services/grnParse'

// Remove a duplicate GRN / sheet invoice from B2B Billing — soft, audited, restorable, never resurrected.
const FC = '29AAGCF0834Q1Z4'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1', displayName: 'Tahsin' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`

async function setup() {
  const o = await makeOrg()
  await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', shortName: 'FirstClub', channel: 'firstclub' })
  await Challan.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub', poNumbers: ['PO-185818-FRHBLRKKH01'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    externalInvoiceNo: 'MS0999', dispatchedAt: new Date('2026-08-01T10:00:00+05:30'),
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 1, unitSellPrice: 100, gstRate: 5 }] })
  return o
}
// A GRN line worth ₹1,050 for invoice `inv`.
const grn = async (o: string, hash: string, inv: string, grnNumber: string | null = null) => {
  const parsed = normalizeParsedGrn({ client: { name: 'x', gstin: FC }, grnNumber, lines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: inv, invoiceDate: '04/10/2026', unitRate: 1000, gstRate: 5 }] })
  const r = await fileGrnDocument({ orgId: o, parsed, fileHash: hash.padEnd(64, '0'), source: 'inbound_email', uploadedBy: 'inbound-email' })
  if (!r.ok) throw new Error(r.error)
  return r.id
}
const rows = async (o: string) => (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
async function sheet(rows: [string, string, string, number][]): Promise<string> {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('B2B Summary')
  ws.addRow(['Invoice Number', 'Invoice Date', 'PO', 'Invoice total'])
  for (const r of rows) ws.addRow(r)
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
}

describe('POST /api/billing/remove · /restore · GET /removed', () => {
  beforeAll(async () => { await connectDB() })

  test('a GRN filed twice is counted once after removing one; audited, listed, restorable', async () => {
    const o = await setup()
    const keep = await grn(o, 'a1', 'MS1180')
    const dup = await grn(o, 'b1', 'MS1180')            // the same GRN again (e.g. Excel + PDF), no GRN number to dedupe on
    let r = (await rows(o)).find(x => x.invoiceNo === 'MS1180')
    expect(r.grnValue).toBe(2100)
    expect(r.grnDocs.map((d: any) => [d.id, d.value, d.source]).sort()).toEqual([[keep, 1050, 'inbound_email'], [dup, 1050, 'inbound_email']].sort())

    expect((await as(pm(o)).post('/api/billing/remove').send({ kind: 'grn', id: dup })).body).toEqual({ error: 'reason_required' })
    expect((await as({ roles: ['supervisor'], orgId: o }).post('/api/billing/remove').send({ kind: 'grn', id: dup, reason: 'x' })).status).toBe(403)
    expect((await as(pm(o)).post('/api/billing/remove').send({ kind: 'grn', id: dup, reason: 'Same GRN as PDF and Excel' })).body).toEqual({ ok: true })
    expect((await as(pm(o)).post('/api/billing/remove').send({ kind: 'grn', id: dup, reason: 'again' })).status).toBe(409)

    r = (await rows(o)).find(x => x.invoiceNo === 'MS1180')
    expect(r).toMatchObject({ grnValue: 1050, grnDocs: [expect.objectContaining({ id: keep })] })
    const removed = (await as(pm(o)).get('/api/billing/removed')).body.items
    expect(removed).toEqual([expect.objectContaining({ kind: 'grn', id: dup, invoiceNo: 'MS1180', value: 1050, removedByName: 'Tahsin', reason: 'Same GRN as PDF and Excel' })])
    expect(await GrnDocument.countDocuments({ orgId: o })).toBe(2)   // kept for the audit trail

    expect((await as(pm(o)).post('/api/billing/restore').send({ kind: 'grn', id: dup })).body).toEqual({ ok: true })
    expect((await rows(o)).find(x => x.invoiceNo === 'MS1180').grnValue).toBe(2100)
    expect((await as(pm(o)).get('/api/billing/removed')).body.items).toEqual([])
  })

  test('accountant and auditor view the register and the removed list; only the plant manager changes it', async () => {
    const o = await setup()
    const g = await grn(o, 'c1', 'MS1181')
    for (const roles of [['accountant'], ['auditor']]) {
      const who = as({ roles, orgId: o })
      expect((await who.get(`/api/billing/register?${OCT}`)).body.rows.find((x: any) => x.invoiceNo === 'MS1181').grnValue).toBe(1050)
      expect((await who.get('/api/billing/removed')).status).toBe(200)
      expect((await who.post('/api/billing/remove').send({ kind: 'grn', id: g, reason: 'x' })).status).toBe(403)
      expect((await who.post('/api/billing/grn-date').send({ grnDocId: g, date: '2026-10-04' })).status).toBe(403)
    }
    expect((await as({ roles: ['supervisor'], orgId: o }).get(`/api/billing/register?${OCT}`)).status).toBe(403)
  })

  test('a removed GRN is not resurrected by a re-forward, but a person uploading it from a row brings it back', async () => {
    const o = await setup()
    const id = await grn(o, 'c1', 'MS1181', 'G-9')
    await as(pm(o)).post('/api/billing/remove').send({ kind: 'grn', id, reason: 'dup' })
    // Re-forward: same GRN number → dedup finds the removed one; nothing new, still hidden.
    const parsed = normalizeParsedGrn({ client: { name: 'x', gstin: FC }, grnNumber: 'G-9', lines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: 'MS1181', invoiceDate: '04/10/2026', unitRate: 1000, gstRate: 5 }] })
    expect(await fileGrnDocument({ orgId: o, parsed, fileHash: 'd'.repeat(64), source: 'inbound_email', uploadedBy: 'x' })).toEqual({ ok: false, error: 'duplicate' })
    expect((await rows(o)).find(x => x.invoiceNo === 'MS1181')).toBeUndefined()

    const imp = await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: await sheet([['MS1181', '04-10-2026', 'PO-185818', 1050]]) })
    expect(imp.body).toMatchObject({ imported: 1 })
    const row = (await rows(o)).find(x => x.invoiceNo === 'MS1181')
    expect(row).toMatchObject({ status: 'awaiting' })
    await GrnParseCache.create({ orgId: o, fileHash: 'e'.repeat(64), fileUrl: null, parsedPoNumber: 'PO-185818', parsedInvoiceNos: ['MS1181'], parsedClient: { name: 'x', gstin: FC },
      grnNumber: 'G-9', grnDate: null, createdAt: new Date(), parsedLines: [{ clientSku: 'S1', receivedQty: 1, invoiceNo: 'MS1181', invoiceDate: null, unitRate: 1000, gstRate: 5 }] })
    const up = await as(pm(o)).post('/api/billing/attach-grn').send({ fileHash: 'e'.repeat(64), importedInvoiceIds: row.importedInvoiceIds })
    expect(up.body).toMatchObject({ ok: true, alreadyInMflow: true, restored: true })
    expect((await rows(o)).find(x => x.invoiceNo === 'MS1181')).toMatchObject({ status: 'received', grnValue: 1050 })
  })

  test('removing a sheet invoice cancels its receivable; re-import skips it; restore reopens it', async () => {
    const o = await setup()
    const data = await sheet([['MS1190', '06-10-2026', 'PO-185818', 2100]])
    await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data })
    const row = (await rows(o)).find(x => x.invoiceNo === 'MS1190')
    expect(row.importedInvoices).toEqual([expect.objectContaining({ invoiceNo: 'MS1190', total: 2100 })])
    const id = row.importedInvoices[0].id
    expect((await AccountEntry.findOne({ orgId: o, 'source.id': id }).lean() as any).status).toBe('open')

    await as(pm(o)).post('/api/billing/remove').send({ kind: 'invoice', id, reason: 'Entered twice in the sheet' })
    expect((await rows(o)).find(x => x.invoiceNo === 'MS1190')).toBeUndefined()
    const ar = await AccountEntry.findOne({ orgId: o, 'source.id': id }).lean() as any
    expect(ar).toMatchObject({ status: 'cancelled', note: expect.stringContaining('Entered twice') })
    expect((await as(pm(o)).get('/api/accounts/receivables')).body.entries.some((e: any) => String(e.source.id) === id)).toBe(false)

    const pre = (await as(pm(o)).post('/api/billing/invoice-import/preview').send({ dataBase64: data })).body
    expect(pre.rows[0]).toMatchObject({ decision: 'skip', issues: [expect.objectContaining({ code: 'previously_removed' })] })
    expect((await as(pm(o)).post('/api/billing/invoice-import/commit').send({ dataBase64: data, decisions: { 2: { skip: false } } })).body).toMatchObject({ imported: 0, updated: 0 })

    await as(pm(o)).post('/api/billing/restore').send({ kind: 'invoice', id })
    expect((await rows(o)).find(x => x.invoiceNo === 'MS1190')).toBeDefined()
    expect((await AccountEntry.findOne({ orgId: o, 'source.id': id }).lean() as any).status).toBe('open')
  })
})
