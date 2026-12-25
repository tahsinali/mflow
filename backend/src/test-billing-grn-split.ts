import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import ExcelJS from 'exceljs'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import ImportedInvoice from './models/ImportedInvoice'
import GrnDocument from './models/GrnDocument'
import { pdfHash } from './services/poDedup'
import { partFileHash } from './services/grnParseXlsx'

// One Hyperpure/Blinkit consolidated Excel covering several POs, uploaded once from a B2B Billing row: each PO's part
// goes to its own invoice row.
const HP = '29AAACZ8867B1ZW'
const P1 = '36023910006496', P2 = '36023910006497', P3 = '41693910007796', P4 = '41693910009999'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`

async function report(rows: [sku: string, po: string, qty: number][]): Promise<string> {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Combined GRN')
  ws.addRow(['Item Code', 'po_number', 'Tax Amount', 'Landing Rate - GRN', 'Quantity - PO', 'Quantity - GRN', 'Total GRN Amount'])
  for (const [sku, po, qty] of rows) ws.addRow([sku, po, 5, 105, 10, qty, qty * 105])
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
}
const challan = (orgId: string, po: string, inv: string, day: string) => Challan.create({
  orgId, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', poNumbers: [po], status: 'dispatched', gstMode: 'intra', createdBy: 's',
  externalInvoiceNo: inv, dispatchedAt: new Date(`${day}T10:00:00+05:30`),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'A1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }],
})

describe('B2B Billing: one multi-PO Excel GRN, uploaded once', () => {
  beforeAll(async () => { await connectDB() })

  test('split per PO → plan proposes each PO\'s invoice row → attach all; the uploading row and the others go received', async () => {
    const o = await makeOrg()
    const c1 = await challan(o, P1, 'MS001260', '2026-10-16')
    const c2a = await challan(o, P2, 'MS001261', '2026-10-17')
    const c2b = await challan(o, P2, 'MS001262', '2026-10-18')       // P2 dispatched twice → the person picks
    const imp = await ImportedInvoice.create({ orgId: o, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', invoiceNo: 'MS1253_S', sheetInvoiceNo: 'MS1253',
      looseKey: 'MS1253', invoiceDate: '2026-10-14', dispatchDate: '2026-10-14', dispatchDateSource: 'sheet', poNumber: P3, total: 1050, outstanding: 1050, importedBy: 'pm-1', source: 'sheet', isTest: false })
    const data = await report([['A1', P1, 10], ['A2', P1, 0], ['A1', P2, 4], ['A1', P3, 10], ['A1', P4, 3]])

    const resolved = (await as(pm(o)).post('/api/grn/resolve').send({ files: [{ fileName: 'Consolidated-GRN-Report.xlsx', dataBase64: data }] })).body.results[0]
    expect(resolved.split.map((s: any) => [s.poNumber, s.parsedLines.length])).toEqual([[P1, 2], [P2, 1], [P3, 1], [P4, 1]])
    expect(resolved.split[0].fileHash).toBe(partFileHash(pdfHash(data), P1))   // the same key the email path files under

    const plan = await as(pm(o)).post('/api/billing/grn-split-plan').send({ clientGstin: HP, fileHashes: resolved.split.map((s: any) => s.fileHash) })
    expect(plan.status).toBe(200)
    const by = Object.fromEntries(plan.body.parts.map((p: any) => [p.poNumber, p]))
    expect(by[P1]).toMatchObject({ units: 10, lines: 2, suggested: 0, targets: [{ kind: 'challan', ids: [String(c1._id)], invoiceNo: 'MS001260' }] })
    expect(by[P2].suggested).toBeNull()
    expect(by[P2].targets.map((t: any) => t.invoiceNo)).toEqual(['MS001261', 'MS001262'])
    expect(by[P3]).toMatchObject({ suggested: 0, targets: [{ kind: 'imported', ids: [String(imp._id)], invoiceNo: 'MS1253_S' }] })
    expect(by[P4]).toMatchObject({ targets: [], suggested: null })

    const commit = await as(pm(o)).post('/api/billing/attach-grn-split').send({ clientGstin: HP, parts: [
      { fileHash: by[P1].fileHash, challanIds: [String(c1._id)] },
      { fileHash: by[P2].fileHash, challanIds: [String(c2b._id)] },
      { fileHash: by[P3].fileHash, importedInvoiceIds: [String(imp._id)] },
      { fileHash: by[P4].fileHash },                                         // no invoice row yet → its own GRN row
    ] })
    expect(commit.body).toMatchObject({ ok: true })
    expect(commit.body.results.map((r: any) => [r.poNumber, r.outcome])).toEqual([[P1, 'attached'], [P2, 'attached'], [P3, 'attached'], [P4, 'filed']])
    expect(await GrnDocument.countDocuments({ orgId: o })).toBe(4)

    const rows = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    const row = (inv: string) => rows.find(r => r.invoiceNo === inv)
    expect(row('MS001260')).toMatchObject({ grnValue: 1050 })
    expect(row('MS001262')).toMatchObject({ grnValue: 420 })
    expect(row('MS001261')).toMatchObject({ status: 'awaiting', grnValue: null })
    expect(row('MS1253_S')).toMatchObject({ grnValue: 1050 })
    // P4's own GRN row is dated the day it was uploaded. The register's end day is exclusive, so ask up to tomorrow.
    const istDay = (n: number) => new Date(Date.now() + 5.5 * 3600_000 + n * 86400_000).toISOString().slice(0, 10)
    const all = (await as(pm(o)).get(`/api/billing/register?from=${encodeURIComponent(`${istDay(0)}T00:00:00+05:30`)}&to=${encodeURIComponent(`${istDay(1)}T00:00:00+05:30`)}`)).body.rows as any[]
    expect(all.find(r => r.poNumbers.includes(P4))).toMatchObject({ grnValue: 315, challanIds: [] })
    expect(String(c2a._id)).not.toBe(String(c2b._id))

    // Uploading the same Excel again: every part is recognised, nothing duplicated; the plan proposes the rows chosen.
    const again = (await as(pm(o)).post('/api/grn/resolve').send({ files: [{ fileName: 'x.xlsx', dataBase64: data }] })).body.results[0]
    const plan2 = (await as(pm(o)).post('/api/billing/grn-split-plan').send({ clientGstin: HP, fileHashes: again.split.map((s: any) => s.fileHash) })).body.parts
    expect(plan2.map((p: any) => [p.poNumber, p.alreadyInMflow, p.suggested === null ? null : p.targets[p.suggested].invoiceNo]))
      .toEqual([[P1, true, 'MS001260'], [P2, true, 'MS001262'], [P3, true, 'MS1253_S'], [P4, true, null]])
  })

  test('non plant-manager is forbidden; bad input is refused', async () => {
    const o = await makeOrg()
    expect((await as({ roles: ['dispatcher'], orgId: o }).post('/api/billing/grn-split-plan').send({ clientGstin: HP, fileHashes: ['a'.repeat(64)] })).status).toBe(403)
    expect((await as(pm(o)).post('/api/billing/attach-grn-split').send({ clientGstin: HP, parts: [{ fileHash: 'nope' }] })).status).toBe(400)
    expect((await as(pm(o)).post('/api/billing/grn-split-plan').send({ clientGstin: HP, fileHashes: ['a'.repeat(64)] })).status).toBe(410)
  })
})
