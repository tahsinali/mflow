import { test, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { connectDB } from './db'
import { createApp } from './app'
import Organization from './models/Organization'
import Challan from './models/Challan'
import CreditNote from './models/CreditNote'
import AccountEntry from './models/AccountEntry'
import GrnReceipt from './models/GrnReceipt'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import SystemFlag from './models/SystemFlag'
import { placeOfSupply, istDayStart, buildSchedule } from './services/creditNoteExport'
import { reconcileReceivableCreditForPo, upsertReceivableForCreditNote } from './services/accountEntries'
import { creditDeadline, deadlineLevel, unexportedLevel, creditNoteSweep } from './services/creditNoteSweep'
import { debitNoteParkReason } from './services/inboundDebitNote'
import { normalizeParsedDebitNote } from './services/debitNoteParse'
import * as emailModule from './services/email'

const app = createApp()
const tok = (roles: string[]) => 'Bearer ' + Buffer.from(JSON.stringify({ uid: 'u1', roles, orgId: 'A', displayName: 'Tester' })).toString('base64')
const MOKSH = '29AAPCM0407K1Z7'

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue(['acc@millstory.in'])
})

// An issued credit note, as confirm would have written it (snapshot fields only — the PDF renders from these).
let seq = 0
async function issued(o: { date: string; status?: 'confirmed' | 'exported'; poNo?: string; total?: number; invoiceDate?: string } = { date: '2026-10-06T09:00:00Z' }) {
  seq++
  const total = o.total ?? 1504.16
  return CreditNote.create({
    orgId: 'A', clientGstin: MOKSH, clientName: 'Moksh', status: o.status ?? 'confirmed',
    creditNoteNo: `CN/26-27/${String(seq).padStart(4, '0')}`, creditNoteDate: new Date(o.date), confirmedAt: new Date(o.date),
    invoiceNo: 'MS1150', invoiceDate: new Date(o.invoiceDate ?? '2026-09-28T06:00:00Z'), gstMode: 'intra',
    seller: { legalName: 'Rainier Foods and Health Private Limited', gstin: '29AANCR7941R1Z5', address: 'Nanda Warehouse\n178/2, Vemana Road' },
    party: { name: 'Moksh Enterprises Private Limited', gstin: MOKSH, address: 'Bengaluru' },
    lines: [{ productLabel: 'Sharbati 5kg', hsn: '11010000', units: 4, rate: 253.37143, gstRate: 5, taxable: 1013.49, cgst: 25.33, sgst: 25.33 }],
    totals: { taxable: 1432.54, cgst: 35.81, sgst: 35.81, igst: 0, total },
    debitNote: { number: `BLR-DN${seq}`, date: new Date('2026-10-05T00:00:00Z'), poNo: o.poNo ?? 'BLRPO150917', appliedBills: [{ invoiceNo: 'MS1165', amount: total }] },
  })
}

// ---- slice 3: export -----------------------------------------------------------------------------------

test('placeOfSupply + istDayStart + schedule shape', () => {
  expect(placeOfSupply(MOKSH)).toBe('29-Karnataka')
  expect(istDayStart('2026-10-01')?.toISOString()).toBe('2026-09-30T18:30:00.000Z')
  expect(istDayStart('2026-02-30')).toBeNull()
  const csv = buildSchedule([{ creditNoteNo: 'CN/26-27/0001', creditNoteDate: '2026-10-06T20:00:00Z', party: { gstin: MOKSH, name: 'Moksh' }, invoiceNo: 'MS1150', invoiceDate: '2026-09-28T06:00:00Z',
    totals: { taxable: 1432.54, cgst: 35.81, sgst: 35.81, igst: 0, total: 1504.16 }, lines: [{ gstRate: 5 }], debitNote: { number: 'BLR-DN862517', date: '2026-10-05T00:00:00Z', poNo: 'BLRPO150917' } }]).split('\n')
  expect(csv[0].split(',').slice(0, 5)).toEqual(['Recipient GSTIN', 'Recipient name', 'Credit note no', 'Credit note date', 'Note type'])
  // 20:00 UTC on 6 Oct is 01:30 IST on 7 Oct — the credit note is dated in IST.
  expect(csv[1]).toBe(`${MOKSH},Moksh,CN/26-27/0001,07-10-2026,C,29-Karnataka,N,Regular B2B,1504.16,5,1432.54,0,35.81,35.81,0,MS1150,28-09-2026,BLR-DN862517,05-10-2026,BLRPO150917,CN-CN_26-27_0001.pdf`)
})

