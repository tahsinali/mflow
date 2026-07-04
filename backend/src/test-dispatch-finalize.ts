import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('POST /api/challans/finalize', () => {
  beforeAll(async () => { await connectDB() })

  it('rejects over-ordered, then dispatches + closes on valid close=true', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-A', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 100, sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
    await draft.updateOne({ createdJobIds: [job._id] })
    const over = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 140, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    const bad = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true })
    expect(bad.status).toBe(409); expect(bad.body.error).toBe('validation')
    await over.updateOne({ 'lines.0.dispatchedUnits': 100 })
    const ok = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true })
    expect(ok.status).toBe(200)
    expect((await Challan.findById(over._id))!.get('status')).toBe('dispatched')
    expect((await ProductionJob.findById(job._id))!.get('dispatchState')).toBe('dispatched')
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-A' })).not.toBeNull()
  })

  it('is atomic: a later challan missing pricing must block dispatch of an earlier, fully-priced one', async () => {
    const org = await makeOrg()
    const job1 = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-B1', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 100, sourceAllocations: [{ poNumber: 'PO-B1', clientGstin: 'G1', units: 100 }] })
    const job2 = await ProductionJob.create({ orgId: org, product: 'Y', productCategory: 'flour', qty: 50, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-B2', clientGstin: 'G1', clientSku: 'S2', status: 'completed', packedUnits: 50, sourceAllocations: [{ poNumber: 'PO-B2', clientGstin: 'G1', units: 50 }] })
    // Challan #1: fully priced (unitSellPrice/gstRate/hsn all set).
    const priced = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-B1'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job1._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    // Challan #2: missing pricing (no hsn) — comes AFTER #1 in the batch/loop order.
    const unpriced = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-B2'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job2._id, clientSku: 'S2', dispatchedUnits: 50, unitSellPrice: 100, gstRate: 5, hsn: undefined }] })
    const res = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(priced._id), String(unpriced._id)], close: false })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    // Proof of atomicity: challan #1 (fully priced, earlier in the loop) must NOT have been dispatched.
    expect((await Challan.findById(priced._id))!.get('status')).toBe('draft')
    expect((await ProductionJob.findById(job1._id))!.get('dispatchState')).not.toBe('dispatched')
  })
})
