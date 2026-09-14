import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import ClientTerms from './models/ClientTerms'
import SystemFlag from './models/SystemFlag'
import { commitGrn } from './services/grnReceipt'

const FC = '29AAGCF0834Q1Z4'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const RANGE = `from=${encodeURIComponent('2026-09-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-10-01T00:00:00+05:30')}`

const challan = (orgId: string, po: string, inv: string | null, units: number, at: string, extra: Record<string, unknown> = {}) => Challan.create({
  orgId, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
  externalInvoiceNo: inv ?? undefined, dispatchedAt: new Date(at),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
  ...extra,
})
const grn = (orgId: string, po: string, hash: string, inv: string | null, qty: number) =>
  commitGrn(orgId, po, FC, { uploadedBy: 'u', fileHash: hash, parsedPoNumber: po, parsedInvoiceNos: inv ? [inv] : [], parsedLines: [{ clientSku: 'S1', receivedQty: qty }] })

describe('GET /api/billing/register', () => {
  beforeAll(async () => { await connectDB() })

  test('one row per invoice with its own GRN value; placeholder rows count; month boundary is IST; test data excluded', async () => {
    const o = await makeOrg()
    await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', shortName: 'FirstClub', channel: 'firstclub' })
    await challan(o, 'PO1', 'MS/0411', 10, '2026-09-02T10:00:00+05:30')
    await challan(o, 'PO1', 'MS/0412', 6, '2026-09-09T10:00:00+05:30')
    await challan(o, 'PO1', null, 4, '2026-09-12T10:00:00+05:30')                       // no invoice no yet
    await challan(o, 'PO9', 'MS/0300', 4, '2026-08-31T23:30:00+05:30')                  // Aug in IST → out
    await challan(o, 'PO8', 'MS/0301', 4, '2026-09-30T23:30:00+05:30')                  // still Sep in IST → in
    await challan(o, 'PO7', 'MS/TEST', 4, '2026-09-05T10:00:00+05:30', { isTest: true }) // excluded
    await grn(o, 'PO1', 'h1', 'MS/0411', 9)
    await grn(o, 'PO1', 'h2', 'MS/0412', 6)

    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(res.status).toBe(200)
    const rows = res.body.rows as any[]
    expect(rows.map(r => r.invoiceNo)).toEqual(['MS/0301', null, 'MS/0412', 'MS/0411'])   // newest first

    const r411 = rows.find(r => r.invoiceNo === 'MS/0411')
    expect(r411).toMatchObject({ invoiceValue: 1050, grnValue: 945, variance: 105, grnStatus: 'short', channel: 'firstclub', customer: 'FirstClub', poNumbers: ['PO1'] })
    expect(rows.find(r => r.invoiceNo === 'MS/0412')).toMatchObject({ invoiceValue: 630, grnValue: 630, variance: 0, grnStatus: 'received' })
    expect(rows.find(r => r.invoiceNo === null)).toMatchObject({ invoiceValue: 420, grnValue: null, grnStatus: 'awaiting' })
    expect(res.body.unallocated).toEqual([])
  })

  test('an unattributable GRN is its own row, and the human can pin it', async () => {
    const o = await makeOrg()
    const c = await challan(o, 'PO1', 'MS/0412', 5, '2026-09-02T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', 'MS/0999', 5)                                              // mismatch

    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(res.body.rows[0]).toMatchObject({ grnValue: null, grnStatus: 'awaiting' })
    const u = res.body.unallocated[0]
    expect(u).toMatchObject({ poNumber: 'PO1', parsedInvoiceNos: ['MS/0999'], note: 'invoice_mismatch', grnValue: 525, channel: null })
    expect(u.candidates.map((x: any) => x.challanId)).toEqual([String(c._id)])

    // assign: pins the GRN, leaves the invoice number alone, resolves the flag
    const a = await as(pm(o)).post('/api/billing/grn-attribution').send({ grnReceiptId: u.grnReceiptId, fileHash: 'h1', challanIds: [String(c._id)] })
    expect(a.status).toBe(200)
    expect((await Challan.findById(c._id).lean() as any).externalInvoiceNo).toBe('MS/0412')
    expect(await SystemFlag.countDocuments({ orgId: o, type: 'grn_invoice_mismatch', status: 'open' })).toBe(0)
    const after = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(after.body.rows[0]).toMatchObject({ grnValue: 525, grnStatus: 'received' })
    expect(after.body.unallocated).toEqual([])
    expect(((await GrnReceipt.findOne({ orgId: o }).lean()) as any).grns[0].matchedBy).toBe('manual')
  })

  test("use_grn_invoice_no overwrites only with a fresh view, and is audited", async () => {
    const o = await makeOrg()
    const c = await challan(o, 'PO1', 'MS/0412', 5, '2026-09-02T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', 'MS/0999', 5)
    const receipt = await GrnReceipt.findOne({ orgId: o }).lean() as any
    const body = (invoiceNo: string, expectedInvoiceNo: string | null) => ({ grnReceiptId: String(receipt._id), fileHash: 'h1', challanIds: [String(c._id)], useGrnInvoiceNo: { challanId: String(c._id), invoiceNo, expectedInvoiceNo } })

    expect((await as(pm(o)).post('/api/billing/grn-attribution').send(body('MS/0999', 'MS/0000'))).status).toBe(409)
    expect((await as(pm(o)).post('/api/billing/grn-attribution').send(body('MS/7777', 'MS/0412'))).status).toBe(400)   // not printed on the GRN
    const ok = await as(pm(o)).post('/api/billing/grn-attribution').send(body('MS/0999', 'MS/0412'))
    expect(ok.status).toBe(200)
    const after = await Challan.findById(c._id).lean() as any
    expect(after).toMatchObject({ externalInvoiceNo: 'MS/0999', invoiceNoSource: 'grn', invoiceNoSetBy: 'pm-1' })
  })

  test('guards: plant_manager only, bad range, challan must be on the GRN\'s PO, org isolation', async () => {
    const o = await makeOrg()
    const other = await makeOrg()
    for (const role of ['ops_manager', 'supervisor', 'accountant']) {
      expect((await as({ roles: [role], orgId: o }).get(`/api/billing/register?${RANGE}`)).status).toBe(403)
      expect((await as({ roles: [role], orgId: o }).post('/api/billing/grn-attribution').send({})).status).toBe(403)
    }
    expect((await as(pm(o)).get('/api/billing/register?from=x&to=y')).status).toBe(400)

    await challan(o, 'PO1', 'MS/1', 5, '2026-09-02T10:00:00+05:30')
    const elsewhere = await challan(o, 'PO2', 'MS/2', 5, '2026-09-02T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', 'MS/9', 5)
    const receipt = await GrnReceipt.findOne({ orgId: o, poNumber: 'PO1' }).lean() as any
    const body = { grnReceiptId: String(receipt._id), fileHash: 'h1', challanIds: [String(elsewhere._id)] }
    expect((await as(pm(o)).post('/api/billing/grn-attribution').send(body)).status).toBe(400)
    expect((await as(pm(other)).post('/api/billing/grn-attribution').send(body)).status).toBe(404)
    expect((await as(pm(other)).get(`/api/billing/register?${RANGE}`)).body.rows).toEqual([])
  })
})

