import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

// Dispatch is recorded against the PO. The page lists what the PO ordered, the operator types how
// many are going out now and which batch they came from, and the only ceiling is what the order still
// owes. No production job is consulted anywhere in this flow — a SKU with no job behind it dispatches
// exactly like one that has three.
//
// This replaces a suite built on production caps (packed-so-far per run, oldest-first allocation
// across runs). Those caps are why dispatch stopped being recorded on the floor: jobs sat untouched,
// so their packed count stayed 0, so nothing could ship. Goods left anyway and the books diverged.

const mkPo = (org: string, poNumber: string, lines: { clientSku: string; qty: number; unitPrice?: number }[]) =>
  PoDraft.create({
    orgId: org, poNumber, clientGstin: 'G1', clientName: 'Acme', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber, clientGstin: 'G1', lines: lines.map(l => ({ clientSku: l.clientSku, qty: l.qty, unitPrice: l.unitPrice ?? 50, hsn: '1101', gstRate: 5 })) }],
    lines: lines.map(l => ({ clientSku: l.clientSku, qty: l.qty, productLabel: `Label ${l.clientSku}`, packSizeGrams: 1000 })),
  })

const getLines = (org: string, poNumber: string) =>
  as(op(org)).get(`/api/challans/po-dispatch-lines?poNumber=${poNumber}&clientGstin=G1`)

describe('GET /api/challans/po-dispatch-lines', () => {
  beforeAll(async () => { await connectDB() })

  it('lists what the PO ordered even though no job exists for any of it', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N1', [{ clientSku: 'S1', qty: 100 }, { clientSku: 'S2', qty: 40 }])

    const res = await getLines(org, 'PO-N1')
    expect(res.status).toBe(200)
    expect(res.body.lines).toHaveLength(2)

    const s1 = res.body.lines.find((l: any) => l.clientSku === 'S1')
    expect(s1.orderedUnits).toBe(100)
    expect(s1.dispatchedUnits).toBe(0)
    expect(s1.remainingUnits).toBe(100)
    expect(s1.suggestedUnits).toBe(100)   // pre-fill the whole balance; the operator edits it down
    expect(s1.productLabel).toBe('Label S1 1Kg')   // product + pack size: the SKU's name, not the bare product
    expect(s1.unitSellPrice).toBe(50)     // price comes off the PO, not a job
    expect(s1.hsn).toBe('1101')
    expect(s1.packSizeGrams).toBe(1000)
  })

  it('nets what has already gone out', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N2', [{ clientSku: 'S1', qty: 100 }])
    await Challan.create({
      orgId: org, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-N2'], status: 'dispatched',
      dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 50 }],
    })

    const line = (await getLines(org, 'PO-N2')).body.lines[0]
    expect(line.dispatchedUnits).toBe(30)
    expect(line.remainingUnits).toBe(70)
    expect(line.suggestedUnits).toBe(70)
  })

  it('shows a fully delivered SKU with nothing left to send', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N3', [{ clientSku: 'S1', qty: 25 }])
    await Challan.create({
      orgId: org, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-N3'], status: 'dispatched',
      dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ clientSku: 'S1', dispatchedUnits: 25, unitSellPrice: 50 }],
    })

    const line = (await getLines(org, 'PO-N3')).body.lines[0]
    expect(line.remainingUnits).toBe(0)
    expect(line.suggestedUnits).toBe(0)
  })

  it('404s a PO that has no draft', async () => {
    const org = await makeOrg()
    expect((await getLines(org, 'PO-NONE')).status).toBe(404)
  })
})

