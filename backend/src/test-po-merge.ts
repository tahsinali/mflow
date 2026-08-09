import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import { as, makeOrg, makePoDraft } from './test/http'

// L2 contract for merging separate same-client drafts into one production run (Phase 3): a straggler
// PO, or a run held in review, gets combined into a target run — sourcePos union, lines re-aggregated,
// earliest delivery date wins, absorbed drafts discarded. Cross-client merges are refused.

const ORG = 'org-po-merge'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const line = (clientSku: string, qty: number) => ({ clientSku, qty, grainVariety: 'ragi', productLabel: clientSku, packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house' })

beforeAll(async () => { await connectDB(); await makeOrg(ORG) })

describe('PO merge', () => {
  it('merges a same-client draft in: unions member POs, re-aggregates, takes the earliest date, discards the source', async () => {
    const target = await makePoDraft(ORG, {
      clientGstin: 'G1', clientName: 'Moksh', poNumber: 'A', dispatchTargetDate: new Date('2026-08-15'),
      sourcePos: [{ poNumber: 'A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 3 }] }], lines: [line('S1', 3)],
    })
    const source = await makePoDraft(ORG, {
      clientGstin: 'G1', clientName: 'Moksh', poNumber: 'B', dispatchTargetDate: new Date('2026-08-12'),
      sourcePos: [{ poNumber: 'B', clientGstin: 'G1', lines: [{ clientSku: 'S2', qty: 5 }] }], lines: [line('S2', 5)],
    })
    const res = await as(pm).post(`/api/po/${target._id}/merge`).send({ sourceIds: [String(source._id)] })
    expect(res.status).toBe(200)
    expect(res.body.sourcePos.map((s: any) => s.poNumber).sort()).toEqual(['A', 'B'])
    expect(res.body.lines.map((l: any) => l.clientSku).sort()).toEqual(['S1', 'S2'])
    expect(res.body.poNumber).toBe('A + B')
    expect(new Date(res.body.dispatchTargetDate).toISOString().slice(0, 10)).toBe('2026-08-12')  // earliest
    expect(res.body.status).toBe('review')
    expect(await PoDraft.findById(source._id)).toBeNull()   // absorbed
  })

  it('a buffering target becomes review (human curation) and clears its window on merge', async () => {
    const target = await makePoDraft(ORG, {
      clientGstin: 'G9', clientName: 'X', poNumber: 'T', status: 'buffering', bufferUntil: new Date('2030-01-01'),
      dispatchTargetDate: new Date('2026-08-20'),
      sourcePos: [{ poNumber: 'T', clientGstin: 'G9', lines: [{ clientSku: 'S1', qty: 1 }] }], lines: [line('S1', 1)],
    })
    const source = await makePoDraft(ORG, {
      clientGstin: 'G9', clientName: 'X', poNumber: 'U', dispatchTargetDate: new Date('2026-08-20'),
      sourcePos: [{ poNumber: 'U', clientGstin: 'G9', lines: [{ clientSku: 'S2', qty: 2 }] }], lines: [line('S2', 2)],
    })
    const res = await as(pm).post(`/api/po/${target._id}/merge`).send({ sourceIds: [String(source._id)] })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('review')
    expect(res.body.bufferUntil == null).toBe(true)
  })

  it('refuses a cross-client merge (409) and keeps both drafts', async () => {
    const target = await makePoDraft(ORG, { clientGstin: 'GA', poNumber: 'A', sourcePos: [{ poNumber: 'A', clientGstin: 'GA', lines: [{ clientSku: 'S1', qty: 1 }] }], lines: [line('S1', 1)] })
    const source = await makePoDraft(ORG, { clientGstin: 'GB', poNumber: 'B', sourcePos: [{ poNumber: 'B', clientGstin: 'GB', lines: [{ clientSku: 'S2', qty: 1 }] }], lines: [line('S2', 1)] })
    const res = await as(pm).post(`/api/po/${target._id}/merge`).send({ sourceIds: [String(source._id)] })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('mixed_client')
    expect(await PoDraft.findById(source._id)).not.toBeNull()
  })

  it('rejects a merge with no sources (400)', async () => {
    const target = await makePoDraft(ORG, { clientGstin: 'G1', poNumber: 'A', sourcePos: [{ poNumber: 'A', clientGstin: 'G1', lines: [] }], lines: [] })
    const res = await as(pm).post(`/api/po/${target._id}/merge`).send({ sourceIds: [] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('no_sources')
  })
})