test('export: zip of exactly the selected set; first export freezes; re-export is byte-identical and only counts', async () => {
  await connectDB(); await CreditNote.deleteMany({})
  const a = await issued({ date: '2026-09-10T06:00:00Z' }), b = await issued({ date: '2026-09-20T06:00:00Z' }), oct = await issued({ date: '2026-10-02T06:00:00Z' })
  const body = { from: '2026-09-01', to: '2026-09-30', ids: [String(a._id), String(b._id)] }
  const r1 = await request(app).post('/api/credit-notes/export').set('Authorization', tok(['accountant'])).send(body).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))) })
  expect(r1.status).toBe(200)
  expect(r1.headers['content-disposition']).toContain('credit-notes_2026-09-01_to_2026-09-30.zip')
  const zip: Buffer = r1.body
  expect(zip.subarray(0, 2).toString()).toBe('PK')
  for (const name of [`CN-CN_26-27_${String(seq - 2).padStart(4, '0')}.pdf`, `CN-CN_26-27_${String(seq - 1).padStart(4, '0')}.pdf`, 'credit-note-schedule_2026-09-01_to_2026-09-30.csv']) expect(zip.includes(name)).toBe(true)
  expect(zip.includes(`CN-CN_26-27_${String(seq).padStart(4, '0')}.pdf`)).toBe(false)   // October one not in it

  const after = await CreditNote.findById(a._id).lean() as any
  expect(after).toMatchObject({ status: 'exported', exportCount: 1, firstExportedBy: 'u1' })
  const firstAt = after.firstExportedAt

  const r2 = await request(app).post('/api/credit-notes/export').set('Authorization', tok(['plant_manager'])).send(body).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))) })
  expect((r2.body as Buffer).equals(zip)).toBe(true)
  expect(await CreditNote.findById(a._id).lean()).toMatchObject({ exportCount: 2, firstExportedAt: firstAt })
  expect(await CreditNote.findById(oct._id).lean()).toMatchObject({ status: 'confirmed', exportCount: 0, firstExportedAt: null })
})

test('export refuses a selection that strays outside the range, and non-D18 roles', async () => {
  await connectDB(); await CreditNote.deleteMany({})
  const sep = await issued({ date: '2026-09-10T06:00:00Z' }), oct = await issued({ date: '2026-10-02T06:00:00Z' })
  const send = (roles: string[], ids: string[]) => request(app).post('/api/credit-notes/export').set('Authorization', tok(roles)).send({ from: '2026-09-01', to: '2026-09-30', ids })
  expect((await send(['ops_manager'], [String(sep._id), String(oct._id)])).status).toBe(409)
  expect((await send(['ops_manager'], [])).status).toBe(400)
  expect((await send(['supervisor'], [String(sep._id)])).status).toBe(403)
  expect(await CreditNote.countDocuments({ firstExportedAt: { $ne: null } })).toBe(0)   // a refusal freezes nothing
})

test('counts report issued-but-never-exported (D16)', async () => {
  await connectDB(); await CreditNote.deleteMany({})
  await issued(); await issued(); await issued({ date: '2026-10-06T09:00:00Z', status: 'exported' })
  const r = await request(app).get('/api/credit-notes/counts').set('Authorization', tok(['ops_manager']))
  expect(r.body).toMatchObject({ neverExported: 2, toConfirm: 0 })
})

// ---- slice 4: AR ---------------------------------------------------------------------------------------

test('an issued credit note books a negative receivable against the bill their deduction landed on (D7)', async () => {
  await connectDB(); await Promise.all([CreditNote.deleteMany({}), AccountEntry.deleteMany({})])
  const cn = await issued()
  await upsertReceivableForCreditNote('A', cn.toObject())
  const e = await AccountEntry.findOne({ orgId: 'A', 'source.kind': 'credit_note' }).lean() as any
  expect(e).toMatchObject({ type: 'receivable', amount: -1504.16, status: 'open', dueDate: null, appliesTo: { invoiceNo: 'MS1165' }, source: { ref: cn.creditNoteNo } })
  expect(e.note).toContain('against invoice MS1150')
  // Idempotent, and a human's "applied" is never reopened.
  await AccountEntry.updateOne({ _id: e._id }, { $set: { status: 'settled' } })
  await upsertReceivableForCreditNote('A', cn.toObject())
  expect(await AccountEntry.countDocuments({ 'source.kind': 'credit_note' })).toBe(1)
  expect((await AccountEntry.findById(e._id).lean() as any).status).toBe('settled')
})

