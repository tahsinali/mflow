import { test, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { connectDB } from './db'
import { createApp } from './app'
import Organization from './models/Organization'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import CreditNote from './models/CreditNote'
import GrnReceipt from './models/GrnReceipt'
import ProductionJob from './models/ProductionJob'
import Counter from './models/Counter'
import { normalizeParsedDebitNote } from './services/debitNoteParse'
import { ingestDebitNote } from './services/inboundDebitNote'
import { matchLine, checkLines, rankCandidates, type Candidate, type DnLineLite } from './services/creditNoteMatch'
import { confirmCreditNote, taxShape, allocateTax } from './services/creditNoteConfirm'
import { renderCreditNotePdf } from './services/creditNotePdf'
import { assignCreditNoteNo } from './services/challanNumber'
import * as emailModule from './services/email'

const app = createApp()
const tok = (roles: string[], orgId = 'A') => 'Bearer ' + Buffer.from(JSON.stringify({ uid: 'u1', roles, orgId, displayName: 'Tester' })).toString('base64')

const MOKSH = { name: 'Moksh Enterprises Private Limited', gstin: '29AAPCM0407K1Z7', address: 'NO 19/3, 3RD FLOOR, SRINIVASA INDUSTRIAL ESTATE, Bengaluru 560062' }
const US = { name: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED', gstin: '29AANCR7941R1Z5' }
const ATTA = (s: string) => `NOICE Freshly Ground Sharbati Atta (Whole Wheat Flour) ${s}`
// BLR-DN862517 (spec §3a): 4 × 5kg + 8 × 1kg short on BLRPO150917, set off against bill MS1165.
const DN = normalizeParsedDebitNote({
  documentKind: 'debit_note', noteNumber: 'BLR-DN862517', date: '05-10-2026', referenceNumber: 'BLR000184476', grnNo: 'BLR000184476', poNo: 'BLRPO150917',
  issuer: MOKSH, recipient: US,
  lines: [{ description: ATTA('5.0 kg'), qty: 4, rate: 253.37143, amount: 1013.49 }, { description: ATTA('1.0 kg'), qty: 8, rate: 52.38095, amount: 419.05 }],
  subTotal: 1432.54, taxRows: [{ kind: 'sgst', rate: 2.5, amount: 35.81 }, { kind: 'cgst', rate: 2.5, amount: 35.81 }], total: 1504.16,
  appliedBills: [{ billDate: '03-10-2026', billNo: 'MS1165', billAmount: 11937.53, paymentAmount: 1504.16 }],
})

// ---- pure: matching + ranking --------------------------------------------------------------------------

const cand = (id: string, via: Candidate['via'], lines: [number, number, number][]): Candidate => ({
  kind: 'challan', challanId: id, invoiceNo: `MS${id}`, invoiceDate: null, poNumbers: [], via,
  lines: lines.map(([g, units, price]) => ({ clientSku: `S${g}`, productLabel: `${g}g`, hsn: '11010000', packSizeGrams: g, units, unitSellPrice: price, gstRate: 5 })),
})
const dnLines: DnLineLite[] = DN.lines.map(l => ({ ...l, clientSku: null }))

test('matchLine: by pack size, preferring the line whose price matches (two batches on one invoice)', () => {
  const c = cand('1', ['po_no'], [[5000, 10, 250], [5000, 10, 253.37143]])
  expect(matchLine(dnLines[0], c.lines)?.unitSellPrice).toBe(253.37143)
  expect(matchLine({ ...dnLines[0], packSizeGrams: 400 }, c.lines)).toBeNull()
})

test('checkLines: rate within half a paisa passes (their print truncates); a real price change fails', () => {
  const ok = checkLines([{ ...dnLines[1], rate: 52.3809 }], cand('1', ['po_no'], [[1000, 50, 52.38095]]))
  expect(ok[0]).toMatchObject({ rateOk: true, unitsOk: true })
  const moved = checkLines(dnLines, cand('1', ['po_no'], [[5000, 3, 266.67], [1000, 50, 52.38095]]))
  expect(moved[0]).toMatchObject({ rateOk: false, unitsOk: false })   // price changed AND only 3 shipped
})

test('rankCandidates: the rate fingerprints the invoice among a PO\'s several dispatches (D21)', () => {
  const oldPrice = cand('old', ['po_no'], [[5000, 20, 260], [1000, 40, 55]])
  const right = cand('new', ['po_no'], [[5000, 20, 253.37143], [1000, 40, 52.38095]])
  expect(rankCandidates(null, dnLines, [oldPrice, right])).toEqual({ challanId: 'new', suggestedBy: 'po_no' })
})

test('rankCandidates: printed invoice wins; a sole dispatch is suggested even off-price; a true tie suggests nothing', () => {
  const a = cand('a', ['po_no'], [[5000, 20, 253.37143], [1000, 40, 52.38095]])
  const b = cand('b', ['invoice_no'], [[5000, 20, 1], [1000, 40, 1]])
  expect(rankCandidates('MSb', dnLines, [a, b])).toEqual({ challanId: 'b', suggestedBy: 'invoice_no' })
  expect(rankCandidates(null, dnLines, [cand('solo', ['po_no'], [[5000, 20, 999], [1000, 40, 999]])])).toEqual({ challanId: 'solo', suggestedBy: 'po_no' })
  expect(rankCandidates(null, dnLines, [a, { ...a, challanId: 'a2' }])).toEqual({ challanId: null, suggestedBy: null })
  expect(rankCandidates(null, dnLines, [cand('x', ['po_no'], [[400, 20, 23.8]])])).toEqual({ challanId: null, suggestedBy: null })   // SKUs not on it
})

test('taxShape: CGST+SGST halves → intra at the sum; IGST → inter; anything mixed is refused', () => {
  expect(taxShape([{ kind: 'sgst', rate: 2.5 }, { kind: 'cgst', rate: 2.5 }])).toEqual({ gstRate: 5, mode: 'intra' })
  expect(taxShape([{ kind: 'igst', rate: 5 }])).toEqual({ gstRate: 5, mode: 'inter' })
  expect(taxShape([{ kind: 'igst', rate: 5 }, { kind: 'cgst', rate: 2.5 }])).toBe('mixed_gst_rates')
  expect(taxShape([{ kind: 'cgst', rate: 2.5 }, { kind: 'sgst', rate: 6 }])).toBe('mixed_gst_rates')
  expect(taxShape([])).toBe('no_tax')
})

test('allocateTax: line tax foots to the debit note\'s total to the paisa', () => {
  expect(allocateTax([1013.49, 419.05], 35.81)).toEqual([25.33, 10.48])     // naive per-line rounding gives 25.34 + 10.48 = 35.82
  expect(allocateTax([253.37, 52.38], 7.64)).toEqual([6.33, 1.31])
  for (const [t, tot] of [[[100, 100, 100], 10], [[1, 2, 3, 4], 0.07], [[857.14], 21.43]] as [number[], number][]) {
    expect(Math.round(allocateTax(t, tot).reduce((s, x) => s + x, 0) * 100)).toBe(Math.round(tot * 100))
  }
  expect(allocateTax([500, 500], 0)).toEqual([0, 0])
})

test('assignCreditNoteNo: CN/<short FY>/<4-digit>, consecutive, restarting each April (IST)', async () => {
  await connectDB(); await Counter.deleteMany({})
  expect(await assignCreditNoteNo('A', new Date('2026-10-06T10:00:00Z'))).toBe('CN/26-27/0001')
  expect(await assignCreditNoteNo('A', new Date('2026-10-06T10:00:00Z'))).toBe('CN/26-27/0002')
  expect(await assignCreditNoteNo('A', new Date('2027-03-31T19:00:00Z'))).toBe('CN/27-28/0001')   // 00:30 IST on 1 Apr
  expect((await assignCreditNoteNo('A')).length).toBeLessThanOrEqual(16)
})

// ---- confirm, end to end -------------------------------------------------------------------------------

const ORIGINAL_ID = '6a0000000000000000000001'
const APPLIED_ID = '6a0000000000000000000002'
async function seed(opts: { originalInvoiceNo?: string; company?: any } = {}) {
  await Promise.all([Organization.deleteMany({}), Challan.deleteMany({}), ClientTerms.deleteMany({}), CreditNote.deleteMany({}), GrnReceipt.deleteMany({}), ProductionJob.deleteMany({}), Counter.deleteMany({})])
  await Organization.create({ name: 'A', slug: 'A', company: opts.company ?? { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin, billingAddress: '178/2, Vemana Road, Bengaluru 562125' }, settings: { poNotifyEmails: [] } })
  const job = await ProductionJob.create({ orgId: 'A', product: 'Atta', productCategory: 'flour', qty: 1, deliveryDeadline: new Date('2026-10-01'), createdBy: 's', poNumber: 'BLRPO150917', clientGstin: MOKSH.gstin, status: 'dispatched' })
  const line = (g: number, units: number, price: number) => ({ jobId: job._id, clientSku: g === 5000 ? '846391' : '783207', productLabel: `Sharbati ${g / 1000}kg`, packSizeGrams: g, dispatchedUnits: units, unitSellPrice: price, gstRate: 5, hsn: '11010000' })
  await Challan.create({ _id: ORIGINAL_ID, orgId: 'A', clientGstin: MOKSH.gstin, clientName: 'Moksh', poNumbers: ['BLRPO150917'], status: 'dispatched', gstMode: 'intra', createdBy: 's', dispatchedAt: new Date('2026-09-28T06:00:00Z'),
    externalInvoiceNo: opts.originalInvoiceNo ?? 'MS1150', lines: [line(5000, 20, 253.37143), line(1000, 40, 52.38095)] })
  await Challan.create({ _id: APPLIED_ID, orgId: 'A', clientGstin: MOKSH.gstin, clientName: 'Moksh', poNumbers: ['BLRPO151000'], status: 'dispatched', gstMode: 'intra', createdBy: 's', dispatchedAt: new Date('2026-10-03T06:00:00Z'),
    externalInvoiceNo: 'MS1165', lines: [] })
  await GrnReceipt.create({ orgId: 'A', poNumber: 'BLRPO150917', clientGstin: MOKSH.gstin, grns: [{ uploadedAt: new Date(), uploadedBy: 'x', fileHash: 'h', parsedLines: [{ clientSku: '846391', receivedQty: 16 }, { clientSku: '783207', receivedQty: 32 }] }] })
  const org = await Organization.findOne({ slug: 'A' }).lean()
  const out = await ingestDebitNote(org, { base64: Buffer.from('%PDF dn').toString('base64'), source: 'upload', subjectClass: null, quiet: true }, async () => DN)
  expect(out.status).toBe('awaiting_confirmation')
  return out.id!
}
const actor = { uid: 'u1', name: 'Shobhit' }
const NOW = new Date('2026-10-06T09:00:00Z')

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue([])
})

