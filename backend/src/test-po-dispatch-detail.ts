import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg, makeTask } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PackTally from './models/PackTally'
import Challan from './models/Challan'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

// The per-PO dispatch detail page (spec §2): GET po-dispatch-lines surfaces a live-PackTally
// suggestion per SKU line even before the packing task is marked done, and POST po-draft lets the
// operator commit their own edited quantities — the thing the old completed-jobs-only /eligible flow
// couldn't do (a mostly-packed PO was invisible until the terminal task closed).
describe('GET /api/challans/po-dispatch-lines', () => {
  beforeAll(async () => { await connectDB() })

  it('suggests the live PackTally sum, capped at remaining, even with the task still open', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D1', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'Ragi Flour', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D1', clientGstin: 'G1', clientSku: 'S1',
      status: 'in_progress', packedUnits: 0, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: 'PO-D1', clientGstin: 'G1', units: 100 }] })
    // Terminal task still OPEN — job.packedUnits is 0 (never snapshotted), but real tallies exist.
    await makeTask(org, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'in_progress' })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 42, loggedByName: 'P', addedBy: 'p' })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 18, loggedByName: 'P', addedBy: 'p' })

    const res = await as(op(org)).get('/api/challans/po-dispatch-lines?poNumber=PO-D1&clientGstin=G1')
    expect(res.status).toBe(200)
    expect(res.body.header.poNumber).toBe('PO-D1')
    const line = res.body.lines.find((l: any) => l.jobId === String(job._id))
    expect(line).toBeTruthy()
    expect(line.orderedUnits).toBe(100)
    expect(line.dispatchedUnits).toBe(0)
    expect(line.remainingUnits).toBe(100)
    expect(line.packedSoFar).toBe(60)       // 42 + 18, live — job.packedUnits (0) is NOT what's used
    expect(line.suggestedUnits).toBe(60)    // min(remaining 100, packed 60)
    expect(line.taskOpen).toBe(true)        // still open — a "loose job" the operator could cancel
  })

  it('caps the suggestion at what remains, not the full packed amount', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D2', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D2', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'Ragi Flour', productCategory: 'flour', qty: 50, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D2', clientGstin: 'G1', clientSku: 'S1',
      status: 'completed', packedUnits: 80, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: 'PO-D2', clientGstin: 'G1', units: 50 }] })
    await makeTask(org, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'done' })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 80, loggedByName: 'P', addedBy: 'p' })

    const res = await as(op(org)).get('/api/challans/po-dispatch-lines?poNumber=PO-D2&clientGstin=G1')
    const line = res.body.lines.find((l: any) => l.jobId === String(job._id))
    expect(line.packedSoFar).toBe(80)
    expect(line.suggestedUnits).toBe(50)   // capped at the PO's own remaining, not the full 80 packed
    expect(line.taskOpen).toBe(false)
  })

  it('404s a PO that has no draft', async () => {
    const org = await makeOrg()
    const res = await as(op(org)).get('/api/challans/po-dispatch-lines?poNumber=PO-NONE&clientGstin=G1')
    expect(res.status).toBe(404)
  })
})

describe('POST /api/challans/po-draft', () => {
  beforeAll(async () => { await connectDB() })

  it('creates a draft challan with the operator-entered quantity, not the full packed amount', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D3', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D3', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'Ragi Flour', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D3', clientGstin: 'G1', clientSku: 'S1',
      status: 'in_progress', packedUnits: 0, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: 'PO-D3', clientGstin: 'G1', units: 100 }] })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 60, loggedByName: 'P', addedBy: 'p' })

    // Operator ships only 40, not the full 60 suggested.
    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D3', clientGstin: 'G1', lines: [{ jobId: String(job._id), units: 40 }],
    })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('draft')
    expect(res.body.lines[0].dispatchedUnits).toBe(40)
    expect(res.body.lines[0].unitSellPrice).toBe(50)
    expect(res.body.lines[0].hsn).toBe('1101')

    // Immediately finalizable through the existing, untouched commit path.
    const fin = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(res.body._id)], externalInvoiceNo: 'INV-D3' })
    expect(fin.status).toBe(200)
    expect((await Challan.findById(res.body._id))!.get('status')).toBe('dispatched')
  })

  it('rejects a quantity beyond what the PO still owes', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D4', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D4', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'Ragi Flour', productCategory: 'flour', qty: 20, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D4', clientGstin: 'G1', clientSku: 'S1',
      status: 'in_progress', packedUnits: 0, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: 'PO-D4', clientGstin: 'G1', units: 20 }] })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 30, loggedByName: 'P', addedBy: 'p' })

    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D4', clientGstin: 'G1', lines: [{ jobId: String(job._id), units: 30 }],   // > 20 ordered
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-D4' })).toBe(0)   // nothing written
  })

  it('refuses to draft against an already-closed PO', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D5', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D5', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D5', clientGstin: 'G1', clientSku: 'S1',
      status: 'in_progress', unitSellPrice: 50, gstRate: 5, hsn: '1101', sourceAllocations: [{ poNumber: 'PO-D5', clientGstin: 'G1', units: 10 }] })
    const PoCloseout = (await import('./models/PoCloseout')).default
    await PoCloseout.create({ orgId: org, poNumber: 'PO-D5', clientGstin: 'G1', clientName: 'Acme', closeReason: 'expired',
      closedAt: new Date(), orderedUnits: 10, orderedValue: 500, dispatchedUnits: 0, dispatchedValue: 0, receivedValue: null,
      dispatchGap: 500, reconGap: null, mlotTotal: 500, challanIds: [] })
    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D5', clientGstin: 'G1', lines: [{ jobId: String(job._id), units: 5 }],
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('po_closed')
  })
})
