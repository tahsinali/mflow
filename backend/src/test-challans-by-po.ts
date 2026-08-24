import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('GET /api/challans/by-po', () => {
  beforeAll(async () => { await connectDB() })

  it('by-po returns per-challan dispatch events for a PO', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-E', clientGstin: 'G1', clientName: 'Client',
      clientSku: 'S1', status: 'completed', packedUnits: 100, unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-E', clientGstin: 'G1', units: 100 }] })
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-E'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', invoiceNo: 'INV-1',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    const r = await as(op(org)).get('/api/challans/by-po?poNumber=PO-E&clientGstin=G1')
    expect(r.status).toBe(200)
    expect(r.body.dispatches).toHaveLength(1)
    expect(r.body.dispatches[0].dispatchedValue).toBe(1000)   // 10 × 100
    // Per-challan GRN state is retired — received/GRN reconciles at PO level (GrnReceipt), not per challan.
  })
})
