import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'

// Dispatch is bookkeeping-only now: no invoice number is issued, dispatches can be back-dated (late
// record-keeping), and closing is per-PO (the Review page's "fully shipped" checkboxes).
const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

async function seedPo(org: string, po: string, sku: string, units: number, dispatchUnits = units) {
  const draft = await PoDraft.create({ orgId: org, poNumber: po, clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: po, clientGstin: 'G1', lines: [{ clientSku: sku, qty: units, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: org, product: sku, productCategory: 'flour', qty: units, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: po, clientGstin: 'G1', clientSku: sku, status: 'completed', packedUnits: units, sourceAllocations: [{ poNumber: po, clientGstin: 'G1', units }] })
  await draft.updateOne({ createdJobIds: [job._id] })
  const challan = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: [po], status: 'draft', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: job._id, clientSku: sku, dispatchedUnits: dispatchUnits, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
  return { draft, job, challan }
}

describe('dispatch — back-date + no invoice + per-PO close', () => {
  beforeAll(async () => { await connectDB() })

  it('back-dates dispatchedAt AND the FG ledger row, and assigns NO invoice number', async () => {
    const org = await makeOrg()
    const { job, challan } = await seedPo(org, 'PO-BD', 'S1', 20)
    // A production FG lot so recordDispatch writes a "dispatched" ledger row for this job.
    await FinishedGoodsLot.create({ orgId: org, jobId: job._id, source: 'production', clientSku: 'S1', producedQty: 20, createdBy: 'seed' })

    const backDate = '2026-06-15'
    const res = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], dispatchedAt: backDate, externalInvoiceNo: 'INV-1' })
    expect(res.status).toBe(200)

    const saved = await Challan.findById(challan._id)
    expect(saved!.get('status')).toBe('dispatched')
    expect(new Date(saved!.get('dispatchedAt') as Date).toISOString().slice(0, 10)).toBe(backDate)
    expect(saved!.get('invoiceNo')).toBeUndefined() // dispatch no longer issues invoices

    const row = await FinishedGoodsLedger.findOne({ orgId: org, jobId: job._id, reason: 'dispatched' }).lean()
    expect(row).not.toBeNull()
    expect(new Date(row!.createdAt as Date).toISOString().slice(0, 10)).toBe(backDate) // report windows follow this
  })

  it('rejects a future dispatch date and leaves the challan a draft', async () => {
    const org = await makeOrg()
    const { challan } = await seedPo(org, 'PO-FUT', 'S1', 10)
    const res = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(challan._id)], dispatchedAt: new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10) })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('future_dispatch_date')
    expect((await Challan.findById(challan._id))!.get('status')).toBe('draft')
  })

  it('closePoNumbers closes only the selected PO; a partially-dispatched other stays open', async () => {
    const org = await makeOrg()
    // Both PARTIALLY dispatched (5 of 10), so neither auto-closes — this isolates the explicit close.
    const a = await seedPo(org, 'PO-C1', 'S1', 10, 5)
    const b = await seedPo(org, 'PO-C2', 'S2', 10, 5)
    const res = await as(op(org)).post('/api/challans/finalize').send({
      challanIds: [String(a.challan._id), String(b.challan._id)],
      closePoNumbers: ['PO-C1'], externalInvoiceNo: 'INV-1',
    })
    expect(res.status).toBe(200)
    expect(res.body.closed).toBe(1)
    // Both dispatched…
    expect((await Challan.findById(a.challan._id))!.get('status')).toBe('dispatched')
    expect((await Challan.findById(b.challan._id))!.get('status')).toBe('dispatched')
    // …but only PO-C1 closed (PO-C2 is partial, so auto-close doesn't fire either).
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-C1' })).not.toBeNull()
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-C2' })).toBeNull()
    // The closed PO's draft is finalized; the untouched one stays open.
    expect((await PoDraft.findById(a.draft._id))!.get('status')).toBe('completed')
    expect((await PoDraft.findById(b.draft._id))!.get('status')).toBe('created')
  })
})