test('confirm numbers, dates and snapshots: their money, our HSN, both invoice references (D6/D7/D13)', async () => {
  await connectDB(); const id = await seed()
  expect(await confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW, 'po_no')).toEqual({ ok: true, creditNoteNo: 'CN/26-27/0001' })
  const cn = await CreditNote.findById(id).lean() as any
  expect(cn).toMatchObject({
    status: 'confirmed', creditNoteNo: 'CN/26-27/0001', creditNoteDate: NOW, invoiceNo: 'MS1150', invoiceDate: new Date('2026-09-28T06:00:00Z'),
    suggestedBy: 'po_no', gstMode: 'intra', confirmedBy: 'u1', confirmedByName: 'Shobhit', confirmingAt: null,
    seller: { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin },
    party: { name: MOKSH.name, gstin: MOKSH.gstin, address: MOKSH.address },
    totals: { taxable: 1432.54, cgst: 35.81, sgst: 35.81, igst: 0, total: 1504.16 },
  })
  expect(cn.lines.map((l: any) => [l.clientSku, l.hsn, l.units, l.rate, l.taxable, l.gstRate, l.cgst, l.sgst])).toEqual([
    ['846391', '11010000', 4, 253.37143, 1013.49, 5, 25.33, 25.33], ['783207', '11010000', 8, 52.38095, 419.05, 5, 10.48, 10.48],
  ])
  expect(String(cn.debitNote.appliedBills[0].challanId)).toBe(APPLIED_ID)   // the AR application, not the GST reference
  expect((await ClientTerms.findOne({ orgId: 'A', clientGstin: MOKSH.gstin }).lean() as any).address).toBe(MOKSH.address)   // D19
})

