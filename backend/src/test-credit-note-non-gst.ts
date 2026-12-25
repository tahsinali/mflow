import { test, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { connectDB } from './db'
import { createApp } from './app'
import Organization from './models/Organization'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import CreditNote from './models/CreditNote'
import AccountEntry from './models/AccountEntry'
import Counter from './models/Counter'
import { normalizeParsedDebitNote, debitNoteArithmeticErrors, isNonGst } from './services/debitNoteParse'
import { ingestDebitNote } from './services/inboundDebitNote'
import { confirmNonGstCreditNote, fitOf } from './services/creditNoteNonGst'
import { renderCreditNotePdf } from './services/creditNotePdf'
import { buildSchedule, buildNonGstSchedule, pdfName } from './services/creditNoteExport'
import { assignCreditNoteNo } from './services/challanNumber'
import { upsertReceivableForCreditNote } from './services/accountEntries'
import * as emailModule from './services/email'

// FirstClub's monthly promotion discount (2026-11-28): a debit note with no GST that names no PO or invoice. It is
// answered with a non-GST credit note in its own FCN series, against the invoice the confirmer types.

const app = createApp()
const tok = (roles: string[], orgId = 'A') => 'Bearer ' + Buffer.from(JSON.stringify({ uid: 'u1', roles, orgId, displayName: 'Tester' })).toString('base64')
const FC = { name: 'FIRSTCLUB TECHNOLOGY PRIVATE LIMITED', gstin: '29AAGCF0834Q1Z4', address: '6th Floor, North Tower, Vaishnavi Tech Park, Bellandur, Bengaluru 560103' }
const US = { name: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED', gstin: '29AANCR7941R1Z5' }
// DN-02790 as printed: 98 × 30.883 = 3,026.53, Adjustment 0.47, Total 3,027.00, no tax rows.
const DN = normalizeParsedDebitNote({
  documentKind: 'debit_note', noteNumber: 'DN-02790', date: '09-10-2026', issuer: FC, recipient: US,
  lines: [{ description: 'Promo Discount (BFD) - September 2026', qty: 98, rate: 30.883, amount: 3026.53 }],
  subTotal: 3026.53, adjustment: 0.47, taxRows: [], total: 3027, appliedBills: [],
})

test('a promotion debit note reads clean: no tax, a rounding adjustment, nothing to find an invoice by', () => {
  expect(isNonGst(DN)).toBe(true)
  expect(DN.adjustment).toBe(0.47)
  expect(debitNoteArithmeticErrors(DN)).toEqual([])
  // A GST note whose tax rows went missing on the read still fails: its total is far above its sub total.
  expect(debitNoteArithmeticErrors({ ...DN, adjustment: null, total: 3177.86 })).toContain('tax_vs_total')
})

test('fitOf: the invoice\'s payment short by about the note is a fit; otherwise say what it is', () => {
  expect(fitOf({ paid: 207943.89, remaining: 3028.29 }, 3027)).toBe('fits')
  expect(fitOf({ paid: 0, remaining: 7469 }, 3027)).toBe('no_payment')
  expect(fitOf({ paid: 7469, remaining: 0.4 }, 3027)).toBe('paid_in_full')
  expect(fitOf({ paid: 4000, remaining: 3469 }, 3027)).toBe('differs')
})

const OLD_ID = '6a00000000000000000000a1'
async function seed() {
  await Promise.all([Organization.deleteMany({}), Challan.deleteMany({}), ClientTerms.deleteMany({}), CreditNote.deleteMany({}), AccountEntry.deleteMany({}), Counter.deleteMany({})])
  await Organization.create({ name: 'A', slug: 'A', company: { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin, billingAddress: '178/2, Vemana Road, Bengaluru 562125' }, settings: { poNotifyEmails: [] } })
  // Before payment tracking began (1 Sep 2026): found, but its payment can't be checked.
  await Challan.create({ _id: OLD_ID, orgId: 'A', clientGstin: FC.gstin, clientName: 'FirstClub', poNumbers: ['210029'], status: 'dispatched', gstMode: 'intra', createdBy: 's',
    dispatchedAt: new Date('2026-08-20T06:00:00Z'), externalInvoiceNo: 'MS1154', lines: [] })
  const org = await Organization.findOne({ slug: 'A' }).lean()
  const out = await ingestDebitNote(org, { base64: Buffer.from('%PDF promo').toString('base64'), source: 'upload', subjectClass: null, quiet: true }, async () => DN)
  return out
}
const actor = { uid: 'u1', name: 'Shobhit' }
const NOW = new Date('2026-11-28T09:00:00Z')

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue([])
})

