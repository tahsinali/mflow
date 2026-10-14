import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Invoice from './models/Invoice'
import ClientTerms from './models/ClientTerms'
import { snapshotOf } from './services/invoiceIssue'
import { renderInvoicePdf } from './services/invoicePdf'
import { applyPoRevision } from './services/poRevision'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29BILLTO0001Z5'
const line = { clientSku: '10223805', qty: 100, unitPrice: 60, hsn: '11010000', gstRate: 5 }
const BILL_A = 'Blink Commerce Pvt Ltd\nTower B, Pioneer Square\nGurugram, Haryana 122002'
const SETUP = 'Old registered address\nfrom Client Setup'

// The invoice's buyer address is the billing address printed on the PO it bills. Client Setup is only
// the fallback — for a PO that prints none, and for every PO parsed before the parser read it.
const seed = async (withSetup: boolean) => {
  const org = await makeOrg()
  await PoDraft.create({
    orgId: org, poNumber: 'PO-A + PO-B', clientGstin: GST, clientName: 'BLINK COMMERCE PRIVATE LIMITED',
    createdBy: 'seed', status: 'created',
    sourcePos: [
      { poNumber: 'PO-A', clientGstin: GST, billingAddress: BILL_A, deliveryAddress: 'Warehouse A', lines: [line] },
      { poNumber: 'PO-B', clientGstin: GST, lines: [line] },
    ],
    lines: [{ clientSku: '10223805', qty: 200, productLabel: 'Sharbati Atta 1Kg', packSizeGrams: 1000 }],
  })
  if (withSetup) await ClientTerms.create({ orgId: org, clientGstin: GST, clientName: 'BLINK COMMERCE PRIVATE LIMITED', address: SETUP })
  return org
}
const raise = (org: string, poNumber: string) =>
  as(op(org)).post('/api/challans/po-invoice').send({ poNumber, clientGstin: GST, lines: [{ clientSku: '10223805', units: 10 }] })
const buyerAddress = async (invoiceId: string) => (await Invoice.findById(invoiceId).lean() as any).buyer?.address ?? null

describe('invoice buyer address from the PO billing address', () => {
  beforeAll(async () => { await connectDB() })

  it("prints the PO's own billing address, even when Client Setup holds a different one", async () => {
    const org = await seed(true)
    const a = await raise(org, 'PO-A')
    expect(a.status).toBe(200)
    expect(await buyerAddress(a.body.invoiceId)).toBe(BILL_A)
    const pdf = await renderInvoicePdf(snapshotOf(await Invoice.findById(a.body.invoiceId).lean()))
    expect(pdf.slice(0, 4).toString()).toBe('%PDF')
  })

  it('falls back to the Client Setup address when the PO printed none', async () => {
    const org = await seed(true)
    const b = await raise(org, 'PO-B')
    expect(b.status).toBe(200)
    expect(await buyerAddress(b.body.invoiceId)).toBe(SETUP)
  })

  it('leaves the address empty when neither has one, and still renders', async () => {
    const org = await seed(false)
    const b = await raise(org, 'PO-B')
    expect(b.status).toBe(200)
    const inv = await Invoice.findById(b.body.invoiceId).lean() as any
    expect(inv.buyer?.address ?? null).toBeNull()
    expect((await renderInvoicePdf(snapshotOf(inv))).slice(0, 4).toString()).toBe('%PDF')
  })
})

describe('a PO revision keeps the member PO addresses', () => {
  beforeAll(async () => { await connectDB() })

  const seedRun = async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({
      orgId: org, status: 'review', poNumber: 'PO-REV', clientName: 'Blink', clientGstin: GST, createdBy: 'seed',
      sourcePos: [{ poNumber: 'PO-REV', clientGstin: GST, billingAddress: BILL_A, deliveryAddress: 'Warehouse A', lines: [line] }],
      lines: [{ ...line, productLabel: 'Sharbati Atta 1Kg', packSizeGrams: 1000 }],
    })
    return { org, draft }
  }
  const revise = (org: string, draft: any, extra: object) => applyPoRevision(org, draft,
    { poNumber: 'PO-REV', clientGstin: GST, lines: [{ ...line, qty: 150 }], dispatchDate: null, expiryDate: null, ...extra }, 'test')

  it('keeps both addresses when the revised PDF prints none', async () => {
    const { org, draft } = await seedRun()
    const r = await revise(org, draft, {})
    expect(r.ok).toBe(true)
    const m = (await PoDraft.findById(draft._id).lean() as any).sourcePos[0]
    expect(m.lines[0].qty).toBe(150)
    expect(m.billingAddress).toBe(BILL_A)
    expect(m.deliveryAddress).toBe('Warehouse A')
  })

  it('takes the new addresses when the revised PDF prints them', async () => {
    const { org, draft } = await seedRun()
    const r = await revise(org, draft, { billingAddress: 'New billing', deliveryAddress: 'Warehouse B' })
    expect(r.ok).toBe(true)
    const m = (await PoDraft.findById(draft._id).lean() as any).sourcePos[0]
    expect(m.billingAddress).toBe('New billing')
    expect(m.deliveryAddress).toBe('Warehouse B')
  })
})