describe('POST /api/challans/po-draft', () => {
  beforeAll(async () => { await connectDB() })

  const draft = (org: string, poNumber: string, lines: unknown[]) =>
    as(op(org)).post('/api/challans/po-draft').send({ poNumber, clientGstin: 'G1', lines })

  it('books a part shipment with the batch code the operator typed', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N4', [{ clientSku: 'S1', qty: 100 }])

    const res = await draft(org, 'PO-N4', [{ clientSku: 'S1', units: 40, batchCode: 'SH-0412' }])
    expect(res.status).toBe(200)
    expect(res.body.lines).toHaveLength(1)

    const l = res.body.lines[0]
    expect(l.dispatchedUnits).toBe(40)             // 40 of 100 — partial is ordinary
    expect(l.batchCode).toBe('SH-0412')            // the recall handle, typed by hand
    expect(l.jobId ?? null).toBeNull()             // no production job anywhere in this
    expect(l.unitSellPrice).toBe(50)
    expect(l.hsn).toBe('1101')
    expect(l.dispatchedWeightKg).toBe(40)          // 40 x 1000g

    // ...and it commits through the normal path.
    const fin = await as(op(org)).post('/api/challans/finalize')
      .send({ challanIds: [String(res.body._id)], externalInvoiceNo: 'INV-N4' })
    expect(fin.status).toBe(200)
    expect((await Challan.findById(res.body._id))!.get('status')).toBe('dispatched')
  })

  it('lets the rest follow in a second shipment', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N5', [{ clientSku: 'S1', qty: 100 }])

    const first = await draft(org, 'PO-N5', [{ clientSku: 'S1', units: 60, batchCode: 'B-1' }])
    await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(first.body._id)], externalInvoiceNo: 'INV-1' })

    const line = (await getLines(org, 'PO-N5')).body.lines[0]
    expect(line.remainingUnits).toBe(40)

    const second = await draft(org, 'PO-N5', [{ clientSku: 'S1', units: 40, batchCode: 'B-2' }])
    expect(second.status).toBe(200)
    expect(second.body.lines[0].batchCode).toBe('B-2')   // each shipment carries its own batch
  })

  it('refuses more than the PO still owes', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N6', [{ clientSku: 'S1', qty: 20 }])

    const res = await draft(org, 'PO-N6', [{ clientSku: 'S1', units: 30 }])
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('exceeds_remaining')
    expect(res.body.remainingUnits).toBe(20)
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-N6' })).toBe(0)   // nothing written
  })

  it('accepts a shipment with no batch code rather than blocking it', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N7', [{ clientSku: 'S1', qty: 10 }])

    const res = await draft(org, 'PO-N7', [{ clientSku: 'S1', units: 10 }])
    expect(res.status).toBe(200)
    expect(res.body.lines[0].batchCode ?? null).toBeNull()
  })

  it('rejects a SKU that is not on the PO', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N8', [{ clientSku: 'S1', qty: 10 }])

    const res = await draft(org, 'PO-N8', [{ clientSku: 'NOPE', units: 5 }])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('sku_not_on_po')
  })

  it('refuses to draft against an already-closed PO', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-N9', [{ clientSku: 'S1', qty: 10 }])
    const PoCloseout = (await import('./models/PoCloseout')).default
    await PoCloseout.create({ orgId: org, poNumber: 'PO-N9', clientGstin: 'G1', clientName: 'Acme', closeReason: 'expired',
      closedAt: new Date(), orderedUnits: 10, orderedValue: 500, dispatchedUnits: 0, dispatchedValue: 0, receivedValue: null,
      dispatchGap: 500, reconGap: null, mlotTotal: 500, challanIds: [] })

    const res = await draft(org, 'PO-N9', [{ clientSku: 'S1', units: 5 }])
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('po_closed')
  })
})

// What the client's GRNs acknowledge, alongside what we sent — so the person dispatching can see
// whether the last shipment landed. Deliberately NOT a driver of what to send next: a GRN that is
// merely late would otherwise read as goods to re-ship.
describe('po-dispatch-lines: the Received column', () => {
  beforeAll(async () => { await connectDB() })

  const GrnReceipt = () => import('./models/GrnReceipt').then(m => m.default)

  it('is null before any GRN — not zero, which would read as "they received nothing"', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-R1', [{ clientSku: 'S1', qty: 50 }])
    expect((await getLines(org, 'PO-R1')).body.lines[0].receivedUnits).toBeNull()
  })

  it('shows what the GRNs acknowledge, summed across all of them', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-R2', [{ clientSku: 'S1', qty: 100 }])
    await Challan.create({ orgId: org, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-R2'],
      status: 'dispatched', dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 50 }] })
    const GR = await GrnReceipt()
    await GR.create({ orgId: org, poNumber: 'PO-R2', clientGstin: 'G1', clientName: 'Acme',
      grns: [], reconciliation: { lines: [{ clientSku: 'S1', dispatchedUnits: 100, receivedUnits: 90, qtyStatus: 'short' }] } })

    const line = (await getLines(org, 'PO-R2')).body.lines[0]
    expect(line.receivedUnits).toBe(90)
    expect(line.dispatchedUnits).toBe(100)
    // The shortfall does NOT reopen the line: the order was filled, 10 units are a discrepancy to
    // settle commercially, not stock to send again.
    expect(line.remainingUnits).toBe(0)
    expect(line.suggestedUnits).toBe(0)
  })

  it('a zero-receipt GRN reads as 0, distinct from no GRN at all', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-R3', [{ clientSku: 'S1', qty: 10 }])
    const GR = await GrnReceipt()
    await GR.create({ orgId: org, poNumber: 'PO-R3', clientGstin: 'G1', clientName: 'Acme',
      grns: [], reconciliation: { lines: [{ clientSku: 'S1', dispatchedUnits: 10, receivedUnits: 0, qtyStatus: 'not_received' }] } })
    expect((await getLines(org, 'PO-R3')).body.lines[0].receivedUnits).toBe(0)
  })
})

