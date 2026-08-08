import { beforeAll, describe, expect, it, vi } from 'vitest'

// Mock the Claude PDF parser so /po/upload runs deterministically. parseMock is set per-call with
// mockResolvedValueOnce to simulate uploading PO-A then PO-B.
const { parseMock } = vi.hoisted(() => ({ parseMock: vi.fn() }))
vi.mock('./services/poParse', () => ({ parsePoPdf: parseMock }))

import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, makeJob } from './test/http'

// "Add another PO to this run": at upload time a manager can attach a second PO to an existing run
// (via runId) so the floor produces the combined quantity once. The run is guarded — every member PO
// must share the same client (clientGstin) and the same parsed dispatch date, else the add is refused
// and the run is left untouched. This is the NOICE/Moksh two-warehouse case (one GSTIN, two POs/day).

const pm = (org: string) => ({ roles: ['plant_manager'], orgId: org, uid: 'uid-pm' })

const NOICE = '29AAPCM0407K1Z7'
function parsedPo(overrides: Record<string, unknown> = {}) {
  return {
    poNumber: 'P1', clientName: 'MOKSH ENTERPRISES PRIVATE LIMITED', clientGstin: NOICE,
    dispatchDate: '2026-06-30',
    lines: [{ clientSku: 'SH-1KG', description: 'Sharbati 1kg', qty: 100, unitPrice: 50, hsn: '1101', gstRate: 5 }],
    ...overrides,
  }
}

beforeAll(async () => { await connectDB() })