test('intake queues it for confirmation as non-GST instead of parking it for naming no PO', async () => {
  await connectDB(); const out = await seed()
  expect(out.status).toBe('awaiting_confirmation')
  const row = await CreditNote.findById(out.id).lean() as any
  expect(row).toMatchObject({ kind: 'non_gst', clientGstin: FC.gstin, debitNote: { number: 'DN-02790', taxable: 3026.53, adjustment: 0.47, total: 3027 } })
})

test('confirm against a typed invoice: FCN series, no tax, the deduction booked on that invoice', async () => {
  await connectDB(); const { id } = await seed()
  expect(await confirmNonGstCreditNote('A', id!, 'MS999', actor, NOW)).toEqual({ ok: false, error: 'invoice_not_found' })
  expect(await confirmNonGstCreditNote('A', id!, 'ms 1154', actor, NOW)).toEqual({ ok: true, creditNoteNo: 'FCN/26-27/0001' })
  const cn = await CreditNote.findById(id).lean() as any
  expect(cn).toMatchObject({
    status: 'confirmed', kind: 'non_gst', invoiceNo: 'MS1154', gstMode: null,
    party: { name: FC.name, gstin: FC.gstin, address: FC.address },
    totals: { taxable: 3026.53, cgst: 0, sgst: 0, igst: 0, adjustment: 0.47, total: 3027 },
  })
  expect(String(cn.challanId)).toBe(OLD_ID)
  expect(cn.lines.map((l: any) => [l.productLabel, l.units, l.rate, l.taxable, l.gstRate, l.hsn])).toEqual([['Promo Discount (BFD) - September 2026', 98, 30.883, 3026.53, 0, null]])
  const ar = await AccountEntry.findOne({ orgId: 'A', 'source.kind': 'credit_note', 'source.id': cn._id }).lean() as any
  expect(ar).toMatchObject({ amount: -3027, appliesTo: { invoiceNo: 'MS1154' } })
  expect(String(ar.appliesTo.challanId)).toBe(OLD_ID)
  // The GST series is untouched: the next GST credit note is still CN/…/0001.
  expect(await assignCreditNoteNo('A', NOW)).toBe('CN/26-27/0001')
})

test('a note set off against several bills books each part on its bill; one bill, or parts that don\'t add up, stay whole', async () => {
  await connectDB(); const { id } = await seed()
  await confirmNonGstCreditNote('A', id!, 'MS1154', actor, NOW)
  const bills = [{ invoiceNo: 'MS1154', amount: 3000, challanId: OLD_ID }, { invoiceNo: 'MS1160', amount: 27 }]
  await CreditNote.updateOne({ _id: id }, { $set: { 'debitNote.appliedBills': bills } })
  await upsertReceivableForCreditNote('A', await CreditNote.findById(id).lean())
  const ar = await AccountEntry.findOne({ orgId: 'A', 'source.kind': 'credit_note', 'source.id': id }).lean() as any
  expect(ar.amount).toBe(-3027)
  expect(ar.appliesSplit.map((s: any) => [s.invoiceNo, s.amount])).toEqual([['MS1154', 3000], ['MS1160', 27]])
  await CreditNote.updateOne({ _id: id }, { $set: { 'debitNote.appliedBills.1.amount': 20 } })
  await upsertReceivableForCreditNote('A', await CreditNote.findById(id).lean())
  const whole = await AccountEntry.findOne({ orgId: 'A', 'source.kind': 'credit_note', 'source.id': id }).lean() as any
  expect(whole.appliesSplit ?? null).toBe(null)
  expect(whole.appliesTo.invoiceNo).toBe('MS1154')
})

