import { describe, test, expect, beforeAll } from 'vitest'
import ExcelJS from 'exceljs'
import { connectDB } from './db'
import Organization from './models/Organization'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import GrnReceipt from './models/GrnReceipt'
import GrnDocument from './models/GrnDocument'
import ClientSkuMapping from './models/ClientSkuMapping'
import { processInboundGrn, parseConfident } from './services/inboundGrn'
import { parseGrnXlsxPerPo } from './services/grnParseXlsx'
import { zipEntryNames, podInvoicesFromNames } from './services/podInvoices'
import { buildBillingRegister } from './services/billingRegister'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn } from './services/grnParse'

// Hyperpure / Blinkit ("partnersbiz") GRN emails: a consolidated Excel GRN report (no invoice no., no dates) + a zip
// whose Proof-of-Delivery PDFs are named `<PO>_<our invoice>.pdf`. Seen on MS001260 / PO 36023910006496.
const HP = '29AAACZ8867B1ZW', O = 'HP'
const P1 = '36023910006496', P2 = '36023910006497'

// A minimal stored zip (central directory only matters here — we read names, never contents).
function makeZip(names: string[]): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const n of names) {
    const name = Buffer.from(n)
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26)
    parts.push(local, name)
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42)
    central.push(c, name)
    offset += 30 + name.length
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cd, end])
}
// Hyperpure's "Combined GRN" sheet: [sku, po, poQty, grnQty, landingRateGrn, taxPerUnit, total]
async function combinedGrn(rows: [string, string, number, number, number, number, number][]): Promise<string> {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Combined GRN')
  ws.addRow(['Item Code', 'po_number', 'Product UPC', 'Product Description', 'MRP', 'Tax Amount', 'Landing Rate - PO', 'Landing Rate - GRN', 'Quantity - PO', 'Quantity - GRN', 'Fill rate (%)', 'Total GRN Amount', 'GMV Loss'])
  for (const [sku, po, poQty, grnQty, rate, tax, total] of rows) ws.addRow([sku, po, '890', 'x', 129, tax, rate, grnQty ? rate : '-', poQty, grnQty, grnQty ? 100 : '-', total, grnQty ? 0 : rate * poQty])
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
}

