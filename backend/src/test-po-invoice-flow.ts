import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import ClientTerms from './models/ClientTerms'
import Organization from './models/Organization'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29VERIFY0001Z5'

// Raising the tax invoice IS the record of the dispatch — one action, one document. The old flow
// recorded a dispatch and asked the operator to key in an invoice number produced elsewhere, which
// could (and did) disagree with it.
const seed = async (poNumber: string, qty = 100, price: number | null = 120) => {
  const org = await makeOrg()
  await Organization.updateOne({ slug: org }, { $set: { company: {
    legalName: 'Rainier Foods and Health Private Limited', gstin: '29AANCR7941R1Z5', pan: 'AANCR7941R',
    billingAddress: 'No. 178/2, Nanda Warehouse\nBangalore', contactPhone: '9560455707',
  } } })
  await ClientTerms.create({ orgId: org, clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED',
    customerCode: 'C010', address: 'Bengaluru', createdBy: 'seed' })
  await PoDraft.create({
    orgId: org, poNumber, clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED',
    createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber, clientGstin: GST, lines: [{ clientSku: '783207', qty, unitPrice: price, hsn: '11010000', gstRate: 5 }] }],
    lines: [{ clientSku: '783207', qty, productLabel: 'NOICE Sharbati Atta 5Kg', packSizeGrams: 5000 }],
  })
  return org
}
const raise = (org: string, poNumber: string, units: number, batchCode?: string) =>
  as(op(org)).post('/api/challans/po-invoice').send({ poNumber, clientGstin: GST, lines: [{ clientSku: '783207', units, batchCode }] })

describe('POST /api/challans/po-invoice', () => {
  beforeAll(async () => { await connectDB() })

  it('issues the invoice and records the dispatch in one action', async () => {
    const org = await seed('PO-INV-1')
    const res = await raise(org, 'PO-INV-1', 40, 'B-7781')
    expect(res.status).toBe(200)
    expect(res.body.invoiceNo).toBe('MS001233')          // the agreed starting number
    expect(res.body.units).toBe(40)

    // The challan exists, is already dispatched, and carries the invoice number as its reference.
    const ch = await Challan.findById(res.body.challanId).lean() as any
    expect(ch.status).toBe('dispatched')
    expect(ch.invoiceNo).toBe('MS001233')
    expect(ch.externalInvoiceNo).toBe('MS001233')        // what reconciles the receivable
    expect(ch.lines[0].dispatchedUnits).toBe(40)
    expect(ch.lines[0].batchCode).toBe('B-7781')
    expect(ch.lines[0].jobId ?? null).toBeNull()         // no production job in any of this

    // The document is snapshotted, not rebuilt later from live masters.
    const inv = await Invoice.findById(res.body.invoiceId).lean() as any
    expect(inv.buyer.customerCode).toBe('C010')
    expect(inv.seller.gstin).toBe('29AANCR7941R1Z5')
    expect(inv.showUpc).toBe(true)                       // MOKSH prints a UPC column
    expect(inv.lines[0].upc).toBe('783207')
    expect(inv.lines[0].taxableValue).toBe(120)          // per unit, from the PO line
    expect(inv.lines[0].totalTaxableValue).toBe(4800)    // 40 x 120
    expect(inv.taxableTotal).toBe(4800)
    expect(inv.taxTotal).toBe(240)                       // 5%
    expect(inv.invoiceTotal).toBe(5040)
  })

  it('runs the number on, and never reuses one', async () => {
    const org = await seed('PO-INV-2')
    expect((await raise(org, 'PO-INV-2', 10)).body.invoiceNo).toBe('MS001233')
    expect((await raise(org, 'PO-INV-2', 10)).body.invoiceNo).toBe('MS001234')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(2)
  })

  it('serves the PDF back from the stored snapshot', async () => {
    const org = await seed('PO-INV-3')
    const r = await raise(org, 'PO-INV-3', 5)
    const pdf = await as(op(org)).get(`/api/challans/invoice/${r.body.invoiceId}/pdf`)
    expect(pdf.status).toBe(200)
    expect(pdf.headers['content-type']).toContain('application/pdf')
    expect(pdf.body.slice(0, 4).toString()).toBe('%PDF')
  })

  it('refuses more than the PO still owes, and burns no invoice number doing it', async () => {
    const org = await seed('PO-INV-4', 20)
    const res = await raise(org, 'PO-INV-4', 30)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(0)
    expect(await Challan.countDocuments({ orgId: org })).toBe(0)
    // ...and the series is untouched: the next real invoice is still the first number.
    expect((await raise(org, 'PO-INV-4', 20)).body.invoiceNo).toBe('MS001233')
  })

  it('refuses to raise a tax invoice with no price, and burns no number', async () => {
    const org = await seed('PO-INV-5', 50, null)
    const res = await raise(org, 'PO-INV-5', 10)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(0)
  })

  it('closes the PO when the invoice delivers the last of it', async () => {
    const org = await seed('PO-INV-6', 30)
    await raise(org, 'PO-INV-6', 10)
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'PO-INV-6' }))!.get('status')).toBe('created')
    await raise(org, 'PO-INV-6', 20)
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'PO-INV-6' }))!.get('status')).toBe('completed')
  })

  it('refuses to invoice past the order on a fully-shipped (closed) PO', async () => {
    const org = await seed('PO-INV-7', 10)
    await raise(org, 'PO-INV-7', 10)                      // closes it
    const res = await raise(org, 'PO-INV-7', 1)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
  })
})
