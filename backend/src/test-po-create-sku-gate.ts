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
