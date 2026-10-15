import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as } from './test/http'
import ClientSkuMapping from './models/ClientSkuMapping'

// L2 route-contract tests for POST /sku-catalog — the manual "Add SKU" path (the PO parser is the
// fast path for seeding, not the only one). setup.ts wipes collections between tests.
const ORG = 'org-sku-create'
const pm = { roles: ['plant_manager'], orgId: ORG }

beforeAll(async () => { await connectDB(); await ClientSkuMapping.syncIndexes() })  // ensure the unique (client, clientSku) index enforces the 409

describe('POST /sku-catalog (manual add)', () => {
  it('creates a house SKU with no client → clientSku falls back to ourSku, confirmed', async () => {
    const res = await as(pm).post('/api/sku-catalog').send({ productLabel: 'Sharbati Atta 1kg', ourSku: 'MS-SHA-1KG', productionMode: 'in_house', newOurSku: true })
    expect(res.status).toBe(200)
    expect(res.body.ourSku).toBe('MS-SHA-1KG')
    expect(res.body.clientSku).toBe('MS-SHA-1KG')   // house SKU: clientSku = ourSku
    expect(res.body.clientGstin).toBe('INTERNAL')
    expect(res.body.status).toBe('confirmed')        // user-authored ⇒ trusted
  })

  it('two client SKUs can share one ourSku (own-brand across channels)', async () => {
    await as(pm).post('/api/sku-catalog').send({ productLabel: 'Sharbati 1kg', ourSku: 'MS-SHA-1KG', clientName: 'FirstClub', clientGstin: 'G-FC', clientSku: 'FC-777', newOurSku: true })
    const r2 = await as(pm).post('/api/sku-catalog').send({ productLabel: 'Sharbati 1kg', ourSku: 'MS-SHA-1KG', clientName: 'Blinkit', clientGstin: 'G-BK', clientSku: 'BK-888' })
    expect(r2.status).toBe(200)
    const grouped = await ClientSkuMapping.find({ orgId: ORG, ourSku: 'MS-SHA-1KG' })
    expect(grouped).toHaveLength(2)                   // same product, two channels
    expect(grouped.map(g => g.get('clientSku')).sort()).toEqual(['BK-888', 'FC-777'])
  })

  it('rejects a duplicate (client, clientSku) with 409', async () => {
    await as(pm).post('/api/sku-catalog').send({ productLabel: 'X', clientGstin: 'G1', clientSku: 'DUP-1' })
    const dup = await as(pm).post('/api/sku-catalog').send({ productLabel: 'X again', clientGstin: 'G1', clientSku: 'DUP-1' })
    expect(dup.status).toBe(409)
    expect(dup.body.error).toBe('duplicate_sku')
  })

  it('rejects missing label / code with 400', async () => {
    const res = await as(pm).post('/api/sku-catalog').send({ ourSku: 'no-label' })
    expect(res.status).toBe(400)
  })

  it('non-manager role is forbidden (403)', async () => {
    const res = await as({ roles: ['miller'], orgId: ORG }).post('/api/sku-catalog').send({ productLabel: 'Y', ourSku: 'Z-1' })
    expect(res.status).toBe(403)
  })
})
