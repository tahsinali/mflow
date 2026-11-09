import { describe, test, expect, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import ClientTerms from './models/ClientTerms'
import SystemFlag from './models/SystemFlag'
import { commitGrn } from './services/grnReceipt'
import GrnDocument from './models/GrnDocument'
import PoDraft from './models/PoDraft'
import Invoice from './models/Invoice'
import { fileGrnDocument } from './services/grnDocument'
import { normalizeParsedGrn } from './services/grnParse'

const FC = '29AAGCF0834Q1Z4'
const pm = (orgId: string) => ({ roles: ['plant_manager'], orgId, uid: 'pm-1' })
const RANGE = `from=${encodeURIComponent('2026-09-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-10-01T00:00:00+05:30')}`
const OCT = `from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`
const NOV = `from=${encodeURIComponent('2026-11-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-12-01T00:00:00+05:30')}`

const challan = (orgId: string, po: string, inv: string | null, units: number, at: string, extra: Record<string, unknown> = {}) => Challan.create({
  orgId, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', poNumbers: [po], status: 'dispatched', gstMode: 'inter', createdBy: 's',
  externalInvoiceNo: inv ?? undefined, dispatchedAt: new Date(at),
  lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
  ...extra,
})
const grn = (orgId: string, po: string, hash: string, inv: string | null, qty: number) =>
  commitGrn(orgId, po, FC, { uploadedBy: 'u', fileHash: hash, parsedPoNumber: po, parsedInvoiceNos: inv ? [inv] : [], parsedLines: [{ clientSku: 'S1', receivedQty: qty }] })

// A GRN line as the parser emits it: ex-GST ₹100, 5% GST, printed day-first.
const line = (invoiceNo: string, invoiceDate: string | null, qty: number): Record<string, unknown> =>
  ({ clientSku: 'S1', receivedQty: qty, invoiceNo, invoiceDate, unitRate: 100, gstRate: 5 })
// File a GRN straight into the billing source of truth (GrnDocument), via the same normaliser the parsers use.
const doc = async (orgId: string, hash: string, raw: { poNumber?: string; grnDate?: string; lines: Record<string, unknown>[] }) => {
  const parsed = normalizeParsedGrn({ ...raw, client: { name: 'Firstclub', gstin: FC } })
  const r = await fileGrnDocument({ orgId, parsed, fileHash: hash, source: 'upload', uploadedBy: 'u', poNumber: raw.poNumber && !raw.poNumber.includes('NOT') && raw.poNumber !== '13579' ? raw.poNumber : null })
  if (!r.ok) throw new Error(r.error)
  return r.id
}

describe('GET /api/billing/register (GRN is the source of truth)', () => {
  beforeAll(async () => { await connectDB() })

  test('GRN rows count with no PO or dispatch; merge by invoice no; awaiting rows; IST month; test data excluded', async () => {
    const o = await makeOrg()
    await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', shortName: 'FirstClub', channel: 'firstclub' })
    await challan(o, 'PO1', 'MS/0411', 10, '2026-09-02T10:00:00+05:30')
    await challan(o, 'PO1', 'MS/0412', 6, '2026-09-09T10:00:00+05:30')                  // no GRN → awaiting
    await challan(o, 'PO9', 'MS/0300', 4, '2026-08-31T23:30:00+05:30')                  // Aug in IST → out
    await challan(o, 'PO8', 'MS/0301', 4, '2026-09-30T23:30:00+05:30')                  // still Sep in IST → in
    await challan(o, 'PO7', 'MS/TEST', 4, '2026-09-05T10:00:00+05:30', { isTest: true }) // excluded
    await doc(o, 'h1', { poNumber: 'PO1', lines: [line('MS0411', '02/09/2026', 9)] })   // short against MS/0411
    await doc(o, 'h2', { poNumber: 'PO-NOT-IN-MFLOW', lines: [line('MS/0500', '15/09/2026', 2)] })   // no PO, no dispatch

    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(res.status).toBe(200)
    const rows = res.body.rows as any[]
    expect(rows.map(r => r.invoiceNo)).toEqual(['MS/0301', 'MS/0500', 'MS/0412', 'MS/0411'])   // newest first
    expect(rows.find(r => r.invoiceNo === 'MS/0411')).toMatchObject({
      date: '2026-09-02', dateSource: 'invoice', invoiceValue: 1050, grnValue: 945, variance: 105, status: 'short',
      channel: 'firstclub', customer: 'FirstClub', poNumbers: ['PO1'],
    })
    expect(rows.find(r => r.invoiceNo === 'MS/0412')).toMatchObject({ invoiceValue: 630, grnValue: null, status: 'awaiting', dateSource: 'dispatch' })
    expect(rows.find(r => r.invoiceNo === 'MS/0500')).toMatchObject({ invoiceValue: null, grnValue: 210, status: 'no_po', challanIds: [], poNumbers: ['PO-NOT-IN-MFLOW'] })
    expect(res.body.undated).toEqual([])
  })

  test('a GRN covering two invoices splits by line into two rows, each in its own invoice-date period', async () => {
    const o = await makeOrg()
    await doc(o, 'h1', { lines: [line('MS/1', '30/09/2026', 1), line('MS/2', '01/10/2026', 2)] })
    const sep = (await as(pm(o)).get(`/api/billing/register?${RANGE}`)).body.rows
    expect(sep.map((r: any) => [r.invoiceNo, r.grnValue])).toEqual([['MS/1', 105]])
    const oct = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows
    expect(oct.map((r: any) => [r.invoiceNo, r.grnValue])).toEqual([['MS/2', 210]])
  })

  test('the invoice decides the month, not a later GRN: MFlow invoice → dispatch → GRN date', async () => {
    const o = await makeOrg()
    const invoiced = async (inv: string, at: string) => {
      const c = await challan(o, `PO-${inv}`, inv, 5, at)
      await Invoice.collection.insertOne({ orgId: o, invoiceNo: inv, invoiceDate: new Date(at), challanId: c._id })
    }
    // Invoiced October, GRN prints no invoice date and arrives in November (MS001351).
    await invoiced('MS/0901', '2026-10-27T15:35:00+05:30')
    await doc(o, 'a', { grnDate: '07/11/2026', lines: [line('MS/0901', null, 5)] })
    // Invoiced 31 Oct, the client prints the GRN date as the invoice date.
    await invoiced('MS/0902', '2026-10-31T20:00:00+05:30')
    await doc(o, 'b', { grnDate: '01/11/2026', lines: [line('MS/0902', '01/11/2026', 5)] })
    // A real dispatch with no MFlow invoice still beats the GRN date.
    await challan(o, 'PO-C', 'MS/0903', 5, '2026-10-30T10:00:00+05:30')
    await doc(o, 'c', { grnDate: '02/11/2026', lines: [line('MS/0903', null, 5)] })

    const oct = (await as(pm(o)).get(`/api/billing/register?${OCT}`)).body.rows as any[]
    expect(oct.map(r => [r.invoiceNo, r.date, r.dateSource])).toEqual([
      ['MS/0902', '2026-10-31', 'invoice'], ['MS/0903', '2026-10-30', 'dispatch'], ['MS/0901', '2026-10-27', 'invoice'],
    ])
    expect(oct.find(r => r.invoiceNo === 'MS/0901')).toMatchObject({ grnValue: 525, invoiceValue: 525 })
    expect((await as(pm(o)).get(`/api/billing/register?${NOV}`)).body.rows).toEqual([])
  })

  test('no invoice date → GRN date; neither → undated list (out of totals) until a human dates it', async () => {
    const o = await makeOrg()
    await doc(o, 'h1', { grnDate: '05-09-2026', lines: [line('MS/1', null, 1)] })
    await doc(o, 'h2', { lines: [line('MS/2', null, 3)] })
    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(res.body.rows.map((r: any) => [r.invoiceNo, r.date, r.dateSource])).toEqual([['MS/1', '2026-09-05', 'grn']])
    expect(res.body.undated).toHaveLength(1)
    const u = res.body.undated[0]
    expect(u).toMatchObject({ invoiceNo: 'MS/2', qty: 3, value: 315, lineIdx: 0 })

    expect((await as(pm(o)).post('/api/billing/grn-line-date').send({ grnDocId: u.grnDocId, lineIdx: 0, date: '2026-13-01' })).status).toBe(400)
    expect((await as(pm(o)).post('/api/billing/grn-line-date').send({ grnDocId: u.grnDocId, lineIdx: 0, date: '2026-09-20' })).status).toBe(200)
    expect((await as(pm(o)).post('/api/billing/grn-line-date').send({ grnDocId: u.grnDocId, lineIdx: 0, date: '2026-09-21' })).status).toBe(409)
    const after = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    expect(after.body.undated).toEqual([])
    expect(after.body.rows.find((r: any) => r.invoiceNo === 'MS/2')).toMatchObject({ date: '2026-09-20', grnValue: 315 })
    expect((await GrnDocument.findById(u.grnDocId).lean() as any).lines[0].dateSetBy).toBe('pm-1')
  })

  test('PO ingested but nothing dispatched → no_dispatch; misread line is marked, still counted; unpriced lines counted as 0', async () => {
    const o = await makeOrg()
    await PoDraft.create({ orgId: o, poNumber: 'PO-13579-BLR', clientName: 'FC', clientGstin: FC, createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-09-10'),
      sourcePos: [{ poNumber: 'PO-13579-BLR', clientGstin: FC, lines: [{ clientSku: 'S1', qty: 5 }] }] })
    await doc(o, 'h1', { poNumber: '13579', lines: [
      { ...line('MS/7', '10/09/2026', 2), lineAmount: 999 },                          // 999 printed vs 210 computed
      { clientSku: 'S2', receivedQty: 1, invoiceNo: 'MS/7', invoiceDate: '10/09/2026' }, // no rate anywhere
      { clientSku: 'S3', receivedQty: 0, invoiceNo: 'MS/7', invoiceDate: '10/09/2026' }, // not delivered: ₹0, not unpriced
    ] })
    // A GRN filed before 0-unit lines were stored as ₹0 holds null there — still not 'unpriced'.
    await GrnDocument.updateOne({ orgId: o, 'lines.clientSku': 'S3' }, { $set: { 'lines.$.value': null } })
    const r = (await as(pm(o)).get(`/api/billing/register?${RANGE}`)).body.rows[0]
    // The printed total is the GRN's own figure, so it is the value; the disagreement is only marked.
    expect(r).toMatchObject({ invoiceNo: 'MS/7', status: 'no_dispatch', grnValue: 999, amountMismatch: true, unpricedLines: 1 })
  })

  test('an undated GRN (Hyperpure Excel shape) pinned by qty to a pending-number dispatch is dated by that dispatch', async () => {
    const o = await makeOrg()
    await challan(o, 'PO1', null, 5, '2026-09-12T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', null, 5)                                                    // qty-fit pins it
    expect(((await GrnReceipt.findOne({ orgId: o }).lean()) as any).grns[0].matchedBy).toBe('qty_fit')
    await doc(o, 'h1', { poNumber: 'PO1', lines: [{ clientSku: 'S1', receivedQty: 5, lineAmount: 525 }] })
    const res = (await as(pm(o)).get(`/api/billing/register?${RANGE}`)).body
    expect(res.undated).toEqual([])
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0]).toMatchObject({ invoiceNo: null, date: '2026-09-12', dateSource: 'dispatch', invoiceValue: 525, grnValue: 525, status: 'received', matchedByQty: true })
  })

  test('a GRN citing an invoice no dispatch carries can be pinned, and then joins that invoice', async () => {
    const o = await makeOrg()
    const c = await challan(o, 'PO1', 'MS/0412', 5, '2026-09-02T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', 'MS/0999', 5)
    await doc(o, 'h1', { poNumber: 'PO1', lines: [line('MS/0999', '02/09/2026', 5)] })

    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    const loose = res.body.rows.find((r: any) => r.invoiceNo === 'MS/0999')
    expect(loose).toMatchObject({ status: 'no_dispatch', grnValue: 525 })
    expect(loose.pin.candidates.map((x: any) => x.challanId)).toEqual([String(c._id)])
    expect(res.body.rows.find((r: any) => r.invoiceNo === 'MS/0412')).toMatchObject({ status: 'awaiting' })

    const a = await as(pm(o)).post('/api/billing/grn-attribution').send({ grnReceiptId: loose.pin.grnReceiptId, fileHash: 'h1', challanIds: [String(c._id)] })
    expect(a.status).toBe(200)
    expect((await Challan.findById(c._id).lean() as any).externalInvoiceNo).toBe('MS/0412')
    expect(await SystemFlag.countDocuments({ orgId: o, type: 'grn_invoice_mismatch', status: 'open' })).toBe(0)
    const after = (await as(pm(o)).get(`/api/billing/register?${RANGE}`)).body.rows
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ invoiceNo: 'MS/0412', invoiceValue: 525, grnValue: 525, status: 'received', challanIds: [String(c._id)] })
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

  test('guards: plant_manager changes it (accountant views), bad range, challan must be on the GRN\'s PO, org isolation', async () => {
    const o = await makeOrg()
    const other = await makeOrg()
    for (const role of ['ops_manager', 'supervisor', 'accountant']) {
      expect((await as({ roles: [role], orgId: o }).get(`/api/billing/register?${RANGE}`)).status).toBe(role === 'accountant' ? 200 : 403)
      expect((await as({ roles: [role], orgId: o }).post('/api/billing/grn-attribution').send({})).status).toBe(403)
      expect((await as({ roles: [role], orgId: o }).post('/api/billing/grn-line-date').send({})).status).toBe(403)
    }
    expect((await as(pm(o)).get('/api/billing/register?from=x&to=y')).status).toBe(400)

    await challan(o, 'PO1', 'MS/1', 5, '2026-09-02T10:00:00+05:30')
    const elsewhere = await challan(o, 'PO2', 'MS/2', 5, '2026-09-02T10:00:00+05:30')
    await grn(o, 'PO1', 'h1', 'MS/9', 5)
    const d = await doc(o, 'h9', { lines: [line('MS/3', null, 1)] })
    const receipt = await GrnReceipt.findOne({ orgId: o, poNumber: 'PO1' }).lean() as any
    const body = { grnReceiptId: String(receipt._id), fileHash: 'h1', challanIds: [String(elsewhere._id)] }
    expect((await as(pm(o)).post('/api/billing/grn-attribution').send(body)).status).toBe(400)
    expect((await as(pm(other)).post('/api/billing/grn-attribution').send(body)).status).toBe(404)
    expect((await as(pm(other)).post('/api/billing/grn-line-date').send({ grnDocId: d, lineIdx: 0, date: '2026-09-02' })).status).toBe(409)
    const iso = (await as(pm(other)).get(`/api/billing/register?${RANGE}`)).body
    expect(iso.rows).toEqual([])
    expect(iso.undated).toEqual([])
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
  test('each GRN line joins the invoice it names', async () => {
    const o = await makeOrg()
    const mk = (inv: string, sku: string, units: number, at: string) => Challan.create({
      orgId: o, clientGstin: FC, clientName: 'Moksh', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
      externalInvoiceNo: inv, dispatchedAt: new Date(at),
      lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: sku, dispatchedUnits: units, unitSellPrice: 100, gstRate: 5 }],
    })
    await mk('MS/1', 'A', 10, '2026-09-02T10:00:00+05:30')
    await mk('MS/2', 'B', 4, '2026-09-03T10:00:00+05:30')
    await doc(o, 'h1', { poNumber: 'PO1', lines: [
      { ...line('MS/1', '02/09/2026', 10), clientSku: 'A' },
      { ...line('MS/2', '03/09/2026', 3), clientSku: 'B' },
    ] })
    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    const by = (inv: string) => res.body.rows.find((r: any) => r.invoiceNo === inv)
    expect(by('MS/1')).toMatchObject({ grnValue: 1050, status: 'received' })
    expect(by('MS/2')).toMatchObject({ grnValue: 315, status: 'short', variance: 105 })
  })

  // Ordered ₹ is the WHOLE PO's value (GST-inclusive, live sourcePos), repeated on every invoice of that PO;
  // orderedPos carries the per-PO parts so the page's total can count each PO once.
  test('orderedValue is the whole PO value on each of its invoices; discarded drafts ignored; unknown PO → null', async () => {
    const o = await makeOrg()
    await PoDraft.create({ orgId: o, clientName: 'Firstclub', status: 'discarded', createdBy: 's', poNumber: 'PO1', lines: [{ clientSku: 'S1', qty: 999, unitPrice: 100, gstRate: 5 }] })
    await PoDraft.create({ orgId: o, clientName: 'Firstclub', status: 'created', createdBy: 's', poNumber: 'RUN-1', lines: [],
      sourcePos: [{ poNumber: 'PO1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }, { clientSku: 'S2', qty: 1, unitPrice: null }] }] })
    await challan(o, 'PO1', 'MS/0411', 10, '2026-09-02T10:00:00+05:30')
    await challan(o, 'PO1', 'MS/0412', 6, '2026-09-09T10:00:00+05:30')
    await challan(o, 'PO-UNKNOWN', 'MS/0413', 1, '2026-09-10T10:00:00+05:30')
    const rows = (await as(pm(o)).get(`/api/billing/register?${RANGE}`)).body.rows as any[]
    const by = (inv: string) => rows.find(r => r.invoiceNo === inv)
    expect(by('MS/0411')).toMatchObject({ orderedValue: 2100, orderedPos: [{ poNumber: 'PO1', value: 2100 }], invoiceValue: 1050 })
    expect(by('MS/0412')).toMatchObject({ orderedValue: 2100 })
    expect(by('MS/0413')).toMatchObject({ orderedValue: null, orderedPos: [] })
  })

  // poTotals.grnToDate is LIFETIME: a GRN filed against the PO counts even when its invoice is outside the period.
  test('poTotals: ordered + lifetime GRN-to-date per PO, independent of the period', async () => {
    const o = await makeOrg()
    await PoDraft.create({ orgId: o, clientName: 'Firstclub', status: 'created', createdBy: 's', poNumber: 'PO1', lines: [],
      sourcePos: [{ poNumber: 'PO1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
    await challan(o, 'PO1', 'MS/0411', 10, '2026-09-02T10:00:00+05:30')
    await doc(o, 'h1', { poNumber: 'PO1', lines: [line('MS0411', '02/09/2026', 10)] })   // Sep
    await doc(o, 'h2', { poNumber: 'PO1', lines: [line('MS/0499', '03/10/2026', 4)] })   // Oct — outside the Sep window
    const res = await as(pm(o)).get(`/api/billing/register?${RANGE}`)
    // No GrnReceipt on PO1, so no fill rate — absent, not 0%.
    expect(res.body.poTotals).toEqual({ PO1: { ordered: 2100, grnToDate: 1470, orderedUnits: 20, receivedUnits: null, fillRate: null, dispatches: [expect.objectContaining({ dispatchedAt: '2026-09-02T04:30:00.000Z' })] } })
  })
})
