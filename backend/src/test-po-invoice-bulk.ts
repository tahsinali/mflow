import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import ClientTerms from './models/ClientTerms'
import Organization from './models/Organization'

// Dispatching several POs of one client together. The rule the whole feature rests on: a batch is N
// ordinary dispatches, not one merged shipment. N POs in, N numbered tax invoices out — each with
// its own challan, receivable and GRN reconciliation — and ONE PDF carrying all of them.

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29VERIFY0001Z5'
const GST2 = '29OTHER00002Z9'

const seedOrg = async () => {
  const org = await makeOrg()
  await Organization.updateOne({ slug: org }, { $set: { company: {
    legalName: 'Rainier Foods and Health Private Limited', gstin: '29AANCR7941R1Z5', pan: 'AANCR7941R',
    billingAddress: 'No. 178/2, Nanda Warehouse\nBangalore',
  } } })
  await ClientTerms.create({ orgId: org, clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', customerCode: 'C010', createdBy: 'seed' })
  await ClientTerms.create({ orgId: org, clientGstin: GST2, clientName: 'OTHER CLIENT PRIVATE LIMITED', customerCode: 'C020', createdBy: 'seed' })
  return org
}
const seedPo = (org: string, poNumber: string, qty = 100, price: number | null = 120, gstin = GST) =>
  PoDraft.create({
    orgId: org, poNumber, clientGstin: gstin, clientName: gstin === GST ? 'MOKSH ENTERPRISES PRIVATE LIMITED' : 'OTHER CLIENT PRIVATE LIMITED',
    createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber, clientGstin: gstin, lines: [{ clientSku: '783207', qty, unitPrice: price, hsn: '11010000', gstRate: 5 }] }],
    lines: [{ clientSku: '783207', qty, productLabel: 'NOICE Sharbati Atta 5Kg', packSizeGrams: 5000 }],
  })

const raiseBulk = (org: string, pos: { poNumber: string; units: number }[], clientGstin = GST) =>
  as(op(org)).post('/api/challans/po-invoice-bulk').send({
    clientGstin,
    pos: pos.map(p => ({ poNumber: p.poNumber, lines: [{ clientSku: '783207', units: p.units }] })),
  })

