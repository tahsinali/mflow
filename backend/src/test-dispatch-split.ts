import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoDraft from './models/PoDraft'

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

  it('caps a no-allocation makeup job against the PO order, not packed − siblings (JW-2a bug)', async () => {
    const org = await makeOrg()
    // PO ordered 500 of S1.
    await PoDraft.create({ orgId: org, poNumber: 'PO-M', clientGstin: 'G1', clientName: 'Acme', status: 'created',
      createdBy: 'seed', lines: [{ clientSku: 'S1', qty: 500 }] })
    // Sibling job (the makeup's parent/grandparent) already dispatched 97 for S1 on PO-M. dispatchedToPo
    // only counts lines whose jobId is a real job serving the PO, so the sibling must exist as a job.
    const sibling = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-M', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'dispatched', packedUnits: 97, unitSellPrice: 100, hsn: '1101', gstRate: 5 })
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-M'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: sibling._id, clientSku: 'S1', dispatchedUnits: 97, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    // Makeup job: packed 154 of a 403 target, NO sourceAllocations (single-PO makeup chain).
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-M', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 154, targetUnits: 403, unitSellPrice: 100, hsn: '1101', gstRate: 5 })

    const r = await as(op(org)).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(r.status).toBe(200)
    // min(order-remaining 500−97=403, packed-left 154) = 154 — you can ship all you packed. Was 57 (154−97).
    expect(r.body.challans[0].lines[0].dispatchedUnits).toBe(154)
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
    // Per-challan GRN state is retired — received/GRN reconciles at PO level (GrnReceipt), not per challan.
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

  it('excludes intermediate milling jobs (no pack size, no customer) from Prepare Dispatch', async () => {
    const org = await makeOrg()
    // an intermediate that milled flour for a blend — no PO, no SKU, no pack size, no packed units
    await ProductionJob.create({ orgId: org, product: 'Milling: sp_green_moong', productCategory: 'flour', qty: 50,
      unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', grainVariety: 'sp_green_moong', status: 'completed' })
    // a real packed finished good made to stock (no PO but IS packed) — must still be eligible
    const fg = await ProductionJob.create({ orgId: org, product: 'Sharbati Atta', productCategory: 'flour', qty: 100,
      unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', clientSku: 'S9', status: 'completed',
      packedUnits: 100, packSizeGrams: 1000, unitSellPrice: 100, hsn: '1101', gstRate: 5 })

    const r = await as(op(org)).get('/api/challans/eligible')
    expect(r.status).toBe(200)
    const ids = (r.body as any[]).map(j => String(j._id))
    const products = (r.body as any[]).map(j => j.product)
    expect(products).not.toContain('Milling: sp_green_moong') // intermediate excluded
    expect(ids).toContain(String(fg._id))                     // packed make-to-stock FG kept
  })

  it('merges duplicate lines when a job has two allocations to the same PO (CH/241 dup guard)', async () => {
    const org = await makeOrg()
    // A job whose sourceAllocations list the SAME PO twice — would emit two identical challan lines.
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-D', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 100, packSizeGrams: 1000, unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-D', clientGstin: 'G1', units: 60 }, { poNumber: 'PO-D', clientGstin: 'G1', units: 40 }] })
    const r = await as(op(org)).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(r.status).toBe(200)
    expect(r.body.challans).toHaveLength(1)
    expect(r.body.challans[0].lines).toHaveLength(1)               // merged into one line, not two
    expect(r.body.challans[0].lines[0].dispatchedUnits).toBe(100)  // 60 + 40 summed
  })
})
