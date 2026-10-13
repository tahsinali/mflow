import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import ProductionJob from './models/ProductionJob'
import { as, makeOrg, makePoDraft } from './test/http'

// L2 contract test for the create-time SKU gate: an unknown SKU is auto-classified by Claude at
// ingestion and parked `status: pending`. POST /po/:id/create must REFUSE to build jobs while any
// line still rides a pending (unreviewed) mapping — otherwise the LLM's guessed productionMode/
// grainVariety flows straight into a live job (how the mis-classified Sharbati SH-32 was built).

const ORG = 'org-sku-gate'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => { await connectDB() })

function mapping(clientSku: string, status: 'pending' | 'confirmed') {
  return ClientSkuMapping.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Acme', clientSku,
    productLabel: `Label ${clientSku}`, grainVariety: 'ragi', packSizeGrams: 1000,
    packForm: 'pouch', productionMode: 'in_house', status,
    ...(status === 'confirmed' ? { confirmedBy: 'uid-pm', confirmedAt: new Date() } : {}),
  })
}
const line = (clientSku: string) => ({
  clientSku, description: `${clientSku} 1kg`, qty: 5, grainVariety: 'ragi',
  productLabel: `Label ${clientSku}`, packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
})

describe('PO create — pending-SKU gate', () => {
  it('blocks (409) when a line rides a pending, LLM-proposed SKU, and builds no jobs', async () => {
    await makeOrg(ORG)
    await mapping('OK-1', 'confirmed')
    await mapping('NEW-1', 'pending')
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-1', dispatchTargetDate: new Date(),
      lines: [line('OK-1'), line('NEW-1')],
    })
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('unconfirmed_skus')
    expect(res.body.skus.map((s: any) => s.clientSku)).toEqual(['NEW-1'])
    expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(0)
  })

  it("ignores another client's pending mapping for the same SKU code (Hyperpure vs Blinkit)", async () => {
    await makeOrg(ORG)
    await mapping('SHARED-1', 'confirmed')   // this client (G1)
    // A different client that happens to use the same item code, still unreviewed — created AFTER, so
    // an unscoped lookup's last-write-wins map would read it as G1's status.
    await ClientSkuMapping.create({
      orgId: ORG, clientGstin: 'G-OTHER', clientName: 'Other', clientSku: 'SHARED-1',
      productLabel: 'Other label', grainVariety: 'ragi', packSizeGrams: 1000,
      packForm: 'pouch', productionMode: 'in_house', status: 'pending',
    })
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-SHARED', dispatchTargetDate: new Date('2026-09-02T07:30:00Z'),
      lines: [line('SHARED-1')],
    })
    const view = await as(pm).get(`/api/po/${draft._id}`)
    expect(view.body.lines[0].mappingStatus).toBe('confirmed')

    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(200)
    expect(res.body.created).toBe(1)
  })

  it('creates jobs once every line SKU is confirmed', async () => {
    await makeOrg(ORG)
    await mapping('OK-2', 'confirmed')
    await mapping('OK-3', 'confirmed')
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-2', dispatchTargetDate: new Date(),
      lines: [line('OK-2'), line('OK-3')],
    })
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(200)
    expect(res.body.created).toBe(2)
    expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(2)
  })
})

// L2 contract test for the create-time same-client/same-day gate: a PO that skipped the ingestion-time
// auto-group (e.g. it failed the fast parse and landed in `review` alone — see services/inboundPo.ts)
// must not silently fragment into a separate run from another still-open PO for the same client and
// delivery day. Reproduces the exact incident: two Zomato Hyperpure POs, independently completed in
// `review`, produced 8 jobs instead of one combined run's 5.
describe('PO create — mergeable-sibling gate', () => {
  it('blocks (409) when another open draft shares the client + delivery day, and builds no jobs', async () => {
    await makeOrg(ORG)
    await mapping('OK-4', 'confirmed')
    await mapping('OK-5', 'confirmed')
    const day = new Date('2026-08-25T07:30:00Z')
    const sibling = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-SIB', status: 'review', dispatchTargetDate: day, lines: [line('OK-5')],
    })
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-3', dispatchTargetDate: day, lines: [line('OK-4')],
    })
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('mergeable_sibling')
    expect(res.body.siblings.map((s: any) => s.draftId)).toEqual([String(sibling._id)])
    expect(await ProductionJob.countDocuments({ orgId: ORG })).toBe(0)
  })

  it('does not block on a different client or a different delivery day', async () => {
    await makeOrg(ORG)
    await mapping('OK-6', 'confirmed')
    await mapping('OK-7', 'confirmed')
    const day = new Date('2026-08-25T07:30:00Z')
    const otherDay = new Date('2026-08-27T07:30:00Z')
    await makePoDraft(ORG, { clientGstin: 'G2', poNumber: 'PO-OTHER-CLIENT', status: 'review', dispatchTargetDate: day, lines: [line('OK-7')] })
    await makePoDraft(ORG, { clientGstin: 'G1', poNumber: 'PO-OTHER-DAY', status: 'review', dispatchTargetDate: otherDay, lines: [line('OK-7')] })
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-4', dispatchTargetDate: day, lines: [line('OK-6')],
    })
    const res = await as(pm).post(`/api/po/${draft._id}/create`)
    expect(res.status).toBe(200)
    expect(res.body.created).toBe(1)
  })

  it('skipMergeCheck proceeds standalone despite an open sibling', async () => {
    await makeOrg(ORG)
    await mapping('OK-8', 'confirmed')
    await mapping('OK-9', 'confirmed')
    const day = new Date('2026-08-25T07:30:00Z')
    await makePoDraft(ORG, { clientGstin: 'G1', poNumber: 'PO-SIB-2', status: 'review', dispatchTargetDate: day, lines: [line('OK-9')] })
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'PO-5', dispatchTargetDate: day, lines: [line('OK-8')],
    })
    const res = await as(pm).post(`/api/po/${draft._id}/create`).send({ skipMergeCheck: true })
    expect(res.status).toBe(200)
    expect(res.body.created).toBe(1)
  })
})