describe('PO run — add another PO at upload (#run)', () => {
  it('merges a 2nd PO (same client + date) into one run, summing shared-SKU qty', async () => {
    const org = 'org-run-merge'
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'P1' }))
    const r1 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'bWVyZ2UtYQ==' })
    expect(r1.status).toBe(200)
    const runId = r1.body._id
    expect(r1.body.sourcePos).toHaveLength(1)
    expect(r1.body.poNumber).toBe('P1')   // run-of-one keeps its single number

    parseMock.mockResolvedValueOnce(parsedPo({
      poNumber: 'P2',
      lines: [
        { clientSku: 'SH-1KG', description: 'Sharbati 1kg', qty: 60, unitPrice: 50, hsn: '1101', gstRate: 5 },
        { clientSku: 'SATTU-500G', description: 'Sattu 500g', qty: 20, unitPrice: 30, hsn: '1106', gstRate: 5 },
      ],
    }))
    const r2 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'bWVyZ2UtYg==', runId })
    expect(r2.status).toBe(200)
    expect(r2.body.sourcePos).toHaveLength(2)
    expect(r2.body.poNumber).toBe('P1 + P2')   // combined run names every member PO
    const bySku = Object.fromEntries((r2.body.lines as any[]).map(l => [l.clientSku, l.qty]))
    expect(bySku['SH-1KG']).toBe(160)   // 100 + 60, produced once
    expect(bySku['SATTU-500G']).toBe(20)
  })

  it('refuses a 2nd PO from a different client (mixed_client), run unchanged', async () => {
    const org = 'org-run-client'
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'C1' }))
    const r1 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'Y2xpZW50LWE=' })
    const runId = r1.body._id

    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'C2', clientGstin: '29ZZZZZ9999Z9Z9' }))
    const r2 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'Y2xpZW50LWI=', runId })
    expect(r2.status).toBe(409)
    expect(r2.body.error).toBe('mixed_client')
    const reload = await PoDraft.findById(runId).lean()
    expect(reload!.sourcePos).toHaveLength(1) // untouched
  })

  it('accepts a 2nd PO with a different dispatch date and collapses the run to the EARLIEST', async () => {
    const org = 'org-run-date'
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'D1', dispatchDate: '2026-07-01' }))
    const r1 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'ZGF0ZS1h' })
    const runId = r1.body._id

    // Second PO is EARLIER — no longer rejected; it's added and the run's target date becomes the earliest.
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'D2', dispatchDate: '2026-06-30' }))
    const r2 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'ZGF0ZS1i', runId })
    expect(r2.status).toBe(200)
    const reload = await PoDraft.findById(runId).lean()
    expect(reload!.sourcePos).toHaveLength(2)
    expect(new Date(reload!.dispatchTargetDate as Date).toISOString().slice(0, 10)).toBe('2026-06-30') // earliest
    expect(new Date(reload!.parsedDispatchDate as Date).toISOString().slice(0, 10)).toBe('2026-06-30')
  })

  it('blocks re-uploading a PO that already belongs to a COMPLETED run (no duplicate jobs)', async () => {
    const org = 'org-run-dupe'
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'DUP1' }))
    const r1 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'ZHVwZS1h' })
    // Simulate it having been produced + dispatched (run closed).
    await PoDraft.findByIdAndUpdate(r1.body._id, { status: 'completed' })

    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'DUP1' }))
    const r2 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'ZHVwZS1i' })
    expect(r2.status).toBe(409)
    expect(r2.body.error).toBe('po_already_completed')
  })

  it('stamps each job with per-PO sourceAllocations when creating a multi-PO run', async () => {
    const org = 'org-run-create'
    parseMock.mockResolvedValueOnce(parsedPo({ poNumber: 'CA' }))
    const r1 = await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'Y3JlYXRlLWE=' })
    const runId = r1.body._id
    parseMock.mockResolvedValueOnce(parsedPo({
      poNumber: 'CB',
      lines: [{ clientSku: 'SH-1KG', description: 'Sharbati 1kg', qty: 60, unitPrice: 50, hsn: '1101', gstRate: 5 }],
    }))
    await as(pm(org)).post('/api/po/upload').send({ dataBase64: 'Y3JlYXRlLWI=', runId })
    await as(pm(org)).patch(`/api/po/${runId}`).send({ dispatchTargetDate: '2026-07-30', poExpiryDate: '2026-08-05' })
    // New-SKU gate: uploaded lines create PENDING (LLM-proposed) mappings — a manager must confirm them
    // before jobs can be created. Confirm here to reach the create path under test.
    await ClientSkuMapping.updateMany({ orgId: org }, { $set: { status: 'confirmed' } })

    const rc = await as(pm(org)).post(`/api/po/${runId}/create`)
    expect(rc.status).toBe(200)
    const job = await ProductionJob.findOne({ orgId: org, clientSku: 'SH-1KG' }).lean()
    expect(job!.sourceAllocations).toEqual([
      { poNumber: 'CA', clientGstin: NOICE, units: 100 },
      { poNumber: 'CB', clientGstin: NOICE, units: 60 },
    ])
  })

  it('splits a run into one DRAFT challan per source PO, each with that PO’s allocated units', async () => {
    const org = 'org-split'
    const job = await makeJob(org, {
      clientGstin: NOICE, clientName: 'MOKSH', status: 'completed', packedUnits: 160,
      batchCode: 'B-1', clientSku: 'SH-1KG', product: 'Sharbati 1kg', packSizeGrams: 1000, poNumber: 'SA',
      sourceAllocations: [
        { poNumber: 'SA', clientGstin: NOICE, units: 100 },
        { poNumber: 'SB', clientGstin: NOICE, units: 60 },
      ],
    })
    const res = await as({ roles: ['supervisor'], orgId: org, uid: 'u-d' }).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(res.status).toBe(200)
    expect(res.body.challans).toHaveLength(2)
    const byPo = Object.fromEntries((res.body.challans as any[]).map(c => [c.poNumbers[0], c]))
    expect(byPo['SA'].lines[0]).toMatchObject({ clientSku: 'SH-1KG', dispatchedUnits: 100 })
    expect(byPo['SB'].lines[0]).toMatchObject({ clientSku: 'SH-1KG', dispatchedUnits: 60 })
    expect(byPo['SA'].status).toBe('draft')
    expect(byPo['SB'].poNumbers).toEqual(['SB'])
  })

  it('challan poNumbers cover every source PO of an aggregated job (GRN match)', async () => {
    const org = 'org-challan-po'
    const job = await makeJob(org, {
      clientGstin: NOICE, status: 'completed', packedUnits: 160, poNumber: 'CA',
      sourceAllocations: [
        { poNumber: 'CA', clientGstin: NOICE, units: 100 },
        { poNumber: 'CB', clientGstin: NOICE, units: 60 },
      ],
    })
    const res = await as({ roles: ['supervisor'], orgId: org, uid: 'u-d' }).post('/api/challans').send({ jobIds: [String(job._id)] })
    expect(res.status).toBe(200)
    expect(new Set(res.body.poNumbers)).toEqual(new Set(['CA', 'CB']))
  })
})
