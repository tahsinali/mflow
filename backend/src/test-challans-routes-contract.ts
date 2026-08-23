import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { anon, as, expectDenied, makeChallan, makeJob } from './test/http'

// L2 route-contract tests for the challan/invoice routes — the money path (strategy-doc risk #3).
// Locks both the security boundary (role tiers, tenant isolation, no cross-org job sourcing) and the
// money-correctness invariants (no dispatch without complete pricing, no tax invoice before dispatch,
// single-client challans) — the rules that keep GST invoices and dispatched value trustworthy.

const ORG_A = 'org-a'
const ORG_B = 'org-b'
// Dispatch operator after the dispatcher-role retirement: supervisors + managers, not packers.
const supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a' }
const packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a' } // no longer a challan operator
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
const millerA = { roles: ['miller'], orgId: ORG_A, uid: 'miller-a' }

const pricedLine = (jobId: mongoose.Types.ObjectId) => ({
  jobId, clientSku: 'SKU-1', dispatchedUnits: 10, unitSellPrice: 50, gstRate: 5, hsn: '1101',
})
const unpricedLine = (jobId: mongoose.Types.ObjectId) => ({
  jobId, clientSku: 'SKU-NOPRICE', dispatchedUnits: 10, // missing unitSellPrice/gstRate/hsn
})

beforeAll(async () => {
  await connectDB()
})

describe('challan routes — auth & role tiers', () => {
  it('rejects unauthenticated create with 401', async () => {
    const res = await anon().post('/api/challans').send({ jobIds: [] })
    expect(res.status).toBe(401)
  })

  it('rejects create by a non-challan role (403)', async () => {
    const res = await as(millerA).post('/api/challans').send({ jobIds: ['x'] })
    expectDenied(res, [403])
  })

  it('rejects create by a packer — dispatch is off packers after the dispatcher-role retirement (403)', async () => {
    const res = await as(packerA).post('/api/challans').send({ jobIds: ['x'] })
    expectDenied(res, [403])
  })

  it('rejects /discrepancies for an operator who is not a manager (supervisor → 403)', async () => {
    const res = await as(supA).get('/api/challans/discrepancies')
    expectDenied(res, [403]) // supervisor can operate dispatch but not manage
  })
})

describe('GRN reconciliation list (#5)', () => {
  it('rejects a non-operator/non-manager (miller → 403)', async () => {
    const res = await as(millerA).get('/api/challans/grn-list')
    expectDenied(res, [403])
  })

  // grn-list now lists per-PO GrnReceipts (reconciliation moved off the challan), not challans.
  it('lists PO GRN receipts with computed values + pagination shape', async () => {
    const ORG = 'org-grn'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-grn' }
    await GrnReceipt.deleteMany({ orgId: ORG })
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-GRN-1', clientGstin: 'G1', clientName: 'Acme', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h1', parsedLines: [] }],
      reconciliation: { lines: [], totalInvoiced: 525, totalReceivedValue: 500, totalValueVariance: 25, hasDiscrepancy: true },
      status: 'discrepancy' })
    const res = await as(pm).get('/api/challans/grn-list')
    expect(res.status).toBe(200)
    expect(res.body.pageSize).toBe(25)
    expect(res.body.rows.length).toBe(1)
    const row = res.body.rows[0]
    expect(row.poNumber).toBe('PO-GRN-1')
    expect(row.grnCount).toBe(1)
    expect(row.dispatchedValue).toBe(525)
    expect(row.grnValue).toBe(500)
    expect(row.variance).toBe(25)
    expect(row.status).toBe('discrepancy')
  })

  it('search filters by PO number', async () => {
    const ORG = 'org-grn-search'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-grn-s' }
    await GrnReceipt.deleteMany({ orgId: ORG })
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-AAA', clientGstin: 'G1', clientName: 'A', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'a', parsedLines: [] }], status: 'awaiting' })
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-BBB', clientGstin: 'G1', clientName: 'B', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'b', parsedLines: [] }], status: 'awaiting' })
    const res = await as(pm).get('/api/challans/grn-list?q=PO-AAA')
    expect(res.status).toBe(200)
    expect(res.body.rows.length).toBe(1)
    expect(res.body.rows[0].poNumber).toBe('PO-AAA')
  })

  it('detail returns the parsed lines of each ingested GRN, and is org-scoped', async () => {
    const ORG = 'org-grn-detail'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-grn-d' }
    const other = { roles: ['plant_manager'], orgId: 'org-grn-other', uid: 'pm-other' }
    await GrnReceipt.deleteMany({ orgId: ORG })
    const rec = await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-DET', clientGstin: 'G1', clientName: 'Acme', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', uploadedByName: 'Op', fileHash: 'd1', fileUrl: 'https://x/f.pdf',
        parsedPoNumber: 'PO-DET', source: 'inbound_email', sourceEmailFrom: 'vendor@x.com',
        parsedLines: [{ clientSku: 'SKU-1', batchCode: 'B7', receivedQty: 10, damagedQty: 1, rejectedQty: null }] }],
      status: 'awaiting' })
    const res = await as(pm).get(`/api/challans/grn-list/${rec._id}`)
    expect(res.status).toBe(200)
    expect(res.body.grns.length).toBe(1)
    expect(res.body.grns[0].source).toBe('inbound_email')
    expect(res.body.grns[0].fileUrl).toBe('https://x/f.pdf')
    expect(res.body.grns[0].parsedLines[0]).toMatchObject({ clientSku: 'SKU-1', batchCode: 'B7', receivedQty: 10, damagedQty: 1 })
    // Another tenant cannot read it.
    const cross = await as(other).get(`/api/challans/grn-list/${rec._id}`)
    expect(cross.status).toBe(404)
  })
})