test('the non-GST PDF renders without tax columns, and the CA export keeps it out of the GSTR-1 schedule', async () => {
  await connectDB(); const { id } = await seed()
  await confirmNonGstCreditNote('A', id!, 'MS1154', actor, NOW)
  const cn = await CreditNote.findById(id).lean() as any
  const pdf = await renderCreditNotePdf(cn)
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
  expect(pdf.equals(await renderCreditNotePdf(cn))).toBe(true)
  expect(pdfName(cn)).toBe('FCN_26-27_0001.pdf')
  expect(buildSchedule([]).trim().split('\n')).toHaveLength(1)
  const csv = buildNonGstSchedule([cn]).trim().split('\n')
  expect(csv).toHaveLength(2)
  expect(csv[1]).toContain('FCN/26-27/0001')
  expect(csv[1]).toContain('MS1154')
})

test('routes: check-invoice says whether the payment fits; confirm takes the typed number', async () => {
  await connectDB(); const { id } = await seed()
  const miss = await request(app).get(`/api/credit-notes/${id}/check-invoice?invoiceNo=MS999`).set('Authorization', tok(['ops_manager']))
  expect(miss.status).toBe(404)
  const hit = await request(app).get(`/api/credit-notes/${id}/check-invoice?invoiceNo=MS1154`).set('Authorization', tok(['ops_manager']))
  expect(hit.status).toBe(200)
  expect(hit.body.invoice).toMatchObject({ invoiceNo: 'MS1154', fit: 'not_tracked' })
  const detail = await request(app).get(`/api/credit-notes/${id}`).set('Authorization', tok(['ops_manager']))
  expect(detail.body.candidates).toEqual([])
  const r = await request(app).post(`/api/credit-notes/${id}/confirm`).set('Authorization', tok(['accountant'])).send({ invoiceNo: 'MS1154' })
  expect(r.body).toEqual({ ok: true, creditNoteNo: 'FCN/26-27/0001' })
  const pdf = await request(app).get(`/api/credit-notes/${id}/credit-note.pdf`).set('Authorization', tok(['ops_manager']))
  expect(pdf.headers['content-disposition']).toContain('FCN_26-27_0001.pdf')
})

test('the deduction can come off an invoice to the same company\'s other GSTIN; that receivable is the one reduced', async () => {
  await connectDB(); const { id } = await seed()
  const HYD = '36AAGCF0834Q1Z9'   // FirstClub Hyderabad: same PAN as the Bangalore GSTIN that raised the note
  await Challan.create({ orgId: 'A', clientGstin: HYD, clientName: 'FirstClub Hyderabad', poNumbers: ['300001'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    dispatchedAt: new Date('2026-08-25T06:00:00Z'), externalInvoiceNo: 'MS1160', lines: [] })
  await Challan.create({ orgId: 'A', clientGstin: '29AAAAA0000A1Z5', clientName: 'Someone else', poNumbers: ['9'], status: 'dispatched', gstMode: 'intra', createdBy: 's',
    dispatchedAt: new Date('2026-08-25T06:00:00Z'), externalInvoiceNo: 'MS1170', lines: [] })
  expect(await confirmNonGstCreditNote('A', id!, 'MS1170', actor, NOW)).toEqual({ ok: false, error: 'invoice_not_found' })   // another company's invoice
  expect(await confirmNonGstCreditNote('A', id!, 'MS1160', actor, NOW)).toEqual({ ok: true, creditNoteNo: 'FCN/26-27/0001' })
  const cn = await CreditNote.findById(id).lean() as any
  expect(cn).toMatchObject({ clientGstin: FC.gstin, invoiceClientGstin: HYD, party: { gstin: FC.gstin } })   // issued to the note's issuer
  const ar = await AccountEntry.findOne({ orgId: 'A', 'source.kind': 'credit_note', 'source.id': cn._id }).lean() as any
  expect(ar).toMatchObject({ party: { gstin: HYD }, appliesTo: { invoiceNo: 'MS1160' } })
})