describe('PUT /api/client-terms channel', () => {
  beforeAll(async () => { await connectDB() })
  test('accepts the three channels and clearing; rejects anything else', async () => {
    const o = await makeOrg()
    const mgr = { roles: ['plant_manager'], orgId: o }
    expect((await as(mgr).put('/api/client-terms').send({ clientGstin: FC, channel: 'blinkit' })).status).toBe(200)
    expect((await ClientTerms.findOne({ orgId: o, clientGstin: FC }).lean() as any).channel).toBe('blinkit')
    expect((await as(mgr).put('/api/client-terms').send({ clientGstin: FC, channel: 'amazon' })).status).toBe(400)
    expect((await as(mgr).put('/api/client-terms').send({ clientGstin: FC, channel: null })).status).toBe(200)
    expect((await ClientTerms.findOne({ orgId: o, clientGstin: FC }).lean() as any).channel).toBeNull()
  })
})

describe('register: a GRN receipting two dispatches (Noice shape)', () => {
  beforeAll(async () => { await connectDB() })
  test('its received qty is split across both invoice rows', async () => {
    const o = await makeOrg()
    const mk = (inv: string, sku: string, units: number, at: string) => Challan.create({
      orgId: o, clientGstin: FC, clientName: 'Moksh', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
      externalInvoiceNo: inv, dispatchedAt: new Date(at),
      lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: sku, dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
    })
    await mk('MS/1', 'A', 10, '2026-09-02T10:00:00+05:30')
    await mk('MS/2', 'B', 4, '2026-09-03T10:00:00+05:30')
    await commitGrn(o, 'PO1', FC, { uploadedBy: 'u', fileHash: 'h1', parsedPoNumber: 'PO1', parsedInvoiceNos: ['MS/1', 'MS/2'],
      parsedLines: [{ clientSku: 'A', receivedQty: 10 }, { clientSku: 'B', receivedQty: 3 }] })
    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    const by = (inv: string) => res.body.rows.find((r: any) => r.invoiceNo === inv)
    expect(by('MS/1')).toMatchObject({ grnValue: 1050, grnStatus: 'received' })
    expect(by('MS/2')).toMatchObject({ grnValue: 315, grnStatus: 'short', variance: 105 })
  })
})
