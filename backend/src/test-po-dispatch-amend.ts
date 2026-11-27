import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import Invoice from './models/Invoice'
import ClientTerms from './models/ClientTerms'
import Organization from './models/Organization'
import AccountEntry from './models/AccountEntry'
import GrnReceipt from './models/GrnReceipt'
import PoCloseout from './models/PoCloseout'

// Correcting a dispatch keyed in wrong — 120 units where 12 were meant. The correction is made in
// place and KEEPS the MS number, which is only safe while nothing else has acted on the document.
// Most of what follows is the guards that decide "safe".

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29VERIFY0001Z5'

const seedOrg = async () => {
  const org = await makeOrg()
  await Organization.updateOne({ slug: org }, { $set: { company: {
    legalName: 'Rainier Foods and Health Private Limited', gstin: '29AANCR7941R1Z5',
  } } })
  await ClientTerms.create({ orgId: org, clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', createdBy: 'seed' })
  return org
}
const seedPo = (org: string, poNumber: string, qty = 100) =>
  PoDraft.create({
    orgId: org, poNumber, clientGstin: GST, clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED',
    createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber, clientGstin: GST, lines: [{ clientSku: '783207', qty, unitPrice: 100, hsn: '11010000', gstRate: 5 }] }],
    lines: [{ clientSku: '783207', qty, productLabel: 'NOICE Sharbati Atta 5Kg', packSizeGrams: 5000 }],
  })
const raise = (org: string, poNumber: string, units: number) =>
  as(op(org)).post('/api/challans/po-invoice').send({ poNumber, clientGstin: GST, lines: [{ clientSku: '783207', units }] })
const amend = (org: string, challanId: string, units: number, extra: Record<string, unknown> = {}) =>
  as(op(org)).post(`/api/challans/po-dispatch/${challanId}/amend`).send({ lines: [{ clientSku: '783207', units }], ...extra })

