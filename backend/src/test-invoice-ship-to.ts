import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Invoice from './models/Invoice'
import { snapshotOf } from './services/invoiceIssue'
import { renderInvoicePdf } from './services/invoicePdf'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29SHIPTO0001Z5'
const line = { clientSku: '783207', qty: 100, unitPrice: 120, hsn: '11010000', gstRate: 5 }

// The invoice's Ship To is the delivery address printed on the PO it bills. A merged run holds POs for
// different warehouses, so it must come from the invoice's OWN member PO, not the run.
const seed = async () => {
  const org = await makeOrg()
  await PoDraft.create({
    orgId: org, poNumber: 'PO-A + PO-B', clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED',
    createdBy: 'seed', status: 'created',
    sourcePos: [
      { poNumber: 'PO-A', clientGstin: GST, deliveryAddress: 'Warehouse A\nHoskote, Bengaluru 562114', lines: [line] },
      { poNumber: 'PO-B', clientGstin: GST, deliveryAddress: 'Warehouse B\nNelamangala 562123', lines: [line] },
      { poNumber: 'PO-C', clientGstin: GST, lines: [line] },
    ],
    lines: [{ clientSku: '783207', qty: 300, productLabel: 'NOICE Sharbati Atta 5Kg', packSizeGrams: 5000 }],
  })
  return org
}
const raise = (org: string, poNumber: string) =>
  as(op(org)).post('/api/challans/po-invoice').send({ poNumber, clientGstin: GST, lines: [{ clientSku: '783207', units: 10 }] })

describe('invoice Ship To from the PO delivery address', () => {
  beforeAll(async () => { await connectDB() })

  it("snapshots each member PO's own delivery address", async () => {
    const org = await seed()
    const a = await raise(org, 'PO-A')
    const b = await raise(org, 'PO-B')
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect((await Invoice.findById(a.body.invoiceId).lean() as any).shipTo.address).toBe('Warehouse A\nHoskote, Bengaluru 562114')
    expect((await Invoice.findById(b.body.invoiceId).lean() as any).shipTo.address).toBe('Warehouse B\nNelamangala 562123')
  })

  it('leaves Ship To empty when the PO printed none, and still renders', async () => {
    const org = await seed()
    const c = await raise(org, 'PO-C')
    expect(c.status).toBe(200)
    const inv = await Invoice.findById(c.body.invoiceId).lean() as any
    expect(inv.shipTo?.address ?? null).toBeNull()
    const pdf = await renderInvoicePdf(snapshotOf(inv))
    expect(pdf.slice(0, 4).toString()).toBe('%PDF')
  })

  it('renders the PDF with a Ship To block', async () => {
    const org = await seed()
    const a = await raise(org, 'PO-A')
    const pdf = await as(op(org)).get(`/api/challans/invoice/${a.body.invoiceId}/pdf`)
    expect(pdf.status).toBe(200)
    expect(pdf.body.slice(0, 4).toString()).toBe('%PDF')
  })

  it('prints the Notes typed at dispatch, on every invoice of a batch', async () => {
    const org = await seed()
    const r = await as(op(org)).post('/api/challans/po-invoice-bulk').send({
      clientGstin: GST, notes: '  Deliver to gate 3, Hoskote\nVehicle KA01AB1234  ',
      pos: [{ poNumber: 'PO-A', lines: [{ clientSku: '783207', units: 5 }] }, { poNumber: 'PO-C', lines: [{ clientSku: '783207', units: 5 }] }],
    })
    expect(r.status).toBe(200)
    for (const id of r.body.invoiceIds) {
      expect((await Invoice.findById(id).lean() as any).notes).toBe('Deliver to gate 3, Hoskote\nVehicle KA01AB1234')
    }
    const pdf = await renderInvoicePdf(snapshotOf(await Invoice.findById(r.body.invoiceIds[0]).lean()))
    expect(pdf.slice(0, 4).toString()).toBe('%PDF')
  })

  it('keeps the Notes through a correction unless they are edited, and clears them on blank', async () => {
    const org = await seed()
    const r = await as(op(org)).post('/api/challans/po-invoice').send({
      poNumber: 'PO-A', clientGstin: GST, notes: 'Gate 3', lines: [{ clientSku: '783207', units: 10 }],
    })
    expect(r.status).toBe(200)
    const amend = (body: object) => as(op(org)).post(`/api/challans/po-dispatch/${r.body.challanId}/amend`)
      .send({ lines: [{ clientSku: '783207', units: 8 }], ...body })
    expect((await amend({})).status).toBe(200)
    expect((await Invoice.findById(r.body.invoiceId).lean() as any).notes).toBe('Gate 3')
    expect((await amend({ notes: 'Gate 4' })).status).toBe(200)
    expect((await Invoice.findById(r.body.invoiceId).lean() as any).notes).toBe('Gate 4')
    expect((await amend({ notes: '' })).status).toBe(200)
    expect((await Invoice.findById(r.body.invoiceId).lean() as any).notes ?? null).toBeNull()
  })
})

