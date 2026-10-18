import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import GrnDocument from './models/GrnDocument'
import GrnReceipt from './models/GrnReceipt'
import GrnParseCache from './models/GrnParseCache'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn } from './services/grnParse'

// "Upload GRN" on an awaiting B2B Billing row (spec 2026-10-18-b2b-billing-upload-grn-flat-rows.md).
const MK = '29AAPCM0407K1Z7'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`
const H1 = 'a'.repeat(64), H2 = 'b'.repeat(64)

const challan = (orgId: string, po: string, inv: string, units: number, at: string) => Challan.create({
  orgId, clientGstin: MK, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
  externalInvoiceNo: inv, dispatchedAt: new Date(at),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
})
// What POST /grn/resolve leaves behind for a parsed upload.
const cache = (orgId: string, fileHash: string, o: { po?: string | null; inv?: string | null; qty: number; grnNumber?: string }) => GrnParseCache.create({
  orgId, fileHash, fileUrl: null, parsedPoNumber: o.po ?? null, parsedInvoiceNos: o.inv ? [o.inv] : [],
  parsedClient: { name: null, gstin: null }, grnNumber: o.grnNumber ?? null, grnDate: null,
  parsedLines: [{ clientSku: 'S1', receivedQty: o.qty, invoiceNo: o.inv ?? null, invoiceDate: null, unitRate: 100, gstRate: 5 }],
  createdAt: new Date(),
})
const attach = (orgId: string, body: Record<string, unknown>) => as(pm(orgId)).post('/api/billing/attach-grn').send(body)
const register = async (orgId: string) => (await as(pm(orgId)).get(`/api/billing/register?${OCT}`)).body

describe('POST /api/billing/attach-grn', () => {
  beforeAll(async () => { await connectDB() })

  test('a GRN printing no invoice number attaches to the row, which stops awaiting; reconciles under the PO', async () => {
    const o = await makeOrg()
    const c = await challan(o, 'MBFPO171922', 'MS001267', 10, '2026-10-17T14:00:00+05:30')
    expect((await register(o)).rows[0]).toMatchObject({ invoiceNo: 'MS001267', status: 'awaiting', grnUnits: null })
    await cache(o, H1, { po: 'MBFPO171922', inv: null, qty: 8 })

    const r = await attach(o, { fileHash: H1, challanIds: [String(c._id)] })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, alreadyInMflow: false })

    const reg = await register(o)
    expect(reg.rows).toHaveLength(1)
    expect(reg.rows[0]).toMatchObject({ invoiceNo: 'MS001267', status: 'short', grnUnits: 8, grnValue: 840, dateSource: 'dispatch' })
    expect(reg.undated).toEqual([])
    expect(await GrnParseCache.exists({ orgId: o, fileHash: H1 })).toBeNull()
    const rec = await GrnReceipt.findOne({ orgId: o, 'grns.fileHash': H1 }).lean() as any
    if (rec) expect(rec.grns[0]).toMatchObject({ matchedBy: 'manual' })
  })

  test('a GRN naming another PO / invoice needs confirmation and writes nothing until confirmed', async () => {
    const o = await makeOrg()
    const c = await challan(o, 'MBFPO1', 'MS001267', 10, '2026-10-17T14:00:00+05:30')
    await cache(o, H1, { po: 'MBFPO999', inv: 'MS1300', qty: 10 })

    const first = await attach(o, { fileHash: H1, challanIds: [String(c._id)] })
    expect(first.body).toMatchObject({ needsConfirm: true, printed: { poNumber: 'MBFPO999', invoiceNos: ['MS1300'] }, row: { poNumbers: ['MBFPO1'], invoiceNos: ['MS001267'] } })
    expect(first.body.warnings).toEqual(expect.arrayContaining(['po_mismatch', 'invoice_mismatch']))
    expect(await GrnDocument.countDocuments({ orgId: o })).toBe(0)

    const ok = await attach(o, { fileHash: H1, challanIds: [String(c._id)], confirm: true })
    expect(ok.body).toMatchObject({ ok: true })
    const rows = (await register(o)).rows
    expect(rows).toHaveLength(1)   // joined the dispatch — not a separate GRN-only row
    expect(rows[0]).toMatchObject({ invoiceNo: 'MS001267', status: 'received', grnUnits: 10 })
  })

  test('a GRN already in MFlow is attached, not refused; moving it elsewhere needs a choice', async () => {
    const o = await makeOrg()
    const a = await challan(o, 'PO1', 'MS001270', 5, '2026-10-10T10:00:00+05:30')
    const b = await challan(o, 'PO1', 'MS001271', 5, '2026-10-11T10:00:00+05:30')
    const parsed = normalizeParsedGrn({ client: { name: 'Moksh', gstin: MK }, grnDate: '12/10/2026', lines: [{ clientSku: 'S1', receivedQty: 5, invoiceNo: 'MS9999', unitRate: 100, gstRate: 5 }] })
    const f = await fileGrnDocument({ orgId: o, parsed, fileHash: H2, source: 'inbound_email', uploadedBy: 'x' })
    expect(f.ok).toBe(true)
    expect((await register(o)).rows.filter((r: any) => r.status === 'awaiting')).toHaveLength(2)

    const r1 = await attach(o, { fileHash: H2, challanIds: [String(a._id)], confirm: true })
    expect(r1.body).toMatchObject({ ok: true, alreadyInMflow: true })
    let rows = (await register(o)).rows
    expect(rows.find((r: any) => r.invoiceNo === 'MS001270')).toMatchObject({ status: 'received' })
    expect(rows.find((r: any) => r.invoiceNo === 'MS001271')).toMatchObject({ status: 'awaiting' })

    const r2 = await attach(o, { fileHash: H2, challanIds: [String(b._id)], confirm: true })
    expect(r2.body).toMatchObject({ needsConfirm: true, attachedTo: ['MS001270'] })
    const r3 = await attach(o, { fileHash: H2, challanIds: [String(b._id)], confirm: true, pinMode: 'move' })
    expect(r3.body).toMatchObject({ ok: true })
    rows = (await register(o)).rows
    expect(rows.find((r: any) => r.invoiceNo === 'MS001270')).toMatchObject({ status: 'awaiting' })
    expect(rows.find((r: any) => r.invoiceNo === 'MS001271')).toMatchObject({ status: 'received' })
  })

  test("another org's dispatch is refused; non plant-manager is forbidden", async () => {
    const o = await makeOrg(), other = await makeOrg()
    const c = await challan(other, 'PO1', 'MS1', 5, '2026-10-10T10:00:00+05:30')
    await cache(o, H1, { po: 'PO1', qty: 5 })
    expect((await attach(o, { fileHash: H1, challanIds: [String(c._id)] })).status).toBe(400)
    expect((await as({ roles: ['supervisor'], orgId: o }).post('/api/billing/attach-grn').send({ fileHash: H1, challanIds: [String(c._id)] })).status).toBe(403)
  })

  test('poTotals lists every dispatch of the PO, oldest first', async () => {
    const o = await makeOrg()
    await mongoose.connection.db!.collection('podrafts').insertOne({ orgId: o, status: 'created', poNumber: 'PO7', lines: [{ qty: 20, unitPrice: 100, gstRate: 5 }], createdAt: new Date() })
    const c2 = await challan(o, 'PO7', 'MS2', 5, '2026-10-12T10:00:00+05:30')
    const c1 = await challan(o, 'PO7', 'MS1', 5, '2026-09-20T10:00:00+05:30')   // outside the period, still counted
    const reg = await register(o)
    expect(reg.poTotals.PO7.dispatches.map((d: any) => d.challanId)).toEqual([String(c1._id), String(c2._id)])
    expect(reg.poTotals.PO7.orderedUnits).toBe(20)
  })
})
