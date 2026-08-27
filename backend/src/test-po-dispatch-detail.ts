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
    const line = res.body.lines.find((l: any) => l.clientSku === 'S1')
    expect(line).toBeTruthy()
    expect(line.orderedUnits).toBe(100)
    expect(line.dispatchedUnits).toBe(0)
    expect(line.remainingUnits).toBe(100)
    expect(line.packedSoFar).toBe(60)       // 42 + 18, live — job.packedUnits (0) is NOT what's used
    expect(line.suggestedUnits).toBe(60)    // min(remaining 100, packed 60)
    expect(line.runs.length).toBe(1)
    expect(line.runs[0].jobId).toBe(String(job._id))
    expect(line.runs[0].taskOpen).toBe(true)   // still open — a "loose run" the operator could cancel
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
    const line = res.body.lines.find((l: any) => l.clientSku === 'S1')
    expect(line.packedSoFar).toBe(80)
    expect(line.suggestedUnits).toBe(50)   // capped at the PO's own remaining, not the full 80 packed
    expect(line.runs[0].taskOpen).toBe(false)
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
      poNumber: 'PO-D3', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 40 }],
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
      poNumber: 'PO-D4', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 30 }],   // > 20 ordered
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
      poNumber: 'PO-D5', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 5 }],
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('po_closed')
  })
})

// The MBFPO162110 shape: one SKU produced by an original run plus the makeup child that covered its
// shortfall. Both jobs carry the SAME sourceAllocations, so they used to surface as two rows each
// claiming the full balance — 294 + 294 committed against a 294-unit order.
describe('one SKU, several production runs', () => {
  beforeAll(async () => { await connectDB() })

  const setup = async (po: string) => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: po, clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: po, clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 294, unitPrice: 50, gstRate: 5 }] }] })
    const common = { orgId: org, product: 'Atta 400g', productCategory: 'flour' as const, qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: po, clientGstin: 'G1', clientSku: 'S1',
      status: 'completed' as const, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: po, clientGstin: 'G1', units: 294 }] }
    const parent = await ProductionJob.create({ ...common, packedUnits: 200, batchCode: 'B1' })
    const child = await ProductionJob.create({ ...common, packedUnits: 150, batchCode: 'B1', parentJobId: parent._id })
    await PackTally.create({ orgId: org, jobId: parent._id, taskType: 'packer_box_and_carton', count: 200, loggedByName: 'P', addedBy: 'p' })
    await PackTally.create({ orgId: org, jobId: child._id, taskType: 'packer_box_and_carton', count: 150, loggedByName: 'P', addedBy: 'p' })
    return { org, parent, child }
  }

  it('collapses both runs into ONE line whose totals are the SKU\'s, not each run\'s', async () => {
    const { org, parent, child } = await setup('PO-D6')
    const res = await as(op(org)).get('/api/challans/po-dispatch-lines?poNumber=PO-D6&clientGstin=G1')
    expect(res.status).toBe(200)
    expect(res.body.lines.length).toBe(1)              // ONE row, not one per job
    const line = res.body.lines[0]
    expect(line.orderedUnits).toBe(294)
    expect(line.remainingUnits).toBe(294)
    expect(line.packedSoFar).toBe(350)                 // 200 + 150 across the two runs
    expect(line.suggestedUnits).toBe(294)              // capped at the order, NOT 350 and NOT 588
    expect(line.runs.map((r: any) => r.jobId)).toEqual([String(parent._id), String(child._id)])  // oldest first
    expect(line.runs[1].isMakeup).toBe(true)
  })

  it('splits one SKU quantity across the runs, oldest first, and can never double-ship', async () => {
    const { org, parent, child } = await setup('PO-D7')
    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D7', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 294 }],
    })
    expect(res.status).toBe(200)
    // 294 drawn as 200 off the original run, then the balance of 94 off the makeup child.
    expect(res.body.lines.map((l: any) => [l.jobId, l.dispatchedUnits]))
      .toEqual([[String(parent._id), 200], [String(child._id), 94]])
    expect(res.body.lines.reduce((s: number, l: any) => s + l.dispatchedUnits, 0)).toBe(294)

    const fin = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(res.body._id)], externalInvoiceNo: 'INV-D7' })
    expect(fin.status).toBe(200)   // and the per-job packed caps at commit are satisfied by the split
  })

  it('rejects more than the order even though the runs together packed more', async () => {
    const { org } = await setup('PO-D8')
    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D8', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 350 }],   // all packed, > 294 ordered
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-D8' })).toBe(0)
  })

  it('rejects more than the runs have actually packed', async () => {
    const org = await makeOrg()
    await PoDraft.create({ orgId: org, poNumber: 'PO-D9', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-D9', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 500, unitPrice: 50, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'Atta', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-08-30'), createdBy: 'seed', poNumber: 'PO-D9', clientGstin: 'G1', clientSku: 'S1',
      status: 'completed', packedUnits: 60, unitSellPrice: 50, gstRate: 5, hsn: '1101',
      sourceAllocations: [{ poNumber: 'PO-D9', clientGstin: 'G1', units: 500 }] })
    await PackTally.create({ orgId: org, jobId: job._id, taskType: 'packer_box_and_carton', count: 60, loggedByName: 'P', addedBy: 'p' })

    const res = await as(op(org)).post('/api/challans/po-draft').send({
      poNumber: 'PO-D9', clientGstin: 'G1', lines: [{ clientSku: 'S1', units: 200 }],   // within the order, beyond what's packed
    })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_packed')
    expect(res.body.availableUnits).toBe(60)
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-D9' })).toBe(0)
  })
})