// A dispatch the client GRN'd short can go out again on a fresh invoice (Shobhit 2026-12-03): we're on the
// hook for stock that never landed, and re-shipping it needs a new tax invoice. Only a GRN pinned to a dispatch
// frees its gap — a late or unattributed GRN never reads as goods to re-ship.
describe('po-dispatch-lines: re-shipping a GRN shortfall', () => {
  beforeAll(async () => { await connectDB() })

  const GrnReceipt = () => import('./models/GrnReceipt').then(m => m.default)
  const ship = (org: string, poNumber: string, units: number) => Challan.create({
    orgId: org, clientGstin: 'G1', clientName: 'Acme', poNumbers: [poNumber], status: 'dispatched',
    dispatchedAt: new Date(), createdBy: 'seed', lines: [{ clientSku: 'S1', dispatchedUnits: units, unitSellPrice: 50 }],
  })
  const grn = (challanIds: unknown[], receivedQty: number) => ({
    uploadedAt: new Date(), uploadedBy: 'seed', fileHash: `h${Math.random()}`, challanIds,
    matchedBy: challanIds.length ? 'invoice_no' : null, parsedLines: [{ clientSku: 'S1', receivedQty }],
  })
  const draft = (org: string, poNumber: string, units: number) =>
    as(op(org)).post('/api/challans/po-draft').send({ poNumber, clientGstin: 'G1', lines: [{ clientSku: 'S1', units }] })

  it('frees the short units as headroom, without pre-filling them', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-S1', [{ clientSku: 'S1', qty: 100 }])
    const a = await ship(org, 'PO-S1', 100)
    const GR = await GrnReceipt()
    await GR.create({ orgId: org, poNumber: 'PO-S1', clientGstin: 'G1', grns: [grn([a._id], 50)] })

    const line = (await getLines(org, 'PO-S1')).body.lines[0]
    expect(line.grnShortUnits).toBe(50)
    expect(line.remainingUnits).toBe(50)
    expect(line.suggestedUnits).toBe(0)   // typed on purpose, never pre-filled

    expect((await draft(org, 'PO-S1', 51)).status).toBe(409)
    expect((await draft(org, 'PO-S1', 50)).status).toBe(200)
  })

  it('a re-ship uses the headroom up; only its own short GRN frees more', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-S2', [{ clientSku: 'S1', qty: 100 }])
    const a = await ship(org, 'PO-S2', 100)
    const GR = await GrnReceipt()
    await GR.create({ orgId: org, poNumber: 'PO-S2', clientGstin: 'G1', grns: [grn([a._id], 50)] })
    const b = await ship(org, 'PO-S2', 50)

    // B is in transit: no GRN covers it, so it isn't short.
    expect((await getLines(org, 'PO-S2')).body.lines[0].remainingUnits).toBe(0)

    await GR.updateOne({ orgId: org, poNumber: 'PO-S2' }, { $push: { grns: grn([b._id], 40) } })
    const line = (await getLines(org, 'PO-S2')).body.lines[0]
    expect(line.grnShortUnits).toBe(60)   // cumulative: A short 50 (already re-shipped as B) + B short 10
    expect(line.remainingUnits).toBe(10)
  })

  it('a GRN not pinned to any dispatch frees nothing', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-S3', [{ clientSku: 'S1', qty: 100 }])
    await ship(org, 'PO-S3', 100)
    const GR = await GrnReceipt()
    await GR.create({ orgId: org, poNumber: 'PO-S3', clientGstin: 'G1', grns: [grn([], 50)] })

    const line = (await getLines(org, 'PO-S3')).body.lines[0]
    expect(line.grnShortUnits).toBe(0)
    expect(line.remainingUnits).toBe(0)
  })
})
