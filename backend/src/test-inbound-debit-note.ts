import { test, expect, vi, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import CreditNote from './models/CreditNote'
import { normalizeParsedDebitNote, debitNoteArithmeticErrors, type ParsedDebitNote } from './services/debitNoteParse'
import { classifySubject, companyKey, debitNoteParkReason, processInboundDebitNote, type TrustContext } from './services/inboundDebitNote'
import { normalizeParsedGrn } from './services/grnParse'
import { processInboundGrn } from './services/inboundGrn'
import * as emailModule from './services/email'

// Fixtures are the real Moksh debit notes (spec §3 / §3a), as Claude returns them — qty-0 padding lines and the
// 0% "-Reform" tax rows included, since the prompt asks for EVERY row and the normaliser must drop them.
const US = { name: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED', gstin: '29AANCR7941R1Z5' }
const MOKSH = { name: 'Moksh Enterprises Private Limited', gstin: '29AAPCM0407K1Z7', address: 'NO 19/3, 3RD FLOOR, SRINIVASA INDUSTRIAL ESTATE, KONANKUNTE CROSS, KANAKPURA ROAD, Bengaluru Karnataka 560062, India' }
const ATTA = (size: string) => `NOICE Freshly Ground Sharbati Atta (Whole Wheat Flour) ${size}`
const intra = (each: number, noise = false) => [
  ...(noise ? [{ kind: 'cgst', rate: 0, amount: 0 }] : []),
  { kind: 'sgst', rate: 2.5, amount: each },
  ...(noise ? [{ kind: 'sgst', rate: 0, amount: 0 }] : []),
  { kind: 'cgst', rate: 2.5, amount: each },
]
const raw = (o: any) => ({ documentKind: 'debit_note', issuer: MOKSH, recipient: US, invoiceNo: null, ...o })

const SAMPLES: Record<string, any> = {
  'MBF-DN787921': raw({ noteNumber: 'MBF-DN787921', date: '20-08-2026', referenceNumber: 'MBF000219365', discrepancyType: 'QDN', grnNo: 'MBF000219365', poNo: 'MBFPO159435', invoiceNo: 'MS0750',
    lines: [{ description: ATTA('400.0 g'), qty: 11, rate: 28.857, amount: 317.43 }], subTotal: 317.43, taxRows: intra(7.94), total: 333.31,
    appliedBills: [{ billDate: '23-08-2026', billNo: 'MS0826', billAmount: 23713.5, paymentAmount: 333.31 }] }),
  'BLR-DN833226': raw({ noteNumber: 'BLR-DN833226', date: '13-09-2026', referenceNumber: 'BLR000175244', discrepancyType: 'QDN', grnNo: 'BLR000175244', poNo: 'BLRPO144173',
    lines: [{ description: ATTA('1.0 kg'), qty: 42, rate: 52.381, amount: 2200 }], subTotal: 2200, taxRows: intra(55), total: 2310,
    appliedBills: [{ billDate: '13-09-2026', billNo: 'MS1011', billAmount: 8420.85, paymentAmount: 2310 }] }),
  'MBF-DN847694': raw({ noteNumber: 'MBF-DN847694', date: '23-09-2026', referenceNumber: 'MBF000236209', discrepancyType: null, grnNo: 'MBF000236209', poNo: 'MBFPO166957',
    lines: [{ description: ATTA('5.0 kg'), qty: 0, rate: 253.37143, amount: 0 }, { description: ATTA('1.0 kg'), qty: 3, rate: 52.38095, amount: 157.14 }, { description: ATTA('400.0 g'), qty: 0, rate: 23.80952, amount: 0 }],
    subTotal: 157.14, taxRows: intra(3.93, true), total: 165,
    appliedBills: [{ billDate: '23-09-2026', billNo: 'MS1094', billAmount: 9561.91, paymentAmount: 165 }] }),
  'MBF-DN850694': raw({ noteNumber: 'MBF-DN850694', date: '25-09-2026', referenceNumber: 'MBF000236544', grnNo: 'MBF000236544', poNo: 'MBFPO167513',
    lines: [{ description: ATTA('5.0 kg'), qty: 1, rate: 253.37143, amount: 253.37 }, { description: ATTA('1.0 kg'), qty: 1, rate: 52.38095, amount: 52.38 }, { description: ATTA('400.0 g'), qty: 0, rate: 23.80952, amount: 0 }],
    subTotal: 305.75, taxRows: intra(7.64, true), total: 321.03,
    appliedBills: [{ billDate: '25-09-2026', billNo: 'MS1104', billAmount: 18164.88, paymentAmount: 321.03 }] }),
  'BLR-DN853731': raw({ noteNumber: 'BLR-DN853731', date: '27-09-2026', referenceNumber: 'BLR000181517', discrepancyType: 'QDN', grnNo: 'BLR000181517', poNo: 'BLRPO148708',
    lines: [{ description: ATTA('400.0 g'), qty: 36, rate: 23.8095, amount: 857.14 }], subTotal: 857.14, taxRows: intra(21.43), total: 900,
    appliedBills: [{ billDate: '27-09-2026', billNo: 'MS1119', billAmount: 37545.35, paymentAmount: 900 }] }),
  'BLR-DN862517': raw({ noteNumber: 'BLR-DN862517', date: '05-10-2026', referenceNumber: 'BLR000184476', grnNo: 'BLR000184476', poNo: 'BLRPO150917',
    lines: [{ description: ATTA('5.0 kg'), qty: 4, rate: 253.37143, amount: 1013.49 }, { description: ATTA('1.0 kg'), qty: 8, rate: 52.38095, amount: 419.05 }],
    subTotal: 1432.54, taxRows: intra(35.81), total: 1504.16,
    appliedBills: [{ billDate: '03-10-2026', billNo: 'MS1165', billAmount: '11,937.53', paymentAmount: '1,504.16' }] }),
}
const subjectFor = (n: string) => `Fwd: The Debit Note ${n} has been created in Moksh Enterprises Private Limited for RAINIER FOODS AND HEALTH PRIVATE LIMITED`
const CTX: TrustContext = { ourLegalName: 'Rainier Foods & Health Pvt Ltd', ourGstin: US.gstin, knownClientGstins: new Set([MOKSH.gstin]) }

// ---- subject discriminator -----------------------------------------------------------------------------

test('classifySubject: the Moksh debit-note template, under any Re:/Fwd: stack', () => {
  expect(classifySubject('The Debit Note MBF-DN787921 has been created in Moksh Enterprises Private Limited for RAINIER FOODS AND HEALTH PRIVATE LIMITED'))
    .toEqual({ kind: 'debit_note', number: 'MBF-DN787921', issuerName: 'Moksh Enterprises Private Limited', recipientName: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED' })
  expect(classifySubject('Fwd: RE: Fw: ' + 'The Debit Note BLR-DN862517 has been created in Moksh Enterprises Private Limited for RAINIER FOODS AND HEALTH PRIVATE LIMITED'))
    .toMatchObject({ kind: 'debit_note', number: 'BLR-DN862517' })
})

test("classifySubject: the number after a '#' (Moksh's subject since 13 Oct 2026) is the note number", () => {
  expect(classifySubject('The Debit Note #BLR-DN877941 has been created in Moksh Enterprises Private Limited for RAINIER FOODS AND HEALTH PRIVATE LIMITED'))
    .toMatchObject({ kind: 'debit_note', number: 'BLR-DN877941', issuerName: 'Moksh Enterprises Private Limited' })
})

test('classifySubject: a GRN is positively a GRN; a reworded debit note is debit_note_like, never other', () => {
  expect(classifySubject('Fwd: GRN & Purchase Return BLR000175244 || Moksh Enterprises Private Limited || Bangalore_BLRPO144173').kind).toBe('grn')
  expect(classifySubject('Debit note raised for your invoice MS0750').kind).toBe('debit_note_like')
  expect(classifySubject('Vendor Credit BLR-DN1 created').kind).toBe('debit_note_like')
  expect(classifySubject('PO 12345 from FirstClub').kind).toBe('other')
  expect(classifySubject(undefined).kind).toBe('other')
})

test('companyKey equates the legal-name spellings both documents use', () => {
  expect(companyKey('Rainier Foods & Health Pvt. Ltd')).toBe(companyKey('RAINIER FOODS AND HEALTH PRIVATE LIMITED'))
  expect(companyKey('M/s Moksh Enterprises Pvt Ltd')).toBe(companyKey('Moksh Enterprises Private Limited'))
  expect(companyKey('Moksh Enterprises Private Limited')).not.toBe(companyKey('Rainier Foods and Health Private Limited'))
})

// ---- normaliser + arithmetic, against all six real documents -------------------------------------------

test('every real sample normalises and adds up to the paisa', () => {
  for (const [n, r] of Object.entries(SAMPLES)) {
    const p = normalizeParsedDebitNote(r)
    expect(p.number).toBe(n)
    expect(debitNoteArithmeticErrors(p), n).toEqual([])
    expect(p.lines.every(l => l.units > 0), n).toBe(true)                  // qty-0 padding dropped
    expect(p.taxRows.every(t => t.rate === 2.5), n).toBe(true)              // 0% noise rows dropped
  }
})

test('normaliser: qty-0 lines dropped, pack size read, optional fields null, Indian grouping tolerated', () => {
  const p = normalizeParsedDebitNote(SAMPLES['MBF-DN850694'])
  expect(p.lines.map(l => [l.packSizeGrams, l.units])).toEqual([[5000, 1], [1000, 1]])
  expect(p.discrepancyType).toBeNull()
  expect(p.claimedInvoiceNo).toBeNull()
  expect(p.date?.toISOString()).toBe('2026-09-25T00:00:00.000Z')
  const q = normalizeParsedDebitNote(SAMPLES['BLR-DN862517'])
  expect(q.appliedBills).toEqual([{ invoiceNo: 'MS1165', billDate: new Date('2026-10-03T00:00:00Z'), billAmount: 11937.53, amount: 1504.16 }])
  expect(normalizeParsedDebitNote(SAMPLES['BLR-DN853731']).lines[0].packSizeGrams).toBe(400)
})

test('arithmetic catches a single misread digit anywhere it matters', () => {
  const base = SAMPLES['BLR-DN862517']
  const bad = (patch: any) => debitNoteArithmeticErrors(normalizeParsedDebitNote({ ...base, ...patch }))
  expect(bad({ lines: [{ ...base.lines[0], qty: 5 }, base.lines[1]] })).toContain(`line_math:${ATTA('5.0 kg')}`)
  expect(bad({ subTotal: 1432.45 })).toContain('lines_vs_subtotal')
  expect(bad({ total: 1504.61 })).toEqual(expect.arrayContaining(['tax_vs_total', 'applied_vs_total']))
  expect(bad({ taxRows: [{ kind: 'igst', rate: 5, amount: 71.62 }, ...intra(0.01)] })).toContain('mixed_tax_mode')
  expect(bad({ lines: [] })).toContain('no_lines')
})

// ---- trust decision ------------------------------------------------------------------------------------

test('debitNoteParkReason: a clean sample is trusted; each broken assertion parks with its own reason', () => {
  const p = (n = 'BLR-DN833226', patch: any = {}) => normalizeParsedDebitNote({ ...SAMPLES[n], ...patch })
  const subj = (n = 'BLR-DN833226') => classifySubject(subjectFor(n))
  for (const n of Object.keys(SAMPLES)) expect(debitNoteParkReason(p(n), subj(n), CTX), n).toBeNull()

  expect(debitNoteParkReason(p(undefined, { documentKind: 'grn' }), subj(), CTX)).toBe('not_a_debit_note:grn')
  expect(debitNoteParkReason(p(), subj('BLR-DN853731'), CTX)).toBe('subject_number_mismatch')
  expect(debitNoteParkReason(p(undefined, { recipient: { ...US, gstin: '29AAAAA0000A1Z5' } }), subj(), CTX)).toBe('recipient_not_us')
  expect(debitNoteParkReason(p(), classifySubject('The Debit Note BLR-DN833226 has been created in Moksh Enterprises Private Limited for SOME OTHER MILL PVT LTD'), CTX)).toBe('recipient_not_us')
  expect(debitNoteParkReason(p(undefined, { issuer: { ...MOKSH, gstin: '27ZZZZZ9999Z1Z9' } }), subj(), CTX)).toBe('unknown_client')
  expect(debitNoteParkReason(p(), classifySubject('The Debit Note BLR-DN833226 has been created in Other Retail Pvt Ltd for RAINIER FOODS AND HEALTH PRIVATE LIMITED'), CTX)).toBe('subject_issuer_mismatch')
  expect(debitNoteParkReason(p(undefined, { poNo: null }), subj(), CTX)).toBe('no_po_or_invoice')
  expect(debitNoteParkReason(p(undefined, { total: 2311 }), subj(), CTX)).toMatch(/^arithmetic:/)
  expect(debitNoteParkReason(p(), subj(), { ...CTX, ourLegalName: null, ourGstin: null })).toBe('company_identity_unset')
})

// ---- orchestrator --------------------------------------------------------------------------------------

const GRN_INBOX = 'grn@in.millstory.in'
const B64 = Buffer.from('%PDF-1.4 fake debit note').toString('base64')
const evt = (n: string, patch: any = {}) => ({ emailId: `em_${n}`, from: 'Fwd <forward@millstory.in>', to: [GRN_INBOX], subject: subjectFor(n), ...patch })
const pdfOf = (n: string) => Buffer.from(`%PDF-1.4 fake debit note ${n}`).toString('base64')
const depsFor = (n: string, b64 = pdfOf(n)) => ({ fetchPdf: async () => ({ filename: `${n}.pdf`, base64: b64 }), parsePdf: async () => normalizeParsedDebitNote(SAMPLES[n]) })

async function seed(dnEnabled = true) {
  await Promise.all([Organization.deleteMany({}), Challan.deleteMany({}), ClientSkuMapping.deleteMany({}), CreditNote.deleteMany({})])
  await Organization.create({
    name: 'A', slug: 'A', company: { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin },
    settings: { inboundGrn: { enabled: true, address: GRN_INBOX, allowedSenders: ['forward@millstory.in'] }, inboundDebitNote: { enabled: dnEnabled }, poNotifyEmails: [] },
  })
  await Challan.create({ orgId: 'A', clientGstin: MOKSH.gstin, clientName: 'Moksh', poNumbers: ['BLRPO144173'], status: 'dispatched', gstMode: 'intra', createdBy: 's', dispatchedAt: new Date('2026-09-10'), lines: [] })
  await ClientSkuMapping.create([
    { orgId: 'A', clientGstin: MOKSH.gstin, clientSku: '783207', productLabel: 'Sharbati 1kg', packSizeGrams: 1000 },
    { orgId: 'A', clientGstin: MOKSH.gstin, clientSku: '846391', productLabel: 'Sharbati 5kg', packSizeGrams: 5000 },
  ])
}

let mail: ReturnType<typeof vi.spyOn>
let roles: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.restoreAllMocks()
  mail = vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  roles = vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue(['pm@millstory.in'])
})


test('a debit note forwarded to the GRN inbox is queued awaiting confirmation, unnumbered', async () => {
  await connectDB(); await seed()
  const out = await processInboundDebitNote(evt('BLR-DN862517'), depsFor('BLR-DN862517'))
  expect(out).toMatchObject({ status: 'awaiting_confirmation', reason: 'queued', number: 'BLR-DN862517' })
  const row = await CreditNote.findOne({ orgId: 'A' }).select('+debitNote.pdf').lean() as any
  expect(row).toMatchObject({ status: 'awaiting_confirmation', parkReason: null, creditNoteNo: null, clientGstin: MOKSH.gstin, isTest: false })
  expect(row.debitNote).toMatchObject({ number: 'BLR-DN862517', poNo: 'BLRPO150917', total: 1504.16, taxable: 1432.54, source: 'inbound_email', emailId: 'em_BLR-DN862517' })
  expect(row.debitNote.lines.map((l: any) => [l.clientSku, l.units, l.rate])).toEqual([['846391', 4, 253.37143], ['783207', 8, 52.38095]])
  expect(row.debitNote.appliedBills[0]).toMatchObject({ invoiceNo: 'MS1165', amount: 1504.16 })
  expect(Buffer.from(row.debitNote.pdf.buffer ?? row.debitNote.pdf).toString('base64')).toBe(pdfOf('BLR-DN862517'))
  expect(mail).toHaveBeenCalledOnce()
  expect(mail.mock.calls[0][1]).toBe('Debit note received — BLR-DN862517')
  expect(roles).toHaveBeenCalledWith(expect.anything(), ['plant_manager'])   // plant manager only (20 Oct 2026)
})

test('an unmapped pack size leaves clientSku null rather than guessing', async () => {
  await connectDB(); await seed()
  await processInboundDebitNote(evt('BLR-DN853731'), depsFor('BLR-DN853731'))   // 400g — not in ClientSkuMapping
  const row = await CreditNote.findOne({ orgId: 'A' }).lean() as any
  expect(row.status).toBe('awaiting_confirmation')
  expect(row.debitNote.lines[0]).toMatchObject({ packSizeGrams: 400, clientSku: null })
})

test('a re-forward never double-queues: same bytes skip before parsing, a re-rendered PDF skips on number', async () => {
  await connectDB(); await seed()
  await processInboundDebitNote(evt('BLR-DN833226'), depsFor('BLR-DN833226'))
  const parsePdf = vi.fn(depsFor('BLR-DN833226').parsePdf)
  expect(await processInboundDebitNote(evt('BLR-DN833226', { emailId: 'em_again' }), { ...depsFor('BLR-DN833226'), parsePdf }))
    .toEqual({ status: 'skipped', reason: 'duplicate_file' })
  expect(parsePdf).not.toHaveBeenCalled()
  expect(await processInboundDebitNote(evt('BLR-DN833226', { emailId: 'em_3' }), depsFor('BLR-DN833226', pdfOf('re-rendered'))))
    .toMatchObject({ status: 'skipped', reason: 'duplicate_number' })
  expect(await CreditNote.countDocuments({ orgId: 'A' })).toBe(1)
})

test('a GRN subject on the GRN inbox is not claimed — the GRN pipeline gets it', async () => {
  await connectDB(); await seed()
  const fetchPdf = vi.fn()
  const out = await processInboundDebitNote(evt('x', { subject: 'Fwd: GRN & Purchase Return BLR000175244 || Moksh Enterprises Private Limited || Bangalore_BLRPO144173' }), { fetchPdf })
  expect(out.status).toBe('ignored')
  expect(fetchPdf).not.toHaveBeenCalled()
})

test('intake disabled ⇒ ignored (falls through to GRN, today\'s behaviour)', async () => {
  await connectDB(); await seed(false)
  expect((await processInboundDebitNote(evt('BLR-DN833226'), depsFor('BLR-DN833226'))).status).toBe('ignored')
})

test('a reworded debit-note subject is parked + notified, even when the PDF itself reads fine (D11)', async () => {
  await connectDB(); await seed()
  const out = await processInboundDebitNote(evt('BLR-DN833226', { subject: 'Fwd: Debit note BLR-DN833226 for your invoice' }), depsFor('BLR-DN833226'))
  expect(out).toMatchObject({ status: 'parked', reason: 'subject_unrecognised' })
  const row = await CreditNote.findOne({ orgId: 'A' }).lean() as any
  expect(row).toMatchObject({ status: 'parked', parkReason: 'subject_unrecognised' })
  expect(row.debitNote.number).toBe('BLR-DN833226')   // content kept for the human
  expect(mail.mock.calls[0][1]).toMatch(/needs a look/)
})

test('un-allowlisted sender: not read, parked, notified', async () => {
  await connectDB(); await seed()
  const fetchPdf = vi.fn()
  const out = await processInboundDebitNote(evt('BLR-DN833226', { from: 'stranger@evil.com' }), { fetchPdf })
  expect(out).toEqual({ status: 'rejected', reason: 'sender_not_allowed' })
  expect(fetchPdf).not.toHaveBeenCalled()
  expect(await CreditNote.findOne({ orgId: 'A' }).lean()).toMatchObject({ status: 'parked', parkReason: 'sender_not_allowed' })
})

test('no PDF attached: parked once, even if Resend retries the same event', async () => {
  await connectDB(); await seed()
  const deps = { fetchPdf: async () => null }
  expect(await processInboundDebitNote(evt('BLR-DN833226'), deps)).toEqual({ status: 'parked', reason: 'no_pdf' })
  await processInboundDebitNote(evt('BLR-DN833226'), deps)
  expect(await CreditNote.countDocuments({ orgId: 'A', status: 'parked' })).toBe(1)
})

test('a debit note from a GSTIN we never dispatched to is parked, not queued', async () => {
  await connectDB(); await seed()
  await Challan.deleteMany({})
  expect(await processInboundDebitNote(evt('BLR-DN833226'), depsFor('BLR-DN833226'))).toMatchObject({ status: 'parked', reason: 'unknown_client' })
})

test('a parse that throws is parked + notified, never dropped', async () => {
  await connectDB(); await seed()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const out = await processInboundDebitNote(evt('BLR-DN833226'), { fetchPdf: depsFor('BLR-DN833226').fetchPdf, parsePdf: async () => { throw new Error('boom') } })
  expect(out).toEqual({ status: 'error', reason: 'exception' })
  expect(await CreditNote.findOne({ orgId: 'A' }).lean()).toMatchObject({ status: 'parked', parkReason: 'exception' })
})

// ---- the GRN-side safety net ---------------------------------------------------------------------------

test('normalizeParsedGrn: documentKind defaults to grn and carries debit_note through', () => {
  expect(normalizeParsedGrn({ lines: [] }).documentKind).toBe('grn')
  expect(normalizeParsedGrn({ documentKind: 'debit_note', lines: [] }).documentKind).toBe('debit_note')
})

test('a debit note that reaches the GRN pipeline is refused, never filed as a receipt', async () => {
  await connectDB(); await seed()
  const out = await processInboundGrn(
    { emailId: 'em_g', from: 'forward@millstory.in', to: [GRN_INBOX], subject: 'Some unexpected subject' },
    { fetchXlsx: async () => null, fetchPdf: async () => ({ filename: 'x.pdf', base64: B64 }), fetchBody: async () => '',
      parsePdf: async () => ({ documentKind: 'debit_note', poNumber: 'BLRPO144173', client: { name: 'Moksh', gstin: MOKSH.gstin }, lines: [{ clientSku: '783207', receivedQty: 42 }] }) },
  )
  expect(out).toEqual({ status: 'review', reason: 'debit_note_not_grn' })
})
