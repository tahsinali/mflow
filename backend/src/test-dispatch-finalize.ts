import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import { maybeCompletePo } from './services/poExpiry'   // still exported, just no longer auto-called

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
    const bad = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true, externalInvoiceNo: 'INV-1' })
    expect(bad.status).toBe(409); expect(bad.body.error).toBe('validation')
    await over.updateOne({ 'lines.0.dispatchedUnits': 100 })
    const ok = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true, externalInvoiceNo: 'INV-1' })
    expect(ok.status).toBe(200)
    expect((await Challan.findById(over._id))!.get('status')).toBe('dispatched')
    expect((await Challan.findById(over._id))!.get('externalInvoiceNo')).toBe('INV-1')
    expect((await ProductionJob.findById(job._id))!.get('dispatchState')).toBe('dispatched')
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-A' })).not.toBeNull()
  })

  it('captures ewayBillNo alongside externalInvoiceNo', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-EWB', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 10, sourceAllocations: [{ poNumber: 'PO-EWB', clientGstin: 'G1', units: 10 }] })
    const ch = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-EWB'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    const res = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(ch._id)], externalInvoiceNo: 'EXT/7', ewayBillNo: 'EWB999' })
    expect(res.status).toBe(200)
    const reloaded = await Challan.findById(ch._id)
    expect(reloaded!.get('status')).toBe('dispatched')
    expect(reloaded!.get('ewayBillNo')).toBe('EWB999')
    expect(reloaded!.get('externalInvoiceNo')).toBe('EXT/7')
  })

  it('rejects dispatch with no invoice number', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-INV', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 10, sourceAllocations: [{ poNumber: 'PO-INV', clientGstin: 'G1', units: 10 }] })
    const ch = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-INV'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    const blank = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(ch._id)], externalInvoiceNo: '   ' })
    expect(blank.status).toBe(400); expect(blank.body.error).toBe('invoice_required')
    const omitted = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(ch._id)] })
    expect(omitted.status).toBe(400); expect(omitted.body.error).toBe('invoice_required')
    expect((await Challan.findById(ch._id))!.get('status')).toBe('draft')   // untouched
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
    const res = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(priced._id), String(unpriced._id)], close: false, externalInvoiceNo: 'INV-1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    // Proof of atomicity: challan #1 (fully priced, earlier in the loop) must NOT have been dispatched.
    expect((await Challan.findById(priced._id))!.get('status')).toBe('draft')
    expect((await ProductionJob.findById(job1._id))!.get('dispatchState')).not.toBe('dispatched')
  })

  it('eligible excludes jobs whose only PO is closed', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-Z', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-Z', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 50, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-Z', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 50, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-Z', clientGstin: 'G1', units: 50 }] })
    await draft.updateOne({ createdJobIds: [job._id] })
    const before = await as(op(org)).get('/api/challans/eligible')
    expect(before.body.some((j: any) => String(j._id) === String(job._id))).toBe(true)   // has remaining, PO open
    await PoCloseout.create({ orgId: org, poNumber: 'PO-Z', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 50, orderedValue: 0, dispatchedUnits: 0, dispatchedValue: 0, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
    const after = await as(op(org)).get('/api/challans/eligible')
    expect(after.body.some((j: any) => String(j._id) === String(job._id))).toBe(false)   // PO closed → dropped
  })

  it('a fully-dispatched PO auto-closes (all_dispatched) even with close=false', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-K', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', sourcePos: [{ poNumber: 'PO-K', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-K', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 10, sourceAllocations: [{ poNumber: 'PO-K', clientGstin: 'G1', units: 10 }] })
    await draft.updateOne({ createdJobIds: [job._id] })
    const ch = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-K'], status: 'draft', gstMode: 'inter', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(ch._id)], close: false, externalInvoiceNo: 'INV-1' })   // no explicit close…
    expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')                            // …but full dispatch auto-closes it
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-K' })).not.toBeNull()                       // with an all_dispatched snapshot
  })
})