describe('GRN overview (dispatched-PO universe + GRN join)', () => {
  it('rejects a non-operator/non-manager (miller → 403)', async () => {
    const res = await as(millerA).get('/api/challans/grn-overview')
    expectDenied(res, [403])
  })

  it('classifies every dispatched PO as missing / discrepancy / reconciled', async () => {
    const ORG = 'org-grn-overview'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-ov' }
    await Promise.all([
      PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }),
      ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }),
    ])
    // Three dispatched member POs off one run: PO-MISS (no GRN), PO-DISC (GRN flagged discrepancy), and
    // PO-ZERO (closed, GRN STORED as 'reconciled' but acknowledging ₹0 — the "reconciled but red variance" bug).
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-MISS + PO-DISC + PO-ZERO', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      dispatchTargetDate: new Date('2026-07-04'),
      sourcePos: [
        { poNumber: 'PO-MISS', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
        { poNumber: 'PO-DISC', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
        { poNumber: 'PO-ZERO', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      ] })
    // PO-ZERO: closed snapshot with receivedValue 0 despite a dispatched value; its GRN stored 'reconciled'.
    await PoCloseout.create({ orgId: ORG, poNumber: 'PO-ZERO', clientGstin: 'G1', clientName: 'Acme', closeReason: 'all_dispatched',
      closedAt: new Date('2026-07-04'), orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
      receivedValue: 0, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [] })
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-ZERO', clientGstin: 'G1', clientName: 'Acme', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'ovz', parsedLines: [{ clientSku: 'S1', receivedQty: 100, damagedQty: null, rejectedQty: null }] }],
      reconciliation: { lines: [], totalInvoiced: 0, totalReceivedValue: 0, totalValueVariance: 0, hasDiscrepancy: false },
      status: 'reconciled' })
    const jMiss = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
      poNumber: 'PO-MISS', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-MISS', clientGstin: 'G1', units: 100 }] })
    const jDisc = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-04'), createdBy: 'seed',
      poNumber: 'PO-DISC', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO-DISC', clientGstin: 'G1', units: 100 }] })
    await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-MISS'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
      lines: [{ jobId: jMiss._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
    await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-DISC'], status: 'discrepancy', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
      lines: [{ jobId: jDisc._id, clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }] })
    // GRN on PO-DISC only, marked discrepancy, acknowledging less than dispatched. Parsed lines carry
    // accepted / damaged / rejected units so the quality rollup has something to sum.
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-DISC', clientGstin: 'G1', clientName: 'Acme', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'ov1',
        parsedLines: [{ clientSku: 'S1', receivedQty: 90, damagedQty: 4, rejectedQty: 6 }] }],
      reconciliation: { lines: [], totalInvoiced: 10500, totalReceivedValue: 9000, totalValueVariance: 1500, hasDiscrepancy: true },
      status: 'discrepancy' })

    const res = await as(pm).get('/api/challans/grn-overview')
    expect(res.status).toBe(200)
    const byPo = Object.fromEntries((res.body.rows as any[]).map(r => [r.poNumber, r]))
    expect(byPo['PO-MISS'].grnStatus).toBe('awaiting_grn')   // dispatched, no GRN yet
    expect(byPo['PO-MISS'].receivedValue).toBeNull()
    expect(byPo['PO-MISS'].grnReceiptId).toBeNull()
    expect(byPo['PO-DISC'].grnStatus).toBe('discrepancy')
    expect(byPo['PO-DISC'].grnReceiptId).toBeTruthy()   // drill-down id present
    // Quality unit rollup off the parsed lines (accepted / damaged / rejected).
    expect(byPo['PO-DISC'].accepted.units).toBe(90)
    expect(byPo['PO-DISC'].damaged.units).toBe(4)
    expect(byPo['PO-DISC'].rejected.units).toBe(6)
    // ₹ counterparts: each unit valued at the SKU's order/dispatch price (S1 @ 100), GST-inclusive
    // (gstRate 5, no Organization doc seeded → orgGstin null → gstMode('G1', null) = 'inter' → ×1.05).
    expect(byPo['PO-DISC'].accepted.value).toBe(9450)   // 90 × 100 × 1.05
    expect(byPo['PO-DISC'].damaged.value).toBe(420)     // 4 × 100 × 1.05
    expect(byPo['PO-DISC'].rejected.value).toBe(630)    // 6 × 100 × 1.05
    expect(byPo['PO-MISS'].accepted.units).toBe(0)      // no GRN → no quality data
    // Demand (the funnel top) comes from the PO order line: 100 units × ₹100, GST-inclusive.
    expect(byPo['PO-DISC'].demand.units).toBe(100)
    expect(byPo['PO-DISC'].demand.value).toBe(10500)    // 100 × 100 × 1.05
    // Dispatched comes from the challan: 100 units shipped.
    expect(byPo['PO-DISC'].dispatched.units).toBe(100)
    // The bug fix: a GRN stored 'reconciled' but acknowledging ₹0 against a dispatched value is a
    // discrepancy, not reconciled — the badge is derived from the numbers, never the stale stored flag.
    expect(byPo['PO-ZERO'].grnStatus).toBe('discrepancy')
    expect(byPo['PO-ZERO'].receivedValue).toBe(0)
    expect(byPo['PO-ZERO'].variance).toBe(10500)
    expect(res.body.counts.awaiting_grn).toBeGreaterThanOrEqual(1)
    expect(res.body.counts.discrepancy).toBeGreaterThanOrEqual(2)
    // PO Received (when the order itself entered MFlow, PoDraft.createdAt) — present + a real date.
    expect(byPo['PO-DISC'].poReceivedAt).toBeTruthy()
    expect(new Date(byPo['PO-DISC'].poReceivedAt).getTime()).not.toBeNaN()
    // MLOT: PO-ZERO's closed snapshot seeded mlotTotal 0 (final, never provisional once closed).
    expect(byPo['PO-ZERO'].mlotTotal).toBe(0)
    expect(byPo['PO-ZERO'].mlotProvisional).toBe(false)
    // draftId — the PoDraft to delete via DELETE /po/:id (SO Dispatch's "delete PO + jobs" action).
    expect(byPo['PO-DISC'].draftId).toBeTruthy()
    expect(res.body.moneyAccess).toBe(true)

    // Same data, viewed by a supervisor (no money access): ₹ figures + MLOT are redacted to 0/null,
    // but non-money reconciliation data (status, units, draftId) is untouched.
    const sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-ov' }
    const supRes = await as(sup).get('/api/challans/grn-overview')
    expect(supRes.status).toBe(200)
    expect(supRes.body.moneyAccess).toBe(false)
    const supByPo = Object.fromEntries((supRes.body.rows as any[]).map(r => [r.poNumber, r]))
    expect(supByPo['PO-DISC'].grnStatus).toBe('discrepancy')
    expect(supByPo['PO-DISC'].accepted.units).toBe(90)      // units untouched
    expect(supByPo['PO-DISC'].accepted.value).toBe(0)       // ₹ redacted
    expect(supByPo['PO-DISC'].demand.value).toBe(0)
    expect(supByPo['PO-ZERO'].receivedValue).toBe(0)        // was already 0, stays 0 (not null — a real GRN was in)
    expect(supByPo['PO-MISS'].receivedValue).toBeNull()     // stays null (no GRN), not coerced to 0
    expect(supByPo['PO-ZERO'].mlotTotal).toBeNull()
    expect(supByPo['PO-DISC'].draftId).toBeTruthy()
  })

  it('GST-inclusive values are computed per LINE, not a blended PO-level rate', async () => {
    // Two SKUs on the same PO at different GST rates (5% and 12%) — if the fix ever regresses to
    // applying one rate across the whole PO, this catches it: a blended-rate bug would land on 2100
    // (all @5%) or 2240 (all @12%), neither of which equals the correct per-line sum.
    const ORG = 'org-grn-mixed-gst'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-mix' }
    await Promise.all([PoDraft.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
    await PoDraft.create({ orgId: ORG, poNumber: 'PO-MIX', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      dispatchTargetDate: new Date('2026-07-04'),
      sourcePos: [{ poNumber: 'PO-MIX', clientGstin: 'G1', lines: [
        { clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 },
        { clientSku: 'S2', qty: 10, unitPrice: 100, gstRate: 12 },
      ] }] })
    await GrnReceipt.create({ orgId: ORG, poNumber: 'PO-MIX', clientGstin: 'G1', clientName: 'Acme', isTest: false,
      grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'mix1', parsedLines: [
        { clientSku: 'S1', receivedQty: 10, damagedQty: null, rejectedQty: null },
        { clientSku: 'S2', receivedQty: 10, damagedQty: null, rejectedQty: null },
      ] }],
      reconciliation: { lines: [], totalInvoiced: 0, totalReceivedValue: 0, totalValueVariance: 0, hasDiscrepancy: false },
      status: 'reconciled' })

    const res = await as(pm).get('/api/challans/grn-overview')
    expect(res.status).toBe(200)
    const row = (res.body.rows as any[]).find(r => r.poNumber === 'PO-MIX')
    expect(row).toBeTruthy()
    // No Organization doc seeded → orgGstin null → gstMode('G1', null) = 'inter'.
    // S1: 10×100×1.05 = 1050. S2: 10×100×1.12 = 1120. Sum = 2170.
    expect(row.demand.value).toBe(2170)
    expect(row.accepted.value).toBe(2170)
  })
})