test('a refusal burns no number: placeholder invoice, missing line, incomplete Company Profile', async () => {
  await connectDB()
  let id = await seed({ originalInvoiceNo: 'GRNDISP-1' })
  expect(await confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW)).toEqual({ ok: false, error: 'invoice_no_missing' })   // D23
  expect(await confirmCreditNote('A', id, APPLIED_ID, actor, NOW)).toEqual({ ok: false, error: 'line_not_on_invoice' })
  id = await seed({ company: { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin } })   // no billingAddress
  expect(await confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW)).toEqual({ ok: false, error: 'company_profile_incomplete' })
  expect(await Counter.countDocuments({})).toBe(0)
})

test('a second confirm (double click, two people) loses and takes no number', async () => {
  await connectDB(); const id = await seed()
  const [a, b] = await Promise.all([confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW), confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW)])
  expect([a, b].filter(r => r.ok)).toHaveLength(1)
  expect([a, b].find(r => !r.ok)).toEqual({ ok: false, error: 'not_awaiting' })
  expect(await assignCreditNoteNo('A', NOW)).toBe('CN/26-27/0002')
})

test('the credit note PDF renders from the snapshot and is byte-identical on re-download (D13)', async () => {
  await connectDB(); const id = await seed()
  await confirmCreditNote('A', id, ORIGINAL_ID, actor, NOW)
  const cn = await CreditNote.findById(id).lean()
  const a = await renderCreditNotePdf(cn), b = await renderCreditNotePdf(cn)
  expect(a.subarray(0, 5).toString()).toBe('%PDF-')
  expect(a.equals(b)).toBe(true)
  // Live data changing after confirmation does not change the document.
  await Organization.updateOne({ slug: 'A' }, { $set: { 'company.legalName': 'Renamed Ltd' } })
  expect((await renderCreditNotePdf(await CreditNote.findById(id).lean())).equals(a)).toBe(true)
})