describe('POST /api/challans/po-dispatch/:id/amend', () => {
  beforeAll(async () => { await connectDB() })

  it('corrects the quantity and keeps the SAME invoice number', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-1', 200)
    const r = await raise(org, 'AM-1', 120)                 // the typo
    expect(r.body.invoiceNo).toBe('MS001233')

    const a = await amend(org, r.body.challanId, 12)
    expect(a.status).toBe(200)
    expect(a.body.invoiceNo).toBe('MS001233')               // same number, not a new one
    expect(a.body.invoiceId).toBe(r.body.invoiceId)         // and the same document
    expect(a.body.units).toBe(12)

    const ch = await Challan.findById(r.body.challanId).lean() as any
    expect(ch.lines[0].dispatchedUnits).toBe(12)
    expect(ch.amendedBy).toBeTruthy()

    const inv = await Invoice.findById(r.body.invoiceId).lean() as any
    expect(inv.lines[0].quantity).toBe(12)
    expect(inv.lines[0].totalTaxableValue).toBe(1200)       // 12 x 100
    expect(inv.taxableTotal).toBe(1200)
    expect(inv.taxTotal).toBe(60)                           // 5%
    expect(inv.invoiceTotal).toBe(1260)
    expect(inv.amendedAt).toBeTruthy()
    // No second invoice was born, and the series did not move on.
    expect(await Invoice.countDocuments({ orgId: org })).toBe(1)
  })

  it('restates the receivable to the corrected value', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-AR')
    const r = await raise(org, 'AM-AR', 100)
    const before = await AccountEntry.findOne({ orgId: org, 'source.kind': 'challan' }).lean() as any
    expect(before.amount).toBe(10500)                       // 100 x 100 x 1.05

    await amend(org, r.body.challanId, 10)
    const after = await AccountEntry.findOne({ orgId: org, 'source.kind': 'challan' }).lean() as any
    expect(after.amount).toBe(1050)
    expect(after.status).toBe('open')
    // Restated, not duplicated.
    expect(await AccountEntry.countDocuments({ orgId: org, 'source.kind': 'challan' })).toBe(1)
  })

  it('frees the units back up on the PO so the rest can still ship', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-CAP', 100)
    const r = await raise(org, 'AM-CAP', 100)               // typo: shipped the lot
    await amend(org, r.body.challanId, 10)
    const lines = await as(op(org)).get(`/api/challans/po-dispatch-lines?poNumber=AM-CAP&clientGstin=${GST}`)
    expect(lines.body.lines[0].dispatchedUnits).toBe(10)
    expect(lines.body.lines[0].remainingUnits).toBe(90)
  })

  it('can also correct UPWARDS, within what the order allows', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-UP', 100)
    const r = await raise(org, 'AM-UP', 12)
    // 12 -> 20 must not read as 32 against the order and trip the cap it is already inside.
    expect((await amend(org, r.body.challanId, 20)).status).toBe(200)
    // ...but the order's own ceiling still holds.
    const over = await amend(org, r.body.challanId, 140)
    expect(over.status).toBe(409)
    expect(over.body.error).toBe('exceeds_remaining')
    expect(over.body.remainingUnits).toBe(100)              // headroom = the whole order
  })

  it('re-opens a PO its correction has taken back below the ordered quantity', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-CLOSE', 50)
    const r = await raise(org, 'AM-CLOSE', 50)              // delivers it all -> PO closes
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'AM-CLOSE' }))!.get('status')).toBe('completed')

    const a = await amend(org, r.body.challanId, 5)
    expect(a.status).toBe(200)
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'AM-CLOSE' }))!.get('status')).toBe('created')
    // The close-out snapshot has to go too — isPoClosed() is just "does one exist", so a stale one
    // would keep blocking the remaining 45 units from ever shipping.
    expect(await PoCloseout.countDocuments({ orgId: org, poNumber: 'AM-CLOSE' })).toBe(0)
    expect((await raise(org, 'AM-CLOSE', 45)).status).toBe(200)
  })

  it('still closes a PO when the correction completes it', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-FILL', 50)
    const r = await raise(org, 'AM-FILL', 5)
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'AM-FILL' }))!.get('status')).toBe('created')
    await amend(org, r.body.challanId, 50)
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'AM-FILL' }))!.get('status')).toBe('completed')
  })

  it('can back-date the correction, and refuses a future date', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-DATE')
    const r = await raise(org, 'AM-DATE', 10)
    expect((await amend(org, r.body.challanId, 8, { dispatchedAt: '2026-09-15' })).status).toBe(200)
    const inv = await Invoice.findById(r.body.invoiceId).lean() as any
    expect(new Date(inv.invoiceDate).toISOString().slice(0, 10)).toBe('2026-09-15')

    const future = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)
    expect((await amend(org, r.body.challanId, 7, { dispatchedAt: future })).body.error).toBe('future_dispatch_date')
  })

  it('keeps the original dispatch time when the correction sends back the same day', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-TIME')
    const r = await raise(org, 'AM-TIME', 10)
    const before = (await Challan.findById(r.body.challanId).lean() as any).dispatchedAt as Date
    const sameDay = new Date(before.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10)
    expect((await amend(org, r.body.challanId, 8, { dispatchedAt: sameDay })).status).toBe(200)
    const after = await Challan.findById(r.body.challanId).lean() as any
    expect(new Date(after.dispatchedAt).getTime()).toBe(before.getTime())
    expect(after.amendedAt).toBeTruthy()
  })

  // ── The guards ────────────────────────────────────────────────────────────────────────────────

  const upload = (uploadedAt: Date, extra: Record<string, unknown> = {}) =>
    ({ uploadedAt, uploadedBy: 'seed', fileHash: `h${uploadedAt.getTime()}`, parsedLines: [{ clientSku: '783207', receivedQty: 50 }], ...extra })

  it('refuses once a GRN has come in after the dispatch', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-GRN')
    const r = await raise(org, 'AM-GRN', 100)
    await GrnReceipt.create({ orgId: org, poNumber: 'AM-GRN', clientGstin: GST, grns: [upload(new Date(Date.now() + 60_000))] })

    const a = await amend(org, r.body.challanId, 10)
    expect(a.status).toBe(409)
    expect(a.body.error).toBe('amend_grn_received')
    expect((await Challan.findById(r.body.challanId).lean() as any).lines[0].dispatchedUnits).toBe(100)
  })

  it('refuses when a GRN names this invoice, even one dated before it', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-GRN2')
    const r = await raise(org, 'AM-GRN2', 100)
    await GrnReceipt.create({ orgId: org, poNumber: 'AM-GRN2', clientGstin: GST, grns: [upload(new Date(Date.now() - 86_400_000), { parsedInvoiceNos: [r.body.invoiceNo] })] })
    const a = await amend(org, r.body.challanId, 10)
    expect(a.status).toBe(409)
    expect(a.body.error).toBe('amend_grn_received')
  })

  it('corrects a dispatch raised after the PO\'s only GRN came in (MS001591)', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-LATE')
    await GrnReceipt.create({ orgId: org, poNumber: 'AM-LATE', clientGstin: GST, status: 'discrepancy', grns: [upload(new Date(Date.now() - 86_400_000))] })
    const r = await raise(org, 'AM-LATE', 100)
    await Challan.updateOne({ _id: r.body.challanId }, { $set: { status: 'discrepancy' } })
    const a = await amend(org, r.body.challanId, 60)
    expect(a.status).toBe(200)
    expect((await Challan.findById(r.body.challanId).lean() as any).lines[0].dispatchedUnits).toBe(60)
    expect((await Invoice.findOne({ orgId: org, challanId: r.body.challanId }).lean() as any).invoiceNo).toBe(r.body.invoiceNo)
  })

  it('refuses once accounts have settled the receivable', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-PAID')
    const r = await raise(org, 'AM-PAID', 100)
    await AccountEntry.updateOne({ orgId: org, 'source.kind': 'challan' }, { $set: { status: 'settled' } })

    const a = await amend(org, r.body.challanId, 10)
    expect(a.status).toBe(409)
    expect(a.body.error).toBe('amend_ar_settled')
    expect(a.body.arStatus).toBe('settled')
    // The settled entry was NOT silently reopened — which is what re-running the upsert would do.
    expect((await AccountEntry.findOne({ orgId: org, 'source.kind': 'challan' }).lean() as any).status).toBe('settled')
  })

  it('refuses when a later dispatch exists on the same PO', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-LATER', 100)
    const first = await raise(org, 'AM-LATER', 10)
    await new Promise(r => setTimeout(r, 10))
    await raise(org, 'AM-LATER', 10)                        // a second, later shipment

    const a = await amend(org, first.body.challanId, 5)
    expect(a.status).toBe(409)
    expect(a.body.error).toBe('amend_not_latest')
  })

  it('refuses an unknown challan, a junk id, and another org\'s challan', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-SEC')
    const r = await raise(org, 'AM-SEC', 10)
    expect((await amend(org, 'not-an-id', 5)).status).toBe(400)
    expect((await amend(org, '0'.repeat(24), 5)).status).toBe(404)
    const other = await seedOrg()
    const a = await amend(other, r.body.challanId, 5)
    expect(a.status).toBe(404)
    expect(a.body.error).toBe('challan_not_found')
  })

  it('refuses a SKU that is not on the order, and an empty correction', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-SKU')
    const r = await raise(org, 'AM-SKU', 10)
    const bad = await as(op(org)).post(`/api/challans/po-dispatch/${r.body.challanId}/amend`)
      .send({ lines: [{ clientSku: 'NOPE', units: 5 }] })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('sku_not_on_po')
    expect((await amend(org, r.body.challanId, 0)).body.error).toBe('nothing_to_dispatch')
  })

  it('serves the corrected PDF back, not the original figures', async () => {
    const org = await seedOrg()
    await seedPo(org, 'AM-PDF')
    const r = await raise(org, 'AM-PDF', 100)
    await amend(org, r.body.challanId, 3)
    const pdf = await as(op(org)).get(`/api/challans/invoice/${r.body.invoiceId}/pdf`)
    expect(pdf.status).toBe(200)
    expect(pdf.body.slice(0, 4).toString()).toBe('%PDF')
    // The stored snapshot the PDF renders from is the corrected one.
    const inv = await Invoice.findById(r.body.invoiceId).lean() as any
    expect(inv.lines[0].quantity).toBe(3)
  })
})