describe('challan routes — multi-tenant isolation', () => {
  it('org A cannot read an org B challan (404)', async () => {
    const cB = await makeChallan(ORG_B)
    const res = await as(supA).get(`/api/challans/${cB._id}`)
    expect(res.status).toBe(404)
  })

  it('org A cannot dispatch an org B challan (404, unchanged)', async () => {
    const cB = await makeChallan(ORG_B, { lines: [pricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(supA).post(`/api/challans/${cB._id}/dispatch`)
    expect(res.status).toBe(404)
    const reloaded = await Challan.findById(cB._id).lean()
    expect(reloaded!.status).toBe('draft') // org B challan not dispatched
  })

  it('cannot build a challan from another tenant job (job_not_found)', async () => {
    const jobB = await makeJob(ORG_B, { clientGstin: '29BBBBB0000B1Z5' })
    const res = await as(supA).post('/api/challans').send({ jobIds: [String(jobB._id)] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('job_not_found') // org-scoped job lookup misses
  })
})

describe('challan routes — money correctness', () => {
  it('blocks dispatch when a line is missing pricing (no invoice number assigned)', async () => {
    const c = await makeChallan(ORG_A, { lines: [unpricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(supA).post(`/api/challans/${c._id}/dispatch`)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    expect(res.body.skus).toContain('SKU-NOPRICE')
    const reloaded = await Challan.findById(c._id).lean()
    expect(reloaded!.status).toBe('draft') // not dispatched
    expect(reloaded!.invoiceNo).toBeUndefined() // no invoice number burned
  })

  it('rejects a challan spanning two clients (mixed_client)', async () => {
    const j1 = await makeJob(ORG_A, { clientGstin: '29AAAAA0000A1Z5' })
    const j2 = await makeJob(ORG_A, { clientGstin: '29CCCCC0000C1Z5' })
    const res = await as(supA).post('/api/challans').send({ jobIds: [String(j1._id), String(j2._id)] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('mixed_client') // single-client invariant for GST correctness
  })

  it('dispatch captures ewayBillNo + externalInvoiceNo from the body', async () => {
    const job = await makeJob(ORG_A, { packedUnits: 10 })
    const c = await makeChallan(ORG_A, { poNumbers: ['PO-E'], lines: [pricedLine(job._id)] })
    const res = await as(supA).post(`/api/challans/${c._id}/dispatch`).send({ ewayBillNo: 'EWB999', externalInvoiceNo: 'EXT/7' })
    expect(res.status).toBe(200)
    const reloaded = await Challan.findById(c._id).lean()
    expect(reloaded!.status).toBe('dispatched')
    expect(reloaded!.ewayBillNo).toBe('EWB999')
    expect(reloaded!.externalInvoiceNo).toBe('EXT/7')
  })
})