// ---- routes --------------------------------------------------------------------------------------------

test('GET /:id suggests the original invoice by PO + rate, and shows our shortage on the PO', async () => {
  await connectDB(); const id = await seed()
  const r = await request(app).get(`/api/credit-notes/${id}`).set('Authorization', tok(['ops_manager']))
  expect(r.status).toBe(200)
  expect(r.body.suggestion).toEqual({ challanId: ORIGINAL_ID, suggestedBy: 'po_no' })
  expect(r.body.candidates[0].checks.map((c: any) => [c.rateOk, c.unitsOk])).toEqual([[true, true], [true, true]])
  expect(r.body.shortage).toEqual({ '846391': { dispatched: 20, accepted: 16, short: 4 }, '783207': { dispatched: 40, accepted: 32, short: 8 } })
  expect(r.body.row.debitNote.pdf).toBeUndefined()
})

test('confirm via the route records whether the suggestion was taken; the CN PDF downloads', async () => {
  await connectDB(); const id = await seed()
  const r = await request(app).post(`/api/credit-notes/${id}/confirm`).set('Authorization', tok(['accountant'])).send({ challanId: ORIGINAL_ID, partyAddress: 'Corrected address, Bengaluru' })
  expect(r.body).toEqual({ ok: true, creditNoteNo: 'CN/26-27/0001' })
  const cn = await CreditNote.findById(id).lean() as any
  expect(cn.suggestedBy).toBe('po_no')
  expect(cn.party.address).toBe('Corrected address, Bengaluru')
  const pdf = await request(app).get(`/api/credit-notes/${id}/credit-note.pdf`).set('Authorization', tok(['ops_manager']))
  expect(pdf.status).toBe(200)
  expect(pdf.headers['content-disposition']).toContain('CN-CN_26-27_0001.pdf')
  expect((await request(app).post(`/api/credit-notes/${id}/confirm`).set('Authorization', tok(['ops_manager'])).send({ challanId: ORIGINAL_ID })).status).toBe(409)
})

test('access: D18 roles only; dismiss is plant_manager only (D24) and needs a reason', async () => {
  await connectDB(); const id = await seed()
  expect((await request(app).get(`/api/credit-notes/${id}`).set('Authorization', tok(['supervisor']))).status).toBe(403)
  expect((await request(app).post(`/api/credit-notes/${id}/dismiss`).set('Authorization', tok(['ops_manager'])).send({ reason: 'x' })).status).toBe(403)
  expect((await request(app).post(`/api/credit-notes/${id}/dismiss`).set('Authorization', tok(['plant_manager'])).send({})).status).toBe(400)
  expect((await request(app).post(`/api/credit-notes/${id}/dismiss`).set('Authorization', tok(['plant_manager'])).send({ reason: 'Raised in error by client' })).status).toBe(200)
  expect(await CreditNote.findById(id).lean()).toMatchObject({ status: 'rejected', rejectReason: 'Raised in error by client', rejectedBy: 'u1' })
  expect((await request(app).post(`/api/credit-notes/${id}/confirm`).set('Authorization', tok(['plant_manager'])).send({ challanId: ORIGINAL_ID })).status).toBe(409)
})

