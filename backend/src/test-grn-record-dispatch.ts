import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import GrnReceipt from './models/GrnReceipt'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const operator = (org: string) => ({ roles: ['supervisor'], orgId: org })

async function seedForgottenDispatch(org: string, po: string, gstin = 'G1') {
  await PoDraft.create({
    orgId: org, poNumber: po, clientName: 'Moksh', clientGstin: gstin, createdBy: 'seed', status: 'created', createdJobIds: [],
    sourcePos: [{ poNumber: po, clientGstin: gstin, lines: [
      { clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5, hsn: 'H1' },
      { clientSku: 'S2', qty: 4, unitPrice: 50, gstRate: 5, hsn: 'H2' },
    ] }],
  })
  await GrnReceipt.create({
    orgId: org, poNumber: po, clientGstin: gstin, clientName: 'Moksh', status: 'reconciled', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'seed', fileHash: `h-${po}`, parsedLines: [
      { clientSku: 'S1', receivedQty: 10 }, { clientSku: 'S2', receivedQty: 4 },
    ] }],
    reconciliation: { lines: [], totalInvoiced: 0, totalReceivedValue: 0, totalValueVariance: 0, hasDiscrepancy: false },
  })
}

describe('POST /api/challans/grn-overview/record-dispatch', () => {
  beforeAll(async () => { await connectDB() })

  it('records the missing dispatch from order lines and reconciles the GRN, leaving the PO open', async () => {
    const org = await makeOrg()
    await seedForgottenDispatch(org, 'PO-A')
    const res = await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-A', clientGstin: 'G1' })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.dispatchedUnits).toBe(14)

    const ch = await Challan.findOne({ orgId: org, poNumbers: 'PO-A' }).lean() as any
    expect(ch).not.toBeNull()
    expect(ch.status).toBe('reconciled')                  // reReconcile flipped it
    expect(ch.externalInvoiceNo).toBe('GRNDISP-PO-A')
    expect(ch.lines.every((l: any) => l.jobId == null)).toBe(true)   // job-less

    const gr = await GrnReceipt.findOne({ orgId: org, poNumber: 'PO-A' }).lean() as any
    expect(gr.reconciliation.totalReceivedValue).toBeGreaterThan(0)  // was ₹0, now real
    expect(gr.reconciliation.hasDiscrepancy).toBe(false)

    // The PO is NOT closed. One PO is commonly delivered over several GRNs, so a GRN coming back says
    // a delivery happened, not that the order is finished — closing here sealed the PO on the first of
    // them. Closure is the fulfilment rule's job (maybeCompletePo), or a manager's.
    const co = await PoCloseout.findOne({ orgId: org, poNumber: 'PO-A', clientGstin: 'G1' }).lean()
    expect(co).toBeNull()
    expect((await PoDraft.findOne({ orgId: org, poNumber: 'PO-A' }).lean() as any).status).toBe('created')
  })

  it('is idempotent — a second call is refused (409)', async () => {
    const org = await makeOrg()
    await seedForgottenDispatch(org, 'PO-B')
    expect((await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-B', clientGstin: 'G1' })).status).toBe(200)
    const res2 = await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-B', clientGstin: 'G1' })
    expect(res2.status).toBe(409)
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-B' })).toBe(1)   // no double challan
  })

  it('refuses (409 has_production_job) when a real packed job for the PO was never dispatched — dispatch that job, not a job-less line', async () => {
    const org = await makeOrg()
    await seedForgottenDispatch(org, 'PO-E')
    // A real production job for this PO got packed but never dispatched. A job-less GRN dispatch would orphan
    // it at "packed" AND leave its finished-goods lot un-deducted (phantom FG). The flow must refuse and route
    // the manager to normal dispatch (/dispatch/new) for that job instead.
    await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-E', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 10 })
    const res = await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-E', clientGstin: 'G1' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('has_production_job')
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-E' })).toBe(0)   // no job-less challan created
  })

  it('refuses (400 no_grn) when the PO has no GRN — never fabricate a dispatch', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-C', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [],
      sourcePos: [{ poNumber: 'PO-C', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 5, unitPrice: 10, gstRate: 5 }] }] })
    const res = await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-C', clientGstin: 'G1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('no_grn')
  })

  it('is manager-only (403 for operators) and validates the body (400)', async () => {
    const org = await makeOrg()
    await seedForgottenDispatch(org, 'PO-D')
    expect((await as(operator(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-D', clientGstin: 'G1' })).status).toBe(403)
    expect((await as(mgr(org)).post('/api/challans/grn-overview/record-dispatch').send({ poNumber: 'PO-D' })).status).toBe(400)
  })
})