describe('editable Ship To at dispatch', () => {
  beforeAll(async () => { await connectDB() })

  it('a typed Ship To fills the gap on a PO with none, and is kept on the PO for the next shipment', async () => {
    const org = await seed()
    const r = await as(op(org)).post('/api/challans/po-invoice').send({
      poNumber: 'PO-C', clientGstin: GST, shipTo: '  Moksh DC 4\nHoskote 562114 ', lines: [{ clientSku: '783207', units: 10 }],
    })
    expect(r.status).toBe(200)
    expect((await Invoice.findById(r.body.invoiceId).lean() as any).shipTo.address).toBe('Moksh DC 4\nHoskote 562114')
    const detail = await as(op(org)).get(`/api/challans/po-dispatch-lines?poNumber=PO-C&clientGstin=${GST}`)
    expect(detail.body.header.deliveryAddress).toBe('Moksh DC 4\nHoskote 562114')       // next dispatch starts pre-filled
  })

  it('a typed Ship To overrides the parsed one on THIS invoice only — the PO keeps its parsed address', async () => {
    const org = await seed()
    const r = await as(op(org)).post('/api/challans/po-invoice-bulk').send({
      clientGstin: GST,
      pos: [{ poNumber: 'PO-A', shipTo: 'Different drop, Gate 9', lines: [{ clientSku: '783207', units: 5 }] },
            { poNumber: 'PO-B', lines: [{ clientSku: '783207', units: 5 }] }],
    })
    expect(r.status).toBe(200)
    const [a, b] = await Promise.all(r.body.invoiceIds.map((id: string) => Invoice.findById(id).lean())) as any[]
    expect(a.shipTo.address).toBe('Different drop, Gate 9')
    expect(b.shipTo.address).toBe('Warehouse B\nNelamangala 562123')                      // per PO, not per batch
    const detail = await as(op(org)).get(`/api/challans/po-dispatch-lines?poNumber=PO-A&clientGstin=${GST}`)
    expect(detail.body.header.deliveryAddress).toBe('Warehouse A\nHoskote, Bengaluru 562114')
  })

  it('a correction keeps the Ship To unless it is edited; blank falls back to the PO address', async () => {
    const org = await seed()
    const r = await as(op(org)).post('/api/challans/po-invoice').send({
      poNumber: 'PO-A', clientGstin: GST, shipTo: 'Gate 9 drop', lines: [{ clientSku: '783207', units: 10 }],
    })
    const amend = (body: object) => as(op(org)).post(`/api/challans/po-dispatch/${r.body.challanId}/amend`)
      .send({ lines: [{ clientSku: '783207', units: 8 }], ...body })
    const shipTo = async () => (await Invoice.findById(r.body.invoiceId).lean() as any).shipTo.address
    expect((await amend({})).status).toBe(200)
    expect(await shipTo()).toBe('Gate 9 drop')
    expect((await amend({ shipTo: 'Gate 10 drop' })).status).toBe(200)
    expect(await shipTo()).toBe('Gate 10 drop')
    expect((await amend({ shipTo: '' })).status).toBe(200)
    expect(await shipTo()).toBe('Warehouse A\nHoskote, Bengaluru 562114')
    const detail = await as(op(org)).get(`/api/challans/po-dispatch-lines?poNumber=PO-A&clientGstin=${GST}`)
    expect(detail.body.header.lastDispatch.shipTo).toBe('Warehouse A\nHoskote, Bengaluru 562114')
  })
})