async function seed() {
  await Organization.deleteMany({ slug: O })
  await Organization.create({ name: O, slug: O, settings: { inboundGrn: { enabled: true, address: 'grn@hp.test', allowedSenders: ['ordering@partnersbiz.com'], xlsxSenders: [] }, poNotifyEmails: [] } })
  for (const [po, inv, day] of [[P1, 'MS001260', '2026-10-16'], [P2, 'MS001261', '2026-10-17']] as const) {
    await PoDraft.create({ orgId: O, poNumber: po, clientName: 'Zomato Hyperpure Private Limited', clientGstin: HP, createdBy: 's', status: 'created', dispatchTargetDate: new Date(day),
      sourcePos: [{ poNumber: po, clientGstin: HP, lines: [{ clientSku: 'A1', qty: 2, unitPrice: 100, gstRate: 5 }, { clientSku: 'A2', qty: 3, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: O, product: 'X', productCategory: 'flour', qty: 2, deliveryDeadline: new Date(day), createdBy: 's', poNumber: po, clientGstin: HP, status: 'dispatched', sourceAllocations: [{ poNumber: po, clientGstin: HP, units: 2 }] })
    const ch = await Challan.create({ orgId: O, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', poNumbers: [po], status: 'dispatched', gstMode: 'intra', createdBy: 's', externalInvoiceNo: inv,
      dispatchedAt: new Date(`${day}T14:00:00+05:30`), lines: [{ jobId: job._id, clientSku: 'A1', dispatchedUnits: 2, unitSellPrice: 100, gstRate: 5 }] })
    await Invoice.create({ orgId: O, invoiceNo: inv, invoiceDate: new Date(`${day}T14:00:00+05:30`), clientGstin: HP, poNumber: po, challanId: ch._id, issuedBy: 's' })
  }
  for (const sku of ['A1', 'A2']) await ClientSkuMapping.create({ orgId: O, clientGstin: HP, clientSku: sku, productLabel: sku })
}

describe('Hyperpure/Blinkit GRN email: consolidated Excel + POD zip', () => {
  beforeAll(async () => { await connectDB() })

  test('zip names → PO → invoice; the consolidated sheet splits per PO; a 0 line no longer blocks auto-filing', async () => {
    const names = zipEntryNames(makeZip([`${P1}_MS001260.pdf`, `GRN-${P1}.pdf`, `DN/${P2}_MS001261.pdf`, '__MACOSX/x']))
    expect(names).toContain(`GRN-${P1}.pdf`)
    expect(podInvoicesFromNames(names)).toEqual(new Map([[P1, ['MS001260']], [P2, ['MS001261']]]))
    expect(() => zipEntryNames(Buffer.from('not a zip at all, definitely not'))).toThrow('not_a_zip')

    const per = await parseGrnXlsxPerPo(await combinedGrn([['A1', P1, 2, 2, 105, 5, 210], ['A2', P1, 3, 0, 52.5, 2.5, 0], ['A1', P2, 2, 1, 105, 5, 105]]))
    expect(per.map(p => [p.poNumber, p.lines.map(l => [l.clientSku, l.receivedQty])])).toEqual([[P1, [['A1', 2], ['A2', 0]]], [P2, [['A1', 1]]]])
    expect(per[0].lines[0]).toMatchObject({ unitRate: 100, gstRate: 5 })
    expect(parseConfident(per[0], false)).toBe(true)                                         // the 0 line is fine
    expect(parseConfident({ ...per[0], lines: per[0].lines.map(l => ({ ...l, receivedQty: 0 })) }, false)).toBe(false)   // nothing received
  })

  test('one email, two POs: each auto-filed with its invoice + date, pinned to its dispatch; billing rows received; re-forward is quiet', async () => {
    await seed()
    const xlsx = await combinedGrn([['A1', P1, 2, 2, 105, 5, 210], ['A2', P1, 3, 0, 52.5, 2.5, 0], ['A1', P2, 2, 2, 105, 5, 210]])
    const deps = {
      fetchXlsx: async () => ({ filename: 'Consolidated-GRN-Report.xlsx', base64: xlsx }),
      fetchPdf: async () => null,
      fetchZipNames: async () => [`${P1}_MS001260.pdf`, `GRN-${P1}.pdf`, `${P2}_MS001261.pdf`, `GRN-${P2}.pdf`],
      fetchBody: async () => '',
    }
    const evt = { emailId: 'em_hp1', from: 'ordering@partnersbiz.com', to: ['grn@hp.test'], subject: '[Important] Zomato Hyperpure Private Limited- PAN India GRN and reconciliation details' }
    const out = await processInboundGrn(evt, deps)
    expect(out.status).toBe('committed')
    expect(out.reason).toBe(`2 POs: ${P1} committed, ${P2} committed`)

    const docs = await GrnDocument.find({ orgId: O }).sort({ poNumber: 1 }).lean() as any[]
    expect(docs.map(d => [d.poNumber, d.clientGstin, d.lines.map((l: any) => [l.clientSku, l.qty, l.invoiceNo, l.invoiceDate])])).toEqual([
      [P1, HP, [['A1', 2, 'MS001260', '2026-10-16'], ['A2', 0, 'MS001260', '2026-10-16']]],
      [P2, HP, [['A1', 2, 'MS001261', '2026-10-17']]],
    ])
    const r1 = await GrnReceipt.findOne({ orgId: O, poNumber: P1 }).lean() as any
    expect(r1.grns[0]).toMatchObject({ parsedInvoiceNos: ['MS001260'] })
    expect(r1.grns[0].challanIds).toHaveLength(1)

    const reg = await buildBillingRegister(O, new Date('2026-10-01T00:00:00+05:30'), new Date('2026-11-01T00:00:00+05:30'))
    expect(reg.rows.map(r => [r.invoiceNo, r.status, r.grnValue]).sort()).toEqual([['MS001260', 'received', 210], ['MS001261', 'received', 210]])
    expect(reg.undated).toEqual([])

    // Hyperpure sends every email twice: the second is a quiet duplicate, per PO.
    const again = await processInboundGrn({ ...evt, emailId: 'em_hp2' }, deps)
    expect(again.status).toBe('skipped')
    expect(await GrnDocument.countDocuments({ orgId: O })).toBe(2)
  })

  test('a reused number on a different PO never joins: sheet-era MS1253 (PO X) stays apart from MFlow MS001253 (PO Y), same client', async () => {
    await seed()   // MFlow MS001260 on P1, MS001261 on P2
    const X = '41693910007796'
    const parsed = normalizeParsedGrn({ poNumber: X, client: { name: null, gstin: HP }, grnDate: '17/10/2026',
      lines: [{ clientSku: 'A1', receivedQty: 2, invoiceNo: 'MS1260', unitRate: 100, gstRate: 5 }] })   // the sheet's MS1260 — a different delivery
    expect(await fileGrnDocument({ orgId: O, parsed, fileHash: 'f'.repeat(64), source: 'inbound_email', uploadedBy: 'x', poNumber: X })).toMatchObject({ ok: true })
    const reg = await buildBillingRegister(O, new Date('2026-10-01T00:00:00+05:30'), new Date('2026-11-01T00:00:00+05:30'))
    const mf = reg.rows.find(r => r.invoiceNo === 'MS001260'), sheet = reg.rows.find(r => r.invoiceNo === 'MS1260')
    expect(mf).toMatchObject({ status: 'awaiting', grnValue: null, poNumbers: [P1] })
    expect(sheet).toMatchObject({ challanIds: [], grnValue: 210, poNumbers: [X] })
  })
})
