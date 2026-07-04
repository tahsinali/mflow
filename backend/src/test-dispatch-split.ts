import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('POST /api/challans/split (remaining + idempotent)', () => {
  beforeAll(async () => { await connectDB() })

  it('prefills remaining after a prior dispatch and replaces stale drafts', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 100, unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
    // 40 already dispatched to PO-A on a prior challan.
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    // A stale leftover draft from an abandoned attempt.
    const stale = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 99, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })

    const r = await as(op(org)).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(r.status).toBe(200)
    expect(r.body.challans).toHaveLength(1)
    expect(r.body.challans[0].lines[0].dispatchedUnits).toBe(60)          // 100 ordered − 40 dispatched
    expect(await Challan.findById(stale._id)).toBeNull()                   // stale draft replaced
  })

  it('DELETE removes a draft but refuses a dispatched challan', async () => {
    const org = await makeOrg()
    const draft = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-D'], status: 'draft', gstMode: 'inter', createdBy: 'seed', lines: [] })
    const done = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-D'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', lines: [] })
    const ok = await as(op(org)).delete(`/api/challans/${draft._id}`)
    expect(ok.status).toBe(200)
    expect(await Challan.findById(draft._id)).toBeNull()
    const no = await as(op(org)).delete(`/api/challans/${done._id}`)
    expect(no.status).toBe(409); expect(no.body.error).toBe('not_draft')
  })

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
    expect(r.body.dispatches[0].grnUploaded).toBe(false)
  })

  it('apportions a partially-packed job across its POs instead of over-filling every PO line', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 60, unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 50 }, { poNumber: 'PO-B', clientGstin: 'G1', units: 50 }] })

    const r = await as(op(org)).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(r.status).toBe(200)
    const challans = r.body.challans as any[]
    const totalUnits = challans.reduce((s, c) => s + c.lines.reduce((s2: number, l: any) => s2 + (Number(l.dispatchedUnits) || 0), 0), 0)
    expect(totalUnits).toBeLessThanOrEqual(60)                            // was 100 (50+50) before the fix
    const byPo = new Map(challans.map(c => [c.poNumbers[0], c.lines[0]?.dispatchedUnits ?? 0]))
    expect(byPo.get('PO-A')).toBeLessThanOrEqual(50)
    expect(byPo.get('PO-B')).toBeLessThanOrEqual(50)
    expect(byPo.get('PO-A')).toBe(50)                                      // first PO gets its full ordered share
    expect(byPo.get('PO-B')).toBe(10)                                      // remainder (60 - 50)
  })
})