test('a corrected upload supersedes a parked row with the same note number; a dismissed one is never reopened', async () => {
  await connectDB(); await seed()
  await CreditNote.updateMany({}, { $set: { status: 'parked', parkReason: 'subject_unrecognised' } })
  const org = await Organization.findOne({ slug: 'A' }).lean()
  const again = await ingestDebitNote(org, { base64: Buffer.from('%PDF other bytes').toString('base64'), source: 'upload', subjectClass: null, quiet: true }, async () => DN)
  expect(again.status).toBe('awaiting_confirmation')
  expect(await CreditNote.countDocuments({})).toBe(1)
  await CreditNote.updateMany({}, { $set: { status: 'rejected' } })
  expect(await ingestDebitNote(org, { base64: Buffer.from('%PDF third').toString('base64'), source: 'upload', subjectClass: null, quiet: true }, async () => DN))
    .toMatchObject({ status: 'skipped', reason: 'duplicate_number' })
})

// ---- entering a missing invoice number (the original dispatch has no real number yet) --------------------

test('a placeholder dispatch on the PO takes a typed invoice number, then confirms citing it', async () => {
  await connectDB(); const id = await seed({ originalInvoiceNo: 'GRNDISP-BLRPO150917' })
  const before = await request(app).get(`/api/credit-notes/${id}`).set('Authorization', tok(['ops_manager']))
  expect(before.body.candidates.find((c: any) => c.challanId === ORIGINAL_ID).invoiceNo).toBeNull()
  const r = await request(app).post(`/api/credit-notes/${id}/invoice-no`).set('Authorization', tok(['ops_manager'])).send({ challanId: ORIGINAL_ID, invoiceNo: ' MS1150 ' })
  expect(r.body).toEqual({ ok: true })
  expect(await Challan.findById(ORIGINAL_ID).lean()).toMatchObject({ externalInvoiceNo: 'MS1150', invoiceNoSource: 'credit_note', invoiceNoSetBy: 'u1' })
  const after = await request(app).get(`/api/credit-notes/${id}`).set('Authorization', tok(['ops_manager']))
  expect(after.body.candidates.find((c: any) => c.challanId === ORIGINAL_ID).invoiceNo).toBe('MS1150')
  const ok = await request(app).post(`/api/credit-notes/${id}/confirm`).set('Authorization', tok(['ops_manager'])).send({ challanId: ORIGINAL_ID })
  expect(ok.body).toEqual({ ok: true, creditNoteNo: 'CN/26-27/0001' })
  expect(await CreditNote.findById(id).lean()).toMatchObject({ invoiceNo: 'MS1150' })
})

test('a blank-numbered dispatch is filled too', async () => {
  await connectDB(); const id = await seed({ originalInvoiceNo: '' })
  const r = await request(app).post(`/api/credit-notes/${id}/invoice-no`).set('Authorization', tok(['accountant'])).send({ challanId: ORIGINAL_ID, invoiceNo: 'MS1150' })
  expect(r.status).toBe(200)
  expect(await Challan.findById(ORIGINAL_ID).lean()).toMatchObject({ externalInvoiceNo: 'MS1150' })
})

test('entering an invoice number is fill-only, candidate-only, duplicate-proof and role-gated', async () => {
  await connectDB(); const id = await seed({ originalInvoiceNo: 'GRNDISP-BLRPO150917' })
  const post = (body: any, roles = ['ops_manager']) => request(app).post(`/api/credit-notes/${id}/invoice-no`).set('Authorization', tok(roles)).send(body)
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'MS1150' }, ['supervisor'])).status).toBe(403)
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'GRNDISP-9' })).body).toEqual({ error: 'invalid_invoice_no' })
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'MSABC' })).body).toEqual({ error: 'invalid_invoice_no' })
  // MS1165 is on another dispatch (spacing/case don't hide it); APPLIED_ID isn't on this debit note's PO.
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'ms 1165' })).body).toEqual({ error: 'duplicate_invoice_no' })
  expect((await post({ challanId: APPLIED_ID, invoiceNo: 'MS1150' })).body).toEqual({ error: 'challan_not_candidate' })
  expect(await Challan.findById(ORIGINAL_ID).lean()).toMatchObject({ externalInvoiceNo: 'GRNDISP-BLRPO150917' })
  // A real number is never overwritten.
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'MS1150' })).status).toBe(200)
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'MS1151' })).body).toEqual({ error: 'invoice_no_already_set' })
  // Only while the debit note is awaiting confirmation.
  await CreditNote.updateOne({ _id: id }, { $set: { status: 'rejected' } })
  expect((await post({ challanId: ORIGINAL_ID, invoiceNo: 'MS1152' })).body).toEqual({ error: 'not_awaiting' })
})