describe('POST /api/challans/po-invoice-bulk', () => {
  beforeAll(async () => { await connectDB() })

  it('raises one numbered invoice per PO, in the order given', async () => {
    const org = await seedOrg()
    await seedPo(org, 'BULK-A'); await seedPo(org, 'BULK-B'); await seedPo(org, 'BULK-C')
    const res = await raiseBulk(org, [{ poNumber: 'BULK-A', units: 10 }, { poNumber: 'BULK-B', units: 20 }, { poNumber: 'BULK-C', units: 30 }])

    expect(res.status).toBe(200)
    expect(res.body.invoices.map((i: any) => i.poNumber)).toEqual(['BULK-A', 'BULK-B', 'BULK-C'])
    expect(res.body.invoices.map((i: any) => i.invoiceNo)).toEqual(['MS001233', 'MS001234', 'MS001235'])
    expect(res.body.units).toBe(60)
    // 60 units x 120 x 1.05
    expect(res.body.invoiceTotal).toBe(7560)

    // Each PO kept its own challan — nothing was merged.
    expect(await Challan.countDocuments({ orgId: org })).toBe(3)
    for (const po of ['BULK-A', 'BULK-B', 'BULK-C']) {
      const ch = await Challan.findOne({ orgId: org, poNumbers: po }).lean() as any
      expect(ch.status).toBe('dispatched')
      expect(ch.poNumbers).toEqual([po])
      expect(ch.invoiceNo).toBe((await Invoice.findOne({ orgId: org, poNumber: po }).lean() as any).invoiceNo)
    }
  })

  it('serves every invoice back as ONE pdf, and keeps the single-invoice route working', async () => {
    const org = await seedOrg()
    await seedPo(org, 'PDF-A'); await seedPo(org, 'PDF-B')
    const r = await raiseBulk(org, [{ poNumber: 'PDF-A', units: 5 }, { poNumber: 'PDF-B', units: 5 }])
    const ids = r.body.invoiceIds.join(',')

    const combined = await as(op(org)).get(`/api/challans/invoices/pdf?ids=${ids}`)
    expect(combined.status).toBe(200)
    expect(combined.headers['content-type']).toContain('application/pdf')
    expect(combined.body.slice(0, 4).toString()).toBe('%PDF')

    const single = await as(op(org)).get(`/api/challans/invoice/${r.body.invoiceIds[0]}/pdf`)
    expect(single.status).toBe(200)
    // Two invoices is a bigger document than one of them — the second is really in there.
    expect(combined.body.length).toBeGreaterThan(single.body.length)
  })

  it("refuses a PO that isn't this client's, and writes nothing", async () => {
    const org = await seedOrg()
    await seedPo(org, 'MIX-MINE')
    await seedPo(org, 'MIX-THEIRS', 100, 120, GST2)
    const res = await raiseBulk(org, [{ poNumber: 'MIX-MINE', units: 10 }, { poNumber: 'MIX-THEIRS', units: 10 }])

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('po_not_found')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(0)
    expect(await Challan.countDocuments({ orgId: org })).toBe(0)
  })

  it('validates every PO before writing any — one bad PO cancels the whole batch', async () => {
    const org = await seedOrg()
    await seedPo(org, 'VAL-OK')
    await seedPo(org, 'VAL-NOPRICE', 50, null)           // no price -> no tax invoice possible
    const res = await raiseBulk(org, [{ poNumber: 'VAL-OK', units: 10 }, { poNumber: 'VAL-NOPRICE', units: 10 }])

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    expect(res.body.poNumber).toBe('VAL-NOPRICE')        // the operator is told WHICH one
    // VAL-OK was first in the list and still did not ship, and no number was burned.
    expect(await Challan.countDocuments({ orgId: org })).toBe(0)
    expect(await Invoice.countDocuments({ orgId: org })).toBe(0)
  })

  it('cancels the batch when one PO is over what it still owes', async () => {
    const org = await seedOrg()
    await seedPo(org, 'CAP-OK')
    await seedPo(org, 'CAP-SMALL', 20)
    const res = await raiseBulk(org, [{ poNumber: 'CAP-OK', units: 10 }, { poNumber: 'CAP-SMALL', units: 30 }])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(res.body.poNumber).toBe('CAP-SMALL')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(0)
  })

  it('cancels the batch when one PO is already fully shipped — a closed PO is no excuse, the order is', async () => {
    const org = await seedOrg()
    await seedPo(org, 'CLOSED-A', 10)
    await seedPo(org, 'CLOSED-B')
    await raiseBulk(org, [{ poNumber: 'CLOSED-A', units: 10 }])        // closes it
    const res = await raiseBulk(org, [{ poNumber: 'CLOSED-A', units: 1 }, { poNumber: 'CLOSED-B', units: 5 }])

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(await Invoice.countDocuments({ orgId: org })).toBe(1)       // only the first, legitimate one
  })

  it('drops a selected PO with nothing entered against it, rather than failing the batch', async () => {
    const org = await seedOrg()
    await seedPo(org, 'EMPTY-A'); await seedPo(org, 'EMPTY-B')
    const res = await raiseBulk(org, [{ poNumber: 'EMPTY-A', units: 10 }, { poNumber: 'EMPTY-B', units: 0 }])

    expect(res.status).toBe(200)
    expect(res.body.invoices).toHaveLength(1)
    expect(res.body.invoices[0].poNumber).toBe('EMPTY-A')
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'EMPTY-B' }))!.get('status')).toBe('created')
  })

  it('closes each PO the batch finishes off, independently', async () => {
    const org = await seedOrg()
    await seedPo(org, 'CLOSE-FULL', 10)
    await seedPo(org, 'CLOSE-PART', 50)
    await raiseBulk(org, [{ poNumber: 'CLOSE-FULL', units: 10 }, { poNumber: 'CLOSE-PART', units: 20 }])

    expect((await PoDraft.findOne({ orgId: org, poNumber: 'CLOSE-FULL' }))!.get('status')).toBe('completed')
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'CLOSE-PART' }))!.get('status')).toBe('created')
  })

  it('back-dates the dispatch and the invoice with it, and refuses a future date', async () => {
    const org = await seedOrg()
    await seedPo(org, 'DATE-A')
    const past = '2026-09-30'
    const ok = await as(op(org)).post('/api/challans/po-invoice-bulk').send({
      clientGstin: GST, dispatchedAt: past,
      pos: [{ poNumber: 'DATE-A', lines: [{ clientSku: '783207', units: 5 }] }],
    })
    expect(ok.status).toBe(200)
    const ch = await Challan.findOne({ orgId: org, poNumbers: 'DATE-A' }).lean() as any
    expect(new Date(ch.dispatchedAt).toISOString().slice(0, 10)).toBe(past)
    // The invoice carries the same date — the document must say when the goods actually went.
    const inv = await Invoice.findOne({ orgId: org, poNumber: 'DATE-A' }).lean() as any
    expect(new Date(inv.invoiceDate).toISOString().slice(0, 10)).toBe(past)

    await seedPo(org, 'DATE-B')
    const future = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)
    const bad = await as(op(org)).post('/api/challans/po-invoice-bulk').send({
      clientGstin: GST, dispatchedAt: future,
      pos: [{ poNumber: 'DATE-B', lines: [{ clientSku: '783207', units: 5 }] }],
    })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('future_dispatch_date')
    expect(await Invoice.countDocuments({ orgId: org, poNumber: 'DATE-B' })).toBe(0)
  })

  it('rejects a junk or foreign invoice id on the combined pdf', async () => {
    const org = await seedOrg()
    await seedPo(org, 'PDFSEC-A')
    const r = await raiseBulk(org, [{ poNumber: 'PDFSEC-A', units: 5 }])
    expect((await as(op(org)).get('/api/challans/invoices/pdf?ids=notanid')).status).toBe(400)
    expect((await as(op(org)).get('/api/challans/invoices/pdf?ids=')).status).toBe(400)
    // A real id belonging to a DIFFERENT org must not come back in this org's document.
    const other = await seedOrg()
    expect((await as(op(other)).get(`/api/challans/invoices/pdf?ids=${r.body.invoiceIds[0]}`)).status).toBe(404)
  })
})
