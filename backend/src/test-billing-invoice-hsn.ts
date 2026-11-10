import { describe, test, expect, beforeAll } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Invoice from './models/Invoice'
import ImportedInvoice from './models/ImportedInvoice'
import Challan from './models/Challan'
import GrnDocument from './models/GrnDocument'

// "Export by HSN" on B2B Billing: an MFlow invoice's lines summed per HSN × GST rate, taxed with the invoice's rounding.
const line = (hsn: string, qty: number, unit: number, gstRate: number) =>
  ({ itemName: 'x', quantity: qty, hsn, taxableValue: unit, totalTaxableValue: qty * unit, gstRate })
const inv = (o: string, no: string, gstMode: 'intra' | 'inter', lines: any[]) => Invoice.create({
  orgId: o, invoiceNo: no, invoiceDate: new Date('2026-10-04T20:00:00Z'), poNumber: 'PO-1', clientGstin: '29AAGCF0834Q1Z4',
  buyer: { name: 'Firstclub', gstin: '29AAGCF0834Q1Z4' }, placeOfSupply: 'Karnataka', gstMode, lines, issuedBy: 'u',
})

describe('GET /api/billing/invoice-hsn', () => {
  beforeAll(async () => { await connectDB() })

  test('groups by HSN and rate, splits CGST/SGST or IGST, IST date; accountant and auditor may read it', async () => {
    const o = await makeOrg()
    const a = await inv(o, 'MS9001', 'intra', [line('11022000', 10, 100, 5), line('11022000', 5, 40, 5), line('19041090', 3, 50, 18)])
    const b = await inv(o, 'MS9002', 'inter', [line('11022000', 2, 100, 5)])
    for (const roles of [['plant_manager'], ['accountant'], ['auditor']]) {
      const r = await as({ roles, orgId: o }).get(`/api/billing/invoice-hsn?ids=${a._id},${b._id}`)
      expect(r.status).toBe(200)
      expect(r.body.rows).toEqual([
        expect.objectContaining({ invoiceNo: 'MS9001', invoiceDate: '2026-10-05', hsn: '11022000', gstRate: 5, quantity: 15, taxable: 1200, cgst: 30, sgst: 30, igst: 0, tax: 60, total: 1260 }),
        expect.objectContaining({ invoiceNo: 'MS9001', hsn: '19041090', gstRate: 18, quantity: 3, taxable: 150, cgst: 13.5, sgst: 13.5, igst: 0, tax: 27, total: 177 }),
        expect.objectContaining({ invoiceNo: 'MS9002', hsn: '11022000', gstRate: 5, quantity: 2, taxable: 200, cgst: 0, sgst: 0, igst: 10, tax: 10, total: 210 }),
      ])
    }
  })

  test('several HSNs in one band add up to the printed band tax exactly; CGST + SGST = tax', async () => {
    const o = await makeOrg()
    // Band taxable 30.30 → printed tax 1.52 (1.515 rounds up); per-HSN 0.505 + 0.505 + 0.505 would round to 1.53.
    const a = await inv(o, 'MS9004', 'intra', [line('11010000', 1, 10.1, 5), line('09109990', 1, 10.1, 5), line('19041090', 1, 10.1, 5)])
    const rows = (await as({ roles: ['plant_manager'], orgId: o }).get(`/api/billing/invoice-hsn?ids=${a._id}`)).body.rows as any[]
    expect(rows).toHaveLength(3)
    expect(Math.round(rows.reduce((s, r) => s + r.tax, 0) * 100) / 100).toBe(1.52)
    for (const r of rows) expect(Math.round((r.cgst + r.sgst) * 100) / 100).toBe(r.tax)
  })

  test('guards: other roles, bad ids, other org', async () => {
    const o = await makeOrg()
    const other = await makeOrg()
    const a = await inv(o, 'MS9003', 'intra', [line('11022000', 1, 100, 5)])
    expect((await as({ roles: ['supervisor'], orgId: o }).get(`/api/billing/invoice-hsn?ids=${a._id}`)).status).toBe(403)
    expect((await as({ roles: ['plant_manager'], orgId: o }).get('/api/billing/invoice-hsn?ids=nope')).status).toBe(400)
    expect((await as({ roles: ['plant_manager'], orgId: o }).get('/api/billing/invoice-hsn')).status).toBe(400)
    expect((await as({ roles: ['plant_manager'], orgId: other }).get(`/api/billing/invoice-hsn?ids=${a._id}`)).body.rows).toEqual([])
  })

  test('sheet invoices: units from the MFlow dispatch, else the GRN; a GRN-built dispatch is skipped', async () => {
    const o = await makeOrg()
    const G = '29AAGCF0834Q1Z4'
    const imp = (no: string) => ImportedInvoice.collection.insertOne({ orgId: o, clientGstin: G, invoiceNo: no, looseKey: no.replace(/^MS0*/, 'MS'), invoiceDate: '2026-09-10', total: 1050, removedAt: null })
    const a = await imp('MS0701'), b = await imp('MS0702'), c = await imp('MS0703')
    const ch = (no: string, units: number, challanNo = 'CH/1') => Challan.collection.insertOne({ orgId: o, clientGstin: G, challanNo, externalInvoiceNo: no, status: 'dispatched', lines: [{ dispatchedUnits: units }, { dispatchedUnits: 2 }] })
    await ch('MS701', 8)                                   // loose match → 10 units shipped
    await ch('MS0702', 99, 'GRNDISP-PO-1')                 // a PO's lump, skipped
    const grn = (hash: string, grnNumber: string) => GrnDocument.collection.insertOne({ orgId: o, clientGstin: G, grnNumber, fileHash: hash, removedAt: null, lines: [{ invoiceNo: 'MS0702', qty: 6 }, { invoiceNo: 'MS0702', qty: 1 }] })
    await grn('h1', 'G1'); await grn('h2', 'G1')         // the same GRN filed twice counts once
    const r = await as({ roles: ['accountant'], orgId: o }).get(`/api/billing/sheet-invoice-qty?ids=${a.insertedId},${b.insertedId},${c.insertedId}`)
    expect(r.status).toBe(200)
    expect(r.body.quantities).toEqual({ [String(a.insertedId)]: { quantity: 10, from: 'dispatch' }, [String(b.insertedId)]: { quantity: 7, from: 'grn' } })
    expect((await as({ roles: ['packer'], orgId: o }).get(`/api/billing/sheet-invoice-qty?ids=${a.insertedId}`)).status).toBe(403)
  })
})
