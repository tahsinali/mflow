import { describe, test, expect, vi, beforeAll } from 'vitest'
import { connectDB } from './db'
import mongoose from 'mongoose'
import { as, makeOrg } from './test/http'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import ImportedInvoice from './models/ImportedInvoice'
import AccountEntry from './models/AccountEntry'
import Payment from './models/Payment'
import BankStatement from './models/BankStatement'
import { normalizeParsedAdvice, adviceArithmeticErrors, adviceParkReason, adviceDay } from './services/paymentAdviceParse'
import { expectedOf, paySummary, matchAdviceLine, matchBankCredit, utrFromText, type PayTarget } from './services/paymentMatch'
import { ingestAdvice, confirmPayment, unconfirmPayment, loadTargets, backfillSheetPayments, bankCredits, tdsSummary, fyQuarter } from './services/payments'
import { upsertReceivableForChallan } from './services/accountEntries'
import { processInboundPayment, payerSenderOf } from './services/inboundPayment'
import * as emailModule from './services/email'

// B2B payments (docs/superpowers/specs/2026-10-25-b2b-payments-design.md). Fixtures are the real advices of
// 2026-10, as Claude returns them: Zoho "Payments Made" from Moksh (Noice) and Eternal's advice (Hyperpure).
const US = { name: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED', gstin: '29AANCR7941R1Z5' }
const MOKSH = '29AAPCM0407K1Z7', HP = '29AAACZ8867B1ZW', FC = '29AAGCF0834Q1Z4'

const ZOHO_348227 = {
  documentKind: 'payment_advice', template: 'zoho',
  payer: { name: 'Moksh Enterprises Private Limited', gstin: MOKSH }, payee: { name: US.name, gstin: US.gstin },
  paymentNo: '348227', paymentDate: '16-10-2026', utrs: [{ utr: 'HSBCN52026101798076436', amount: null }], amount: 140665.75,
  lines: [
    { invoiceRef: 'MS1199', invoiceDate: '08-10-2026', billAmount: 3489.79, paid: 688.18 },
    { invoiceRef: 'MS1200', invoiceDate: '09-10-2026', billAmount: 2197.90, paid: 2197.90 },
    { invoiceRef: 'MS1212', invoiceDate: '12-10-2026', billAmount: 59203.22, paid: 55975.11 },
    { invoiceRef: 'MS1208', invoiceDate: '12-10-2026', billAmount: 34659.36, paid: 31748.00 },
    { invoiceRef: 'MS1213', invoiceDate: '14-10-2026', billAmount: 50056.56, paid: 50056.56 },
  ],
}
const ETERNAL_1102 = {
  documentKind: 'payment_advice', template: 'eternal',
  payer: { name: 'Eternal', gstin: null }, payee: { name: 'RAINIER FOODS AND HEALTH PRIVATE LI', gstin: null },
  paymentNo: null, paymentDate: 'Oct 7, 2026', utrs: [{ utr: 'HDFCH01315345862', amount: 4953.17 }], amount: 4953.17,
  lines: [
    { invoiceRef: 'MS1112', invoiceDate: 'Sep 24, 2026', baseValue: 1179.18, gst: 58.96, billAmount: 1238.14, tds: 1.18, paid: 1236.96 },
    { invoiceRef: 'MS1111', invoiceDate: 'Sep 24, 2026', baseValue: 1262.85, gst: 63.14, billAmount: 1325.99, tds: 1.26, paid: 1324.73 },
    { invoiceRef: 'MS1110', invoiceDate: 'Sep 24, 2026', baseValue: 582.84, gst: 29.14, billAmount: 611.98, tds: 0.58, paid: 611.4 },
    { invoiceRef: 'MS1102', invoiceDate: 'Sep 23, 2026', baseValue: 872.17, gst: 43.6, billAmount: 915.77, tds: 0.87, paid: 914.9 },
    { invoiceRef: 'MS1113', invoiceDate: 'Sep 24, 2026', baseValue: 824.76, gst: 41.24, billAmount: 866, tds: 0.82, paid: 865.18 },
    { invoiceRef: 'Total', baseValue: 4721.8, gst: 236.08, billAmount: 4957.88, tds: 4.71, paid: 4953.17 },
  ],
}
beforeAll(async () => { await connectDB() })

const OURS = { legalName: 'Rainier Foods and Health Private Limited', gstin: US.gstin }

const target = (o: Partial<PayTarget>): PayTarget => ({
  kind: 'challan', id: new mongoose.Types.ObjectId().toString(), invoiceNo: 'MS1', clientGstin: MOKSH, date: '2026-10-01',
  invoiceValue: 1000, grnValue: null, taxRatio: 1 / 1.05, basis: 'invoice', creditNotes: 0, paid: 0, ...o,
})

describe('reading an advice', () => {
  test('Zoho and Eternal advices normalise, add up and are addressed to us', () => {
    const z = normalizeParsedAdvice(ZOHO_348227)
    expect(z).toMatchObject({ template: 'zoho', paidOn: '2026-10-16', amount: 140665.75, utrs: [{ utr: 'HSBCN52026101798076436' }] })
    expect(z.lines).toHaveLength(5)
    expect(adviceArithmeticErrors(z)).toEqual([])
    expect(adviceParkReason(z, OURS)).toBeNull()

    const e = normalizeParsedAdvice(ETERNAL_1102)
    expect(e.lines.map(l => l.invoiceRef)).toEqual(['MS1112', 'MS1111', 'MS1110', 'MS1102', 'MS1113'])   // the Total row is dropped
    expect(e.paidOn).toBe('2026-10-07')
    expect(adviceArithmeticErrors(e)).toEqual([])
    expect(adviceParkReason(e, OURS)).toBeNull()   // our truncated name still counts as us
  })

  test('Eternal sets a debit note off against the payment: lines less the printed CN/DN total = final amount (UTR HDFCH01359829401)', () => {
    const raw = {
      ...ETERNAL_1102, paymentDate: 'Oct 28, 2026', utrs: [{ utr: 'HDFCH01359829401', amount: 22371.87 }], amount: 22371.84,
      lines: [
        { invoiceRef: 'MS1257', invoiceDate: 'Oct 15, 2026', baseValue: 18870.74, gst: 943.54, billAmount: 19814.28, tds: 18.87, paid: 19795.41 },
        { invoiceRef: 'MS1242', invoiceDate: 'Oct 14, 2026', baseValue: 2482.77, gst: 124.14, billAmount: 2606.91, tds: 2.48, paid: 2604.43 },
        { invoiceRef: 'Total', baseValue: 21353.51, gst: 1067.68, billAmount: 22421.19, tds: 21.35, paid: 22399.84 },
      ],
      deductions: [{ ref: 'ZHHR27000000389', invoiceRef: 'ZHHR27000000389', date: 'Oct 12, 2026', description: null, amount: 27.97 }, { ref: 'Total', amount: 28 }],
      deductionTotal: 28,
    }
    const e = normalizeParsedAdvice(raw)
    expect(e.deductions).toEqual([{ ref: 'ZHHR27000000389', invoiceRef: 'ZHHR27000000389', date: '2026-10-12', description: null, amount: 27.97 }])
    expect(e.deductionTotal).toBe(28)
    expect(adviceArithmeticErrors(e)).toEqual([])
    expect(adviceParkReason(e, OURS)).toBeNull()
    // Without the deduction section read, it is (rightly) parked.
    expect(adviceArithmeticErrors(normalizeParsedAdvice({ ...raw, deductions: [], deductionTotal: null }))).toEqual(['lines_vs_amount'])
    // A deduction whose rows don't add to its total is a misread.
    expect(adviceArithmeticErrors(normalizeParsedAdvice({ ...raw, deductions: [{ ref: 'X', amount: 127.97 }] }))).toEqual(['deductions_vs_total'])
  })

  test('a misread digit, someone else\'s advice, or a non-advice is parked', () => {
    const bad = normalizeParsedAdvice({ ...ZOHO_348227, amount: 141665.75 })
    expect(adviceParkReason(bad, OURS)).toMatch(/^arithmetic:lines_vs_amount/)
    expect(adviceParkReason(normalizeParsedAdvice({ ...ZOHO_348227, payee: { name: 'Other Foods Pvt Ltd', gstin: '29AAAAA0000A1Z5' } }), OURS)).toBe('payee_not_us')
    expect(adviceParkReason(normalizeParsedAdvice({ ...ZOHO_348227, documentKind: 'other' }), OURS)).toBe('not_a_payment_advice')
    expect(adviceParkReason(normalizeParsedAdvice({ ...ZOHO_348227, utrs: [] }), OURS)).toBe('no_utr')
  })

  test('dates print two ways; UTRs come out of bank narrations', () => {
    expect(adviceDay('Oct 15, 2026')).toBe('2026-10-15')
    expect(adviceDay('15-10-2026')).toBe('2026-10-15')
    expect(adviceDay('15/13/2026')).toBeNull()
    expect(utrFromText('NEFT IN42629450184155 FIRSTCLUB TECHNOLOGY PRIVAT')).toBe('IN42629450184155')
    expect(utrFromText('HSBCN52026101697656012')).toBe('HSBCN52026101697656012')
    expect(utrFromText('UPI/Firstclub1/AIRP/628014238297/Upi Transact')).toBe('628014238297')
  })
})

describe('what an invoice should be paid', () => {
  test('Noice pays our invoice − 0.1% TDS − its debit notes (MS001271, MS1218)', () => {
    // MS001271: invoice ₹48,163.75; Noice's Bill Amount ₹48,117.90; paid ₹48,042.89 after MBF-DN887089 (₹75.01).
    const t = target({ invoiceValue: 48163.75, creditNotes: 75.01, paid: 48042.89 })
    expect(expectedOf(t)).toMatchObject({ tds: 45.87, expected: 48042.87 })
    expect(paySummary(t).status).toBe('paid')
  })

  test('Eternal and Firstclub pay the GRN value − TDS; the GRN shortfall is not "unexplained" (MS1155)', () => {
    const t = target({ basis: 'grn', invoiceValue: 4256.61, grnValue: 3905.03, paid: 3901.31 })
    const s = paySummary(t)
    expect(s).toMatchObject({ tds: 3.72, grnShort: 351.58, expected: 3901.31, status: 'paid' })
  })

  test('Noice paying its GRN − TDS before any debit note is paid, not short (MS001458)', () => {
    const t = target({ invoiceValue: 26587.6, grnValue: 25789.48, paid: 25764.16 })
    expect(paySummary(t)).toMatchObject({ status: 'paid', paidOnGrn: true })
    // Less than the GRN − TDS is still short.
    expect(paySummary(target({ invoiceValue: 26587.6, grnValue: 25789.48, paid: 25000 })).status).toBe('short')
  })

  test('Noice paying its GRN less TDS taken on the invoice value is paid too (MS001661)', () => {
    const t = target({ invoiceValue: 13851.05, grnValue: 10600.9, paid: 10587.73 })
    expect(paySummary(t)).toMatchObject({ status: 'paid', paidOnGrn: true })
  })

  test('short (nearly all of it, a deduction nobody explained) vs part-paid (more is coming)', () => {
    // MS1227 paid ₹800 of ₹1,245.89 — under 90%, so it reads as part-paid; the ₹445.89 still shows as remaining.
    expect(paySummary(target({ invoiceValue: 1247.08, paid: 800 })).status).toBe('part_paid')
    const nearlyAll = paySummary(target({ invoiceValue: 12470.8, paid: 12000 }))
    expect(nearlyAll).toMatchObject({ status: 'short' })
    expect(nearlyAll.remaining).toBeCloseTo(458.92, 2)
    expect(paySummary(target({ invoiceValue: 89730.64, paid: 9064 })).status).toBe('part_paid')
    expect(paySummary(target({}), true).status).toBe('overdue')
    expect(paySummary(target({})).status).toBe('unpaid')
  })
})

describe('matching', () => {
  test('number first, amount breaks the tie: the old sheet\'s MS1236 vs MFlow\'s MS001236', () => {
    const sheet = target({ kind: 'imported', invoiceNo: 'MS1236_F', clientGstin: MOKSH, invoiceValue: 5000 })
    const mflow = target({ invoiceNo: 'MS001236', invoiceValue: 12418.29 })
    const m = matchAdviceLine({ invoiceRef: 'MS001236', billAmount: 12406.44, paid: 12406.44 }, [sheet, mflow], 'zoho')
    expect(m).toMatchObject({ target: mflow, suggestedBy: 'number+amount' })
  })

  test('a typo is matched by amount, but only when the number is a near miss or the amount is unique', () => {
    const a = target({ invoiceNo: 'MS1218', invoiceValue: 60152.76 }), b = target({ invoiceNo: 'MS1219', invoiceValue: 48812.07 })
    expect(matchAdviceLine({ invoiceRef: 'MS1281', billAmount: 60095.33, paid: 35087.71 }, [a, b], 'zoho')).toMatchObject({ target: a, suggestedBy: 'amount' })
    // Two identical ₹7,476 orders and an unreadable number: nothing is guessed.
    const x = target({ invoiceNo: 'MS1162', invoiceValue: 7476 }), y = target({ invoiceNo: 'MS1169', invoiceValue: 7476 })
    expect(matchAdviceLine({ invoiceRef: '???', billAmount: 7468.88, paid: 7468.88 }, [x, y], 'zoho').target).toBeNull()
  })

  test('Eternal: its Total is our GRN value', () => {
    const t = target({ invoiceNo: 'MS1155', basis: 'grn', invoiceValue: 4256.61, grnValue: 3905.03, clientGstin: HP })
    expect(matchAdviceLine({ invoiceRef: 'MS1155', billAmount: 3905.03, paid: 3901.31 }, [t], 'eternal')).toMatchObject({ target: t, suggestedBy: 'number+amount' })
  })

  test('a Firstclub credit suggests the oldest open invoice it fits', () => {
    const later = target({ invoiceNo: 'MS1169', date: '2026-10-02', basis: 'grn', invoiceValue: 7476, grnValue: 7476, clientGstin: FC })
    const older = target({ invoiceNo: 'MS1162', date: '2026-10-01', basis: 'grn', invoiceValue: 7476, grnValue: 7476, clientGstin: FC })
    const paid = target({ invoiceNo: 'MS1136', date: '2026-09-28', basis: 'grn', invoiceValue: 7476, grnValue: 7476, clientGstin: FC, paid: 7468.88 })
    const m = matchBankCredit(7468.88, [later, older, paid])
    expect(m.target).toBe(older)
    expect(m.candidates).toEqual([older, later])
  })

  test('FY quarters', () => {
    expect(fyQuarter('2026-10-16')).toBe('2026-27 Q3')
    expect(fyQuarter('2027-02-01')).toBe('2026-27 Q4')
    expect(fyQuarter('2026-04-01')).toBe('2026-27 Q1')
  })
})

// ---- through the database ------------------------------------------------------------------------------

async function setup() {
  const o = await makeOrg(undefined, { company: { legalName: OURS.legalName, gstin: US.gstin, billingAddress: 'x' } })
  await ClientTerms.create({ orgId: o, clientGstin: MOKSH, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', shortName: 'NOICE', channel: 'noice', paymentTermsDays: 16 })
  await ClientTerms.create({ orgId: o, clientGstin: HP, clientName: 'Zomato Hyperpure Private Limited', channel: 'blinkit', paymentTermsDays: 21 })
  await ClientTerms.create({ orgId: o, clientGstin: FC, clientName: 'Firstclub Technology PVT. LTD', channel: 'firstclub', paymentTermsDays: 10 })
  return o
}
// A dispatched MFlow invoice worth `units × price × 1.05`, with its receivable.
async function dispatch(orgId: string, gstin: string, inv: string, at: string, units: number, price: number) {
  const c = await Challan.create({
    orgId, clientGstin: gstin, clientName: 'c', poNumbers: [`PO-${inv}`], status: 'dispatched', gstMode: 'intra', createdBy: 's',
    externalInvoiceNo: inv, dispatchedAt: new Date(`${at}T10:00:00+05:30`),
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: units, unitSellPrice: price, gstRate: 5 }],
  })
  await upsertReceivableForChallan(orgId, c.toObject())
  return c
}
const imported = (orgId: string, gstin: string, inv: string, date: string, total: number, payment: any = {}) => ImportedInvoice.create({
  orgId, invoiceNo: inv, sheetInvoiceNo: inv, looseKey: inv.replace(/^MS0*/, 'MS'), clientGstin: gstin, invoiceDate: date, dispatchDate: date,
  dispatchDateSource: 'invoice_date', total, outstanding: total, importedBy: 'u', payment,
})
const zohoFor = (lines: { ref: string; bill: number; paid: number }[], utr = 'HSBCN5202610179807') => normalizeParsedAdvice({
  ...ZOHO_348227, utrs: [{ utr, amount: null }], amount: Math.round(lines.reduce((s, l) => s + l.paid, 0) * 100) / 100,
  lines: lines.map(l => ({ invoiceRef: l.ref, invoiceDate: '16-10-2026', billAmount: l.bill, paid: l.paid })),
})

describe('payments end to end', () => {
  test('an advice is matched, confirmed, settles the receivable, shows on B2B Billing — and undo reopens it', async () => {
    const o = await setup()
    // MS001300: 100 × ₹200 + 5% = ₹21,000. Noice's Bill Amount = 21,000 − 20 TDS = 20,980; paid in full.
    const c = await dispatch(o, MOKSH, 'MS001300', '2026-10-10', 100, 200)
    const org = { slug: o, company: { legalName: OURS.legalName, gstin: US.gstin }, settings: {} }
    const r1 = await ingestAdvice(org, { base64: Buffer.from('advice-1').toString('base64'), source: 'upload' },
      async () => zohoFor([{ ref: 'MS1300', bill: 20980, paid: 20980 }]))
    expect(r1).toMatchObject({ status: 'awaiting' })
    const p = await Payment.findById(r1.id).lean() as any
    expect(p.lines[0]).toMatchObject({ rawInvoiceNo: 'MS1300', suggestedBy: 'number+amount', invoice: { kind: 'challan', invoiceNo: 'MS001300' } })
    expect(String(p.lines[0].invoice.id)).toBe(String(c._id))

    // The same advice again (re-forward, different bytes) is recognised by its UTR.
    expect(await ingestAdvice(org, { base64: Buffer.from('advice-1b').toString('base64'), source: 'upload' },
      async () => zohoFor([{ ref: 'MS1300', bill: 20980, paid: 20980 }]))).toMatchObject({ status: 'skipped', reason: 'duplicate_utr' })

    // Only the plant manager and accountant can confirm.
    const pm = as({ roles: ['plant_manager'], orgId: o, uid: 'pm' }), ops = as({ roles: ['ops_manager'], orgId: o, uid: 'ops' })
    const body = { lines: [{ lineId: String(p.lines[0]._id), invoice: { kind: 'challan', id: String(c._id) } }] }
    expect((await ops.post(`/api/payments/${p._id}/confirm`).send(body)).status).toBe(403)
    expect((await pm.post(`/api/payments/${p._id}/confirm`).send(body)).status).toBe(200)

    const ar = await AccountEntry.findOne({ orgId: o, 'source.kind': 'challan', 'source.id': c._id }).lean() as any
    expect(ar).toMatchObject({ status: 'settled', settledBy: 'payment' })
    const after = await Payment.findById(p._id).lean() as any
    expect(after.lines[0].tds).toBe(20)

    const reg = await pm.get(`/api/billing/register?from=${encodeURIComponent('2026-10-01T00:00:00+05:30')}&to=${encodeURIComponent('2026-11-01T00:00:00+05:30')}`)
    const row = reg.body.rows.find((r: any) => r.invoiceNo === 'MS001300')
    expect(row.payment).toMatchObject({ status: 'paid', paid: 20980, tds: 20, expected: 20980, paidOn: '2026-10-16', basis: 'invoice' })

    expect((await pm.post(`/api/payments/${p._id}/unconfirm`)).status).toBe(200)
    expect(await AccountEntry.findOne({ orgId: o, 'source.kind': 'challan', 'source.id': c._id }).lean()).toMatchObject({ status: 'open' })
  })

  test('a deduction pointed at a credit note counts on THIS bill (D10); part payments add up', async () => {
    const o = await setup()
    const a = await dispatch(o, MOKSH, 'MS001310', '2026-10-10', 100, 100)   // ₹10,500, TDS 10
    const b = await dispatch(o, MOKSH, 'MS001311', '2026-10-11', 100, 100)
    const cnId = new mongoose.Types.ObjectId()
    // The debit note cites MS001311, but Noice took the ₹25.01 off MS001310 (MS1208 / MBF-DN891232 in real life).
    await AccountEntry.create({ orgId: o, type: 'receivable', party: { gstin: MOKSH }, source: { kind: 'credit_note', id: cnId, ref: 'CN/26-27/0011' }, appliesTo: { invoiceNo: 'MS001311', challanId: b._id }, amount: -25.01, status: 'open' })
    const org = { slug: o, company: { legalName: OURS.legalName, gstin: US.gstin }, settings: {} }
    const pm = as({ roles: ['accountant'], orgId: o, uid: 'acc' })
    // Two payments on MS001310: 5,000 then the rest less the ₹25.01.
    const r1 = await ingestAdvice(org, { base64: 'YQ==', source: 'upload' }, async () => zohoFor([{ ref: 'MS1310', bill: 10490, paid: 5000 }], 'HSBCN5202610000001'))
    const r2 = await ingestAdvice(org, { base64: 'Yg==', source: 'upload' }, async () => zohoFor([{ ref: 'MS1310', bill: 10490, paid: 5464.99 }], 'HSBCN5202610000002'))
    for (const r of [r1, r2]) {
      const p = await Payment.findById(r.id).lean() as any
      const res = await pm.post(`/api/payments/${p._id}/confirm`).send({ lines: [{ lineId: String(p.lines[0]._id), invoice: { kind: 'challan', id: String(a._id) }, creditNoteId: r === r2 ? String(cnId) : null }] })
      expect(res.status).toBe(200)
    }
    const ts = await loadTargets(o, [MOKSH])
    const t310 = ts.find(t => t.invoiceNo === 'MS001310')!, t311 = ts.find(t => t.invoiceNo === 'MS001311')!
    expect(t310).toMatchObject({ paid: 10464.99, creditNotes: 25.01 })
    expect(paySummary(t310).status).toBe('paid')
    expect(t311.creditNotes).toBe(0)
  })

  test('a credit split over several bills lands each part on its own bill (DN-03366)', async () => {
    const o = await setup()
    const a = await dispatch(o, MOKSH, 'MS001320', '2026-10-10', 100, 100)
    const b = await dispatch(o, MOKSH, 'MS001321', '2026-10-11', 100, 100)
    const c = await dispatch(o, MOKSH, 'MS001322', '2026-10-12', 100, 100)
    await AccountEntry.create({ orgId: o, type: 'receivable', party: { gstin: MOKSH }, source: { kind: 'credit_note', id: new mongoose.Types.ObjectId(), ref: 'FCN/26-27/0003' },
      appliesTo: { invoiceNo: 'MS001320', challanId: a._id }, amount: -10600, status: 'open',
      appliesSplit: [{ invoiceNo: 'MS001320', challanId: a._id, amount: 10490 }, { invoiceNo: 'MS001321', challanId: null, amount: 110 }] })
    const ts = await loadTargets(o, [MOKSH])
    expect(ts.find(t => t.invoiceNo === 'MS001320')!.creditNotes).toBe(10490)
    expect(ts.find(t => t.invoiceNo === 'MS001321')!.creditNotes).toBe(110)    // found by its number
    expect(ts.find(t => t.invoiceNo === 'MS001322')!.creditNotes).toBe(0)
    expect(paySummary(ts.find(t => t.invoiceNo === 'MS001320')!).status).toBe('paid')
    void b; void c
  })

  test('Eternal: the entity is found by the match; Firstclub credits come from the bank statement', async () => {
    const o = await setup()
    const hp = await dispatch(o, HP, 'MS001400', '2026-10-05', 10, 100)   // ₹1,050, no GRN yet → expected on invoice
    const org = { slug: o, company: { legalName: OURS.legalName, gstin: US.gstin }, settings: {} }
    const r = await ingestAdvice(org, { base64: 'Yw==', source: 'upload' }, async () => normalizeParsedAdvice({
      ...ETERNAL_1102, utrs: [{ utr: 'HDFCH0000000001', amount: 1049 }], amount: 1049,
      lines: [{ invoiceRef: 'MS1400', invoiceDate: 'Oct 5, 2026', baseValue: 1000, gst: 50, billAmount: 1050, tds: 1, paid: 1049 }],
    }))
    const p = await Payment.findById(r.id).lean() as any
    expect(p).toMatchObject({ source: 'eternal_advice', channel: 'blinkit', status: 'awaiting' })
    expect(p.lines[0].invoice).toMatchObject({ clientGstin: HP })
    // No GRN in MFlow: once confirmed, Eternal's "Total Amount" is the GRN value — a ₹50 GRN shortfall, not unexplained.
    const r2 = await ingestAdvice(org, { base64: 'ZQ==', source: 'upload' }, async () => normalizeParsedAdvice({
      ...ETERNAL_1102, utrs: [{ utr: 'HDFCH0000000002', amount: 999 }], amount: 999,
      lines: [{ invoiceRef: 'MS1403', invoiceDate: 'Oct 5, 2026', baseValue: 951.43, gst: 47.57, billAmount: 999, tds: 0.95, paid: 998.05 }],
    }))
    const hp2 = await dispatch(o, HP, 'MS001403', '2026-10-05', 10, 100)
    const p2 = await Payment.findById(r2.id).lean() as any
    await confirmPayment(o, String(p2._id), [{ lineId: String(p2.lines[0]._id), invoice: { kind: 'challan', id: String(hp2._id) } }], { uid: 'a', name: 'A' })
    const t403 = (await loadTargets(o, [HP])).find(t => t.invoiceNo === 'MS001403')!
    expect(paySummary(t403)).toMatchObject({ grnShort: 51, status: 'paid' })
    void hp

    // Firstclub: two ₹1,048.95 credits for two identical ₹1,050 invoices — each suggests its own, oldest first.
    const f1 = await dispatch(o, FC, 'MS001401', '2026-10-01', 10, 100)
    const f2 = await dispatch(o, FC, 'MS001402', '2026-10-02', 10, 100)
    await BankStatement.create({ orgId: o, month: '2026-10', accountLabel: 'Kotak Current', status: 'committed', uploadedBy: 'u', lines: [
      { date: new Date('2026-10-12'), description: 'NEFT IN42628553767338 FIRSTCLUB TECHNOLOGY PRIVAT', direction: 'in', amount: 1049 },
      { date: new Date('2026-10-13'), description: 'NEFT IN42628553766909 FIRSTCLUB TECHNOLOGY PRIVAT', direction: 'in', amount: 1049 },
      { date: new Date('2026-10-14'), description: 'NEFT IN42628553760000 FIRSTCLUB TECHNOLOGY PRIVAT', direction: 'in', amount: 1049 },
      { date: new Date('2026-10-13'), description: 'NEFT-VAIBHAV TRADERS', direction: 'out', amount: 5000 },
    ] })
    // A third identical credit: the only invoice left that fits was raised AFTER it, so nothing is suggested.
    await dispatch(o, FC, 'MS001409', '2026-10-20', 10, 100)
    const credits = await bankCredits(o)
    expect(credits.map(c => [c.utr, c.suggestion?.invoiceNo ?? null])).toEqual([['IN42628553760000', null], ['IN42628553766909', 'MS001402'], ['IN42628553767338', 'MS001401']])
    const acc = as({ roles: ['accountant'], orgId: o, uid: 'acc' })
    const c0 = credits[2]
    const res = await acc.post('/api/payments/bank-credits/confirm').send({ credit: c0, lines: [{ invoice: { kind: 'challan', id: String(f1._id) }, amount: 1049 }] })
    expect(res.status).toBe(200)
    expect(await AccountEntry.findOne({ orgId: o, 'source.kind': 'challan', 'source.id': f1._id }).lean()).toMatchObject({ status: 'settled' })
    expect((await bankCredits(o)).map(c => c.utr)).toEqual(['IN42628553760000', 'IN42628553766909'])   // recorded → gone from the list
    // A split must add up to the credit.
    const bad = await acc.post('/api/payments/bank-credits/confirm').send({ credit: (await bankCredits(o))[1], lines: [{ invoice: { kind: 'challan', id: String(f2._id) }, amount: 500 }] })
    expect(bad.body.error).toBe('amount_mismatch')
    expect(await Payment.countDocuments({ orgId: o, source: 'bank' })).toBe(1)

    const tds = await tdsSummary(o)
    // Eternal's printed TDS (₹0.95) is used as is; Firstclub's is 0.1% of the GRN's taxable value.
    expect(tds).toEqual([
      expect.objectContaining({ clientGstin: FC, quarter: '2026-27 Q3', tds: 1, invoices: 1 }),
      expect.objectContaining({ clientGstin: HP, quarter: '2026-27 Q3', tds: 0.95, invoices: 1 }),
    ])
  })

  test('the sheet\'s received columns become confirmed payments once, grouped by UTR (D17)', async () => {
    const o = await setup()
    await imported(o, MOKSH, 'MS1100', '2026-09-20', 1050, { receivedAmount: 1049, receivedOn: '11-10-2026', utr: 'HSBCN52026101100000001' })
    await imported(o, MOKSH, 'MS1101', '2026-09-20', 2100, { receivedAmount: 2098, receivedOn: '2026-10-11', utr: 'HSBCN52026101100000001' })
    await imported(o, FC, 'MS1102', '2026-09-21', 7476, { receivedAmount: 7469, receivedOn: '12-10-2026 / 13-10-2026', utr: 'NEFT IN42628553767338 FIRSTCLUB TECHNOLOGY PRIVAT' })
    await imported(o, FC, 'MS1103', '2026-09-22', 500, {})
    expect(await backfillSheetPayments(o, false)).toMatchObject({ payments: 2, lines: 3 })
    expect(await Payment.countDocuments({ orgId: o })).toBe(0)   // a dry run writes nothing
    await backfillSheetPayments(o, true)
    const ps = await Payment.find({ orgId: o }).sort({ amount: 1 }).lean() as any[]
    expect(ps.map(p => [p.utr, p.amount, p.paidOn, p.lines.length, p.status])).toEqual([
      ['HSBCN52026101100000001', 3147, '2026-10-11', 2, 'confirmed'],
      ['IN42628553767338', 7469, '2026-10-13', 1, 'confirmed'],
    ])
    expect(await backfillSheetPayments(o, true)).toMatchObject({ payments: 0 })   // idempotent
  })
})

describe('the sheet and the advices describe the same money', () => {
  test('per invoice, paid is the larger record — never sheet + advice; TDS counted once', async () => {
    const o = await setup()
    // MS1199 (Noice): the sheet says ₹3,489.79 received, no UTR; Noice's two advices paid ₹2,801.61 + ₹688.18.
    const inv = await imported(o, MOKSH, 'MS1199', '2026-10-08', 3493.12, { receivedAmount: 3489.79, receivedOn: '2026-10-16' })
    await backfillSheetPayments(o, true)
    const org = { slug: o, company: { legalName: OURS.legalName, gstin: US.gstin }, settings: {} }
    const paidOf = async () => (await loadTargets(o, [MOKSH])).find(t => t.invoiceNo === 'MS1199')!.paid
    expect(await paidOf()).toBe(3489.79)
    for (const [utr, amt] of [['HSBCN52026101697656012', 2801.61], ['HSBCN52026101798076436', 688.18]] as const) {
      const r = await ingestAdvice(org, { base64: Buffer.from(utr).toString('base64'), source: 'upload' }, async () => zohoFor([{ ref: 'MS1199', bill: 3489.79, paid: amt }], utr))
      const p = await Payment.findById(r.id).lean() as any
      expect(await confirmPayment(o, String(p._id), [{ lineId: String(p.lines[0]._id), invoice: { kind: 'imported', id: String(inv._id) } }], { uid: 'a', name: 'A' })).toEqual({ ok: true })
      expect(await paidOf()).toBe(3489.79)   // the first part alone is less than the sheet's figure; both together equal it
    }
    const tds = await tdsSummary(o)
    expect(tds).toEqual([expect.objectContaining({ clientGstin: MOKSH, invoices: 1, tds: 3.33, payments: 2 })])
  })
})

describe('email intake', () => {
  test('claimed by the original sender, never a debit note, ignored when switched off', async () => {
    vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue([])
    const o = await makeOrg(undefined, {
      company: { legalName: OURS.legalName, gstin: US.gstin },
      settings: { inboundGrn: { enabled: true, address: 'grn-x@in.test', allowedSenders: ['shobhit@millstory.in'] }, inboundPayment: { enabled: true } },
    })
    await ClientTerms.create({ orgId: o, clientGstin: MOKSH, clientName: 'MOKSH', channel: 'noice' })
    const deps = { fetchPdfs: async () => [{ filename: 'Payment-1.pdf', base64: 'ZA==' }], parsePdf: async () => zohoFor([{ ref: 'MS9', bill: 100, paid: 100 }], 'HSBCN5209999999999'), fetchText: async () => '' }
    const evt = (from: string, subject: string) => ({ emailId: `e-${Math.random()}`, from, to: ['grn-x@in.test'], subject })

    expect(payerSenderOf('Zoho <message-service@sender.zoho-books.in>', null)).toBe('message-service@sender.zoho-books.in')
    expect(await processInboundPayment(evt('message-service@sender.zoho-books.in', 'Payment of INR 100 made'), deps)).toMatchObject({ status: 'filed' })
    // Moksh's debit notes leave the same Zoho account — the debit-note stage's, always.
    expect(await processInboundPayment(evt('message-service@sender.zoho-books.in', 'The Debit Note #BLR-DN1 has been created in Moksh for RAINIER'), deps)).toMatchObject({ status: 'ignored' })
    // A hand forward: the payer is named in the body.
    const fwd = { ...deps, fetchText: async () => '---------- Forwarded message ---------\nFrom: SAP <sap@zomato.com>\nSubject: Payment advice from Eternal' }
    await ClientTerms.create({ orgId: o, clientGstin: HP, clientName: 'HP', channel: 'blinkit' })
    expect((await processInboundPayment(evt('Shobhit <shobhit@millstory.in>', 'Fwd: Payment advice from Eternal'), { ...fwd, parsePdf: async () => normalizeParsedAdvice({ ...ETERNAL_1102, utrs: [{ utr: 'HDFCH099', amount: null }] }) })).status).toMatch(/filed|parked/)
    // A GRN mail from the same forwarder is never read for a payer.
    expect(await processInboundPayment(evt('shobhit@millstory.in', 'GRN for PO 123'), fwd)).toMatchObject({ status: 'ignored' })

    await mongoose.model('Organization').updateOne({ slug: o }, { $set: { 'settings.inboundPayment.enabled': false } })
    expect(await processInboundPayment(evt('sap@zomato.com', 'Payment advice from Eternal'), deps)).toMatchObject({ status: 'ignored', reason: 'no_matching_org' })
  })
})

describe('an advice with a note set off against it', () => {
  test('goes to the confirm queue with the deduction recorded; the payment amount is the money that moved', async () => {
    const o = await setup()
    const org = { slug: o, company: { legalName: OURS.legalName, gstin: US.gstin }, settings: {} }
    const r = await ingestAdvice(org, { base64: Buffer.from('eternal-dn').toString('base64'), source: 'upload' }, async () => normalizeParsedAdvice({
      ...ETERNAL_1102, utrs: [{ utr: 'HDFCH01359829401', amount: null }], amount: 22371.84,
      lines: [{ invoiceRef: 'MS1257', billAmount: 19814.28, tds: 18.87, paid: 19795.41 }, { invoiceRef: 'MS1242', billAmount: 2606.91, tds: 2.48, paid: 2604.43 }],
      deductions: [{ ref: 'ZHHR27000000389', date: 'Oct 12, 2026', amount: 27.97 }], deductionTotal: 28,
    }))
    expect(r).toMatchObject({ status: 'awaiting' })
    const p = await Payment.findById(r.id).lean() as any
    expect(p).toMatchObject({ amount: 22371.84, deductionTotal: 28, deductions: [{ ref: 'ZHHR27000000389', date: '2026-10-12', amount: 27.97 }] })
    expect(p.lines.map((l: any) => l.amount)).toEqual([19795.41, 2604.43])
  })
})
