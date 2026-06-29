import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as } from './test/http'

// L2 route-contract tests for GET /sku-catalog/outsourced.
// Confirms: role gating (receipt roles allowed, non-receipt roles 403) + projection (no price fields).
// Note: afterEach in setup.ts wipes all collections, so data is seeded per-test rather than in beforeAll.

const ORG = 'org-sku-outsourced-contract'

const invMgr = { roles: ['inventory_manager'], orgId: ORG }
const pmMgr  = { roles: ['plant_manager'],     orgId: ORG }
const opsMgr = { roles: ['ops_manager'],        orgId: ORG }
const miller = { roles: ['miller'],             orgId: ORG }

beforeAll(async () => {
  await connectDB()
})

async function seedOutsourcedSku() {
  return ClientSkuMapping.create({
    orgId: ORG,
    clientGstin: 'TEST-GSTIN-1',
    clientSku: 'MK-200',
    productLabel: 'Makhana 200g',
    productionMode: 'outsourced',
    status: 'confirmed',
    nlc: 120,
    mrp: 199,
    sellingPrice: 180,
  })
}

async function seedInHouseSku() {
  return ClientSkuMapping.create({
    orgId: ORG,
    clientGstin: 'TEST-GSTIN-2',
    clientSku: 'WW-1KG',
    productLabel: 'Whole Wheat 1kg',
    productionMode: 'in_house',
    status: 'confirmed',
  })
}

describe('GET /sku-catalog/outsourced — role gating', () => {
  it('returns 200 for inventory_manager', async () => {
    const res = await as(invMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
  })

  it('returns 200 for plant_manager', async () => {
    const res = await as(pmMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
  })

  it('returns 200 for ops_manager', async () => {
    const res = await as(opsMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
  })

  it('returns 403 for miller (non-receipt role)', async () => {
    const res = await as(miller).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(403)
  })
})

describe('GET /sku-catalog/outsourced — response shape', () => {
  it('returns only outsourced SKUs (not in_house)', async () => {
    await seedOutsourcedSku()
    await seedInHouseSku()
    const res = await as(invMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
    const skus: { clientSku: string }[] = res.body
    const clientSkus = skus.map(s => s.clientSku)
    expect(clientSkus).toContain('MK-200')
    expect(clientSkus).not.toContain('WW-1KG')
  })

  it('response items have clientSku and productLabel', async () => {
    await seedOutsourcedSku()
    const res = await as(invMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
    const skus: Record<string, unknown>[] = res.body
    const mk = skus.find(s => s.clientSku === 'MK-200')
    expect(mk).toBeDefined()
    expect(mk!.productLabel).toBe('Makhana 200g')
  })

  it('does not expose price fields (nlc / mrp / sellingPrice)', async () => {
    await seedOutsourcedSku()
    const res = await as(invMgr).get('/api/sku-catalog/outsourced')
    expect(res.status).toBe(200)
    const skus: Record<string, unknown>[] = res.body
    expect(skus).toHaveLength(1)
    for (const sku of skus) {
      expect(sku).not.toHaveProperty('nlc')
      expect(sku).not.toHaveProperty('mrp')
      expect(sku).not.toHaveProperty('sellingPrice')
    }
  })
})
