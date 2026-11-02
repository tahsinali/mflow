import { test, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { connectDB } from './db'
import { createApp } from './app'
import Organization from './models/Organization'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import CreditNote from './models/CreditNote'
import ImportedInvoice from './models/ImportedInvoice'
import Counter from './models/Counter'
import { normalizeParsedDebitNote } from './services/debitNoteParse'
import { ingestDebitNote } from './services/inboundDebitNote'
import * as emailModule from './services/email'

// A debit note against an invoice made outside MFlow (the old invoice sheet): found by the bill it was set off
// against, suggested, and confirmed with identity from the SKU master + our last dispatch's HSN.

const app = createApp()
const tok = 'Bearer ' + Buffer.from(JSON.stringify({ uid: 'u1', roles: ['plant_manager'], orgId: 'S', displayName: 'Tester' })).toString('base64')
const MOKSH = { name: 'Moksh Enterprises Private Limited', gstin: '29AAPCM0407K1Z7', address: 'Bengaluru 560062' }
const US = { name: 'RAINIER FOODS AND HEALTH PRIVATE LIMITED', gstin: '29AANCR7941R1Z5' }
const DN = normalizeParsedDebitNote({
  documentKind: 'debit_note', noteNumber: 'BLR-DN842035', date: '19-09-2026', referenceNumber: 'BLR000176940', grnNo: 'BLR000176940', poNo: 'BLRPO146127',
  issuer: MOKSH, recipient: US,
  lines: [{ description: 'NOICE Freshly Ground Sharbati Atta (Whole Wheat Flour) 1.0 kg', qty: 20, rate: 52.38, amount: 1047.6 }],
  subTotal: 1047.6, taxRows: [{ kind: 'sgst', rate: 2.5, amount: 26.19 }, { kind: 'cgst', rate: 2.5, amount: 26.19 }], total: 1099.98,
  appliedBills: [{ billDate: '19-09-2026', billNo: 'MS1059', billAmount: 13336.84, paymentAmount: 1099.98 }],
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(emailModule, 'sendResendEmail').mockResolvedValue(true)
  vi.spyOn(emailModule, 'resolveRoleRecipients').mockResolvedValue([])
})

test('a debit note naming a sheet invoice suggests it, and confirms against it', async () => {
  await connectDB()
  await Promise.all([Organization.deleteMany({ slug: 'S' }), CreditNote.deleteMany({ orgId: 'S' }), Challan.deleteMany({ orgId: 'S' }), ImportedInvoice.deleteMany({ orgId: 'S' }), ClientSkuMapping.deleteMany({ orgId: 'S' }), Counter.deleteMany({})])
  await Organization.create({ name: 'S', slug: 'S', company: { legalName: 'Rainier Foods & Health Pvt Ltd', gstin: US.gstin, billingAddress: 'Bengaluru 562125' }, settings: { poNotifyEmails: [] } })
  await ClientSkuMapping.create({ orgId: 'S', clientGstin: MOKSH.gstin, clientSku: '846391', productLabel: 'NOICE Sharbati Atta 1Kg', packSizeGrams: 1000 })
  // A later MFlow dispatch of the same SKU on another PO — the source of the HSN.
  await Challan.create({ orgId: 'S', clientGstin: MOKSH.gstin, clientName: 'Moksh', poNumbers: ['BLRPO999'], status: 'dispatched', gstMode: 'intra', createdBy: 's',
    dispatchedAt: new Date('2026-10-20T06:00:00Z'), externalInvoiceNo: 'MS001300',
    lines: [{ clientSku: '846391', productLabel: 'Sharbati 1kg', packSizeGrams: 1000, dispatchedUnits: 10, unitSellPrice: 52.38, gstRate: 5, hsn: '20081990' }] })
  const inv = await ImportedInvoice.create({ orgId: 'S', invoiceNo: 'MS1059', sheetInvoiceNo: 'MS1059', looseKey: 'MS1059', clientGstin: MOKSH.gstin, clientName: 'Moksh',
    invoiceDate: '2026-09-18', dispatchDate: '2026-09-18', dispatchDateSource: 'sheet', poNumber: 'BLRPO146127', total: 13349.56, outstanding: 13349.56, importedBy: 's' })
  const org = await Organization.findOne({ slug: 'S' }).lean()
  const out = await ingestDebitNote(org, { base64: Buffer.from('%PDF sheet dn').toString('base64'), source: 'upload', subjectClass: null, quiet: true }, async () => DN)
  expect(out.status).toBe('awaiting_confirmation')

  const d = (await request(app).get(`/api/credit-notes/${out.id}`).set('Authorization', tok)).body
  expect(d.suggestion).toEqual({ challanId: String(inv._id), suggestedBy: 'invoice_no' })
  expect(d.candidates[0]).toMatchObject({ kind: 'imported', invoiceNo: 'MS1059', via: ['invoice_no', 'po_no'] })
  expect(d.candidates[0].checks[0]).toMatchObject({ rateOk: null, unitsOk: null, challanLine: { clientSku: '846391', hsn: '20081990' } })

  const r = await request(app).post(`/api/credit-notes/${out.id}/confirm`).set('Authorization', tok).send({ importedInvoiceId: String(inv._id) })
  expect(r.status).toBe(200)
  const cn = await CreditNote.findById(out.id).lean() as any
  expect(cn).toMatchObject({ status: 'confirmed', invoiceNo: 'MS1059', challanId: null, suggestedBy: 'invoice_no', totals: { total: 1099.98 } })
  expect(String(cn.importedInvoiceId)).toBe(String(inv._id))
  expect(cn.invoiceDate.toISOString()).toBe('2026-09-17T18:30:00.000Z')
  expect(cn.lines.map((l: any) => [l.clientSku, l.productLabel, l.hsn, l.units, l.invoiceRate])).toEqual([['846391', 'NOICE Sharbati Atta 1Kg', '20081990', 20, null]])
})
