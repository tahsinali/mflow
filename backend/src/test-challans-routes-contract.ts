import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import { anon, as, expectDenied, makeChallan, makeJob } from './test/http'

// L2 route-contract tests for the challan/invoice routes — the money path (strategy-doc risk #3).
// Locks both the security boundary (role tiers, tenant isolation, no cross-org job sourcing) and the
// money-correctness invariants (no dispatch without complete pricing, no tax invoice before dispatch,
// single-client challans) — the rules that keep GST invoices and dispatched value trustworthy.

const ORG_A = 'org-a'
const ORG_B = 'org-b'
const packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a' }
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

  it('rejects /discrepancies for an operator who is not a manager (packer → 403)', async () => {
    const res = await as(packerA).get('/api/challans/discrepancies')
    expectDenied(res, [403]) // packer can operate but not manage
  })
})

describe('GRN reconciliation list (#5)', () => {
  it('rejects a non-operator/non-manager (miller → 403)', async () => {
    const res = await as(millerA).get('/api/challans/grn-list')
    expectDenied(res, [403])
  })

  it('lists dispatched challans (not drafts) with computed dispatched value + pagination shape', async () => {
    const ORG = 'org-grn'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-grn' }
    await makeChallan(ORG, { status: 'draft', challanNo: 'D-1', lines: [pricedLine(new mongoose.Types.ObjectId())] })
    await makeChallan(ORG, { status: 'dispatched', challanNo: 'CH-9', dispatchedAt: new Date(), gstMode: 'inter',
      poNumbers: ['PO-GRN-1'], lines: [pricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(pm).get('/api/challans/grn-list')
    expect(res.status).toBe(200)
    expect(res.body.pageSize).toBe(25)
    // Only the dispatched challan is listed; the draft is excluded.
    expect(res.body.rows.length).toBe(1)
    const row = res.body.rows[0]
    expect(row.challanNo).toBe('CH-9')
    expect(row.poNumbers).toEqual(['PO-GRN-1'])
    expect(row.dispatchedValue).toBe(525) // 10 units × ₹50 + 5% GST
    expect(row.grnValue).toBeNull()       // no GRN uploaded yet
    expect(row.discrepancy).toBeNull()
  })

  it('search filters by PO number', async () => {
    const ORG = 'org-grn-search'
    const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-grn-s' }
    await makeChallan(ORG, { status: 'dispatched', challanNo: 'A', dispatchedAt: new Date(), poNumbers: ['PO-AAA'], lines: [pricedLine(new mongoose.Types.ObjectId())] })
    await makeChallan(ORG, { status: 'dispatched', challanNo: 'B', dispatchedAt: new Date(), poNumbers: ['PO-BBB'], lines: [pricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(pm).get('/api/challans/grn-list?q=PO-AAA')
    expect(res.status).toBe(200)
    expect(res.body.rows.length).toBe(1)
    expect(res.body.rows[0].challanNo).toBe('A')
  })
})

describe('challan routes — multi-tenant isolation', () => {
  it('org A cannot read an org B challan (404)', async () => {
    const cB = await makeChallan(ORG_B)
    const res = await as(packerA).get(`/api/challans/${cB._id}`)
    expect(res.status).toBe(404)
  })

  it('org A cannot dispatch an org B challan (404, unchanged)', async () => {
    const cB = await makeChallan(ORG_B, { lines: [pricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(packerA).post(`/api/challans/${cB._id}/dispatch`)
    expect(res.status).toBe(404)
    const reloaded = await Challan.findById(cB._id).lean()
    expect(reloaded!.status).toBe('draft') // org B challan not dispatched
  })

  it('org A cannot fetch an org B invoice PDF (404, no document)', async () => {
    const cB = await makeChallan(ORG_B, { status: 'dispatched', invoiceNo: 'INV-B-1' })
    const res = await as(packerA).get(`/api/challans/${cB._id}/invoice.pdf`)
    expect(res.status).toBe(404)
    expect(res.headers['content-type'] ?? '').not.toMatch(/pdf/)
  })

  it('cannot build a challan from another tenant job (job_not_found)', async () => {
    const jobB = await makeJob(ORG_B, { clientGstin: '29BBBBB0000B1Z5' })
    const res = await as(packerA).post('/api/challans').send({ jobIds: [String(jobB._id)] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('job_not_found') // org-scoped job lookup misses
  })
})

describe('challan routes — money correctness', () => {
  it('blocks dispatch when a line is missing pricing (no invoice number assigned)', async () => {
    const c = await makeChallan(ORG_A, { lines: [unpricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(packerA).post(`/api/challans/${c._id}/dispatch`)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('pricing_missing')
    expect(res.body.skus).toContain('SKU-NOPRICE')
    const reloaded = await Challan.findById(c._id).lean()
    expect(reloaded!.status).toBe('draft') // not dispatched
    expect(reloaded!.invoiceNo).toBeUndefined() // no invoice number burned
  })

  it('refuses a tax invoice PDF before dispatch (not_dispatched)', async () => {
    const c = await makeChallan(ORG_A, { status: 'draft', lines: [pricedLine(new mongoose.Types.ObjectId())] })
    const res = await as(packerA).get(`/api/challans/${c._id}/invoice.pdf`)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('not_dispatched')
  })

  it('rejects a challan spanning two clients (mixed_client)', async () => {
    const j1 = await makeJob(ORG_A, { clientGstin: '29AAAAA0000A1Z5' })
    const j2 = await makeJob(ORG_A, { clientGstin: '29CCCCC0000C1Z5' })
    const res = await as(packerA).post('/api/challans').send({ jobIds: [String(j1._id), String(j2._id)] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('mixed_client') // single-client invariant for GST correctness
  })

  it('dispatch captures ewayBillNo + externalInvoiceNo from the body', async () => {
    const job = await makeJob(ORG_A, { packedUnits: 10 })
    const c = await makeChallan(ORG_A, { poNumbers: ['PO-E'], lines: [pricedLine(job._id)] })
    const res = await as(packerA).post(`/api/challans/${c._id}/dispatch`).send({ ewayBillNo: 'EWB999', externalInvoiceNo: 'EXT/7' })
    expect(res.status).toBe(200)
    const reloaded = await Challan.findById(c._id).lean()
    expect(reloaded!.status).toBe('dispatched')
    expect(reloaded!.ewayBillNo).toBe('EWB999')
    expect(reloaded!.externalInvoiceNo).toBe('EXT/7')
  })
})