// The test-ar-grn-credit setup: PO1 closed, 20 × ₹100 + 5% = ₹2,100 dispatched, GRN acknowledged ₹1,800 → ₹300 gap.
async function closedShortPo() {
  await Promise.all([Challan.deleteMany({}), PoCloseout.deleteMany({}), ProductionJob.deleteMany({}), GrnReceipt.deleteMany({}), AccountEntry.deleteMany({}), CreditNote.deleteMany({})])
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 20, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO1', clientGstin: MOKSH, status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: MOKSH, units: 20 }] })
  await Challan.create({ orgId: 'A', clientGstin: MOKSH, clientName: 'Moksh', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await PoCloseout.create({ orgId: 'A', poNumber: 'PO1', clientGstin: MOKSH, closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 20, orderedValue: 2100, dispatchedUnits: 20, dispatchedValue: 2100, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  await GrnReceipt.create({ orgId: 'A', poNumber: 'PO1', clientGstin: MOKSH, grns: [{ uploadedAt: new Date(), uploadedBy: 's', fileHash: 'h' }], reconciliation: { totalReceivedValue: 1800 } })
}
const grnCredit = () => AccountEntry.findOne({ orgId: 'A', 'source.kind': 'grn_credit' }).lean() as any

test('grn_credit keeps only what issued credit notes do not already cover — one shortfall is never credited twice', async () => {
  await connectDB(); await closedShortPo()
  await reconcileReceivableCreditForPo('A', 'PO1', MOKSH)
  expect((await grnCredit()).amount).toBe(-300)

  const part = await issued({ date: '2026-10-06T09:00:00Z', poNo: 'PO1', total: 200 })
  await upsertReceivableForCreditNote('A', part.toObject())   // re-derives grn_credit for PO1
  expect(await grnCredit()).toMatchObject({ amount: -100, status: 'open' })

  const rest = await issued({ date: '2026-10-06T09:00:00Z', poNo: 'PO1', total: 99.6 })   // their figures, ~40p short of our estimate
  await upsertReceivableForCreditNote('A', rest.toObject())
  expect(await grnCredit()).toMatchObject({ amount: 0, status: 'cancelled' })   // sub-₹1 remainder is rounding, not a gap
  const net = (await AccountEntry.find({ orgId: 'A', status: 'open' }).lean() as any[]).reduce((s, e) => s + e.amount, 0)
  expect(Math.round(net * 100) / 100).toBe(-299.6)   // exactly the credit notes, nothing on top
})

// ---- slice 5: aging --------------------------------------------------------------------------------------

test('creditDeadline: 30 Nov after the FY of supply ends (IST)', () => {
  expect(creditDeadline(new Date('2026-08-20T06:00:00Z')).toISOString()).toBe('2027-11-30T18:30:00.000Z')   // Aug 2026 → 30 Nov 2027 (spec §7)
  expect(creditDeadline(new Date('2027-03-31T12:00:00Z')).toISOString()).toBe('2027-11-30T18:30:00.000Z')   // 31 Mar 17:30 IST, still FY 26-27
  expect(creditDeadline(new Date('2027-03-31T19:00:00Z')).toISOString()).toBe('2028-11-30T18:30:00.000Z')   // 1 Apr 00:30 IST → FY 27-28
})

test('deadlineLevel + unexportedLevel', () => {
  const dl = creditDeadline(new Date('2026-08-20T06:00:00Z'))
  expect(deadlineLevel(dl, new Date('2027-08-01T06:00:00Z'))).toBeNull()
  expect(deadlineLevel(dl, new Date('2027-10-15T06:00:00Z'))).toMatchObject({ severity: 'warning' })
  expect(deadlineLevel(dl, new Date('2027-11-30T06:00:00Z'))).toEqual({ severity: 'critical', daysLeft: 0 })
  expect(deadlineLevel(dl, new Date('2027-12-01T06:00:00Z'))).toEqual({ severity: 'critical', daysLeft: -1 })

  const oct = new Date('2026-10-06T09:00:00Z')
  expect(unexportedLevel(oct, new Date('2026-10-31T09:00:00Z'))).toBeNull()                  // month not over
  expect(unexportedLevel(oct, new Date('2026-11-05T09:00:00Z'))).toEqual({ severity: 'warning', period: 'Oct 2026', due: '11 Nov 2026' })
  expect(unexportedLevel(oct, new Date('2026-11-12T09:00:00Z'))?.severity).toBe('critical')  // GSTR-1 due date passed
  expect(unexportedLevel(new Date('2026-12-10T09:00:00Z'), new Date('2027-01-05T09:00:00Z'))?.due).toBe('11 Jan 2027')
})

test('sweep: raises once, escalates with an email, resolves when the row moves on; heals a missing AR credit', async () => {
  await connectDB(); await Promise.all([CreditNote.deleteMany({}), SystemFlag.deleteMany({}), AccountEntry.deleteMany({}), Organization.deleteMany({}), Challan.deleteMany({})])
  await Organization.create({ name: 'A', slug: 'A' })
  const waiting = await CreditNote.create({ orgId: 'A', clientGstin: MOKSH, clientName: 'Moksh', status: 'awaiting_confirmation', debitNote: { number: 'BLR-DN1', date: new Date('2026-10-05T00:00:00Z'), poNo: 'P9', total: 900 } })
  await CreditNote.collection.updateOne({ _id: waiting._id }, { $set: { createdAt: new Date('2026-10-01T06:00:00Z') } })
  const cn = await issued({ date: '2026-10-06T09:00:00Z' })   // no AR entry yet — as if confirm's AR write failed

  const r1 = await creditNoteSweep('A', new Date('2026-11-05T06:00:00Z'))
  expect(r1.arHealed).toBe(1)
  expect(await AccountEntry.countDocuments({ 'source.kind': 'credit_note' })).toBe(1)
  const flags = async () => (await SystemFlag.find({ orgId: 'A', status: { $ne: 'resolved' } }).lean() as any[]).map(f => `${f.type}:${f.severity}`).sort()
  expect(await flags()).toEqual(['credit_note_unexported:warning', 'debit_note_unconfirmed:warning'])

  const mail = vi.mocked(emailModule.sendResendEmail)
  mail.mockClear()
  await creditNoteSweep('A', new Date('2026-11-06T06:00:00Z'))   // same state next day: no duplicates, no mail
  expect(await SystemFlag.countDocuments({ orgId: 'A' })).toBe(2)
  expect(mail).not.toHaveBeenCalled()

  const r3 = await creditNoteSweep('A', new Date('2026-11-12T06:00:00Z'))   // past the GSTR-1 due date
  expect(r3.escalated).toBe(1)
  expect(await flags()).toEqual(['credit_note_unexported:critical', 'debit_note_unconfirmed:warning'])
  expect(mail).toHaveBeenCalledOnce()
  expect(mail.mock.calls[0][1]).toContain('Credit note not sent to the CA')

  await CreditNote.updateOne({ _id: cn._id }, { $set: { status: 'exported', firstExportedAt: new Date() } })
  await CreditNote.updateOne({ _id: waiting._id }, { $set: { status: 'rejected' } })
  const r4 = await creditNoteSweep('A', new Date('2026-11-13T06:00:00Z'))
  expect(r4.resolved).toBe(2)
  expect(await flags()).toEqual([])
})

test('sweep: the 30-November deadline uses the PO\'s earliest dispatch for a debit note still waiting', async () => {
  await connectDB(); await Promise.all([CreditNote.deleteMany({}), SystemFlag.deleteMany({}), Challan.deleteMany({}), Organization.deleteMany({})])
  await Organization.create({ name: 'A', slug: 'A' })
  // Supplied in March 2026 (FY 25-26 → deadline 30 Nov 2026) though the debit note is dated April (FY 26-27).
  await Challan.create({ orgId: 'A', clientGstin: MOKSH, poNumbers: ['P1'], status: 'dispatched', createdBy: 's', dispatchedAt: new Date('2026-03-25T06:00:00Z'), lines: [] })
  await CreditNote.create({ orgId: 'A', clientGstin: MOKSH, clientName: 'Moksh', status: 'parked', parkReason: 'x', debitNote: { number: 'BLR-DN2', date: new Date('2026-04-03T00:00:00Z'), poNo: 'P1', total: 100 } })
  await creditNoteSweep('A', new Date('2026-11-20T06:00:00Z'))
  const f = await SystemFlag.findOne({ type: 'credit_note_deadline' }).lean() as any
  expect(f).toMatchObject({ severity: 'critical', audience: ['plant_manager', 'ops_manager', 'accountant'] })
  expect(f.message).toContain('30 Nov 2026 (10 days)')
})

// ---- D10 ------------------------------------------------------------------------------------------------

test('a purchase return is parked to be raised by hand (D10)', () => {
  const p = normalizeParsedDebitNote({ documentKind: 'debit_note', noteNumber: 'BLR-DN9', discrepancyType: 'Purchase Return', poNo: 'P', issuer: { gstin: MOKSH }, recipient: { gstin: '29AANCR7941R1Z5' },
    lines: [{ description: 'x 1.0 kg', qty: 1, rate: 100, amount: 100 }], subTotal: 100, taxRows: [{ kind: 'igst', rate: 5, amount: 5 }], total: 105 })
  expect(debitNoteParkReason(p, { kind: 'other' }, { ourLegalName: null, ourGstin: '29AANCR7941R1Z5', knownClientGstins: new Set([MOKSH]) })).toBe('purchase_return')
})
