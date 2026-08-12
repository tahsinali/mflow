import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import { as, expectDenied } from './test/http'

const ORG = 'rec-routes'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-1' }
const sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }

async function seed() {
  await ProductConfig.create({ orgId: ORG, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await ProductionJob.create({ orgId: ORG, product: 'sharbati', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId: 'PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await SubLot.create({ orgId: ORG, jobId: prod._id, index: 1, kg: 9000, quality: 'normal', qcPassed: true, createdBy: 'qa', expiresAt: new Date(Date.now() + 30 * 864e5) } as any)
}

beforeAll(async () => { await connectDB() })

describe('stock reconcile routes — auth + contract', () => {
  it('rejects a supervisor from previewing (403)', async () => {
    await seed()
    const res = await as(sup).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: 6000 })
    expectDenied(res, [403])
  })

  it('previews the write-down for a plant_manager without writing', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: 6000 })
    expect(res.status).toBe(200)
    expect(res.body.gap).toBe(3000)
    expect(res.body.resultingOnHand).toBe(6000)
    const lot = await SubLot.findOne({ orgId: ORG }).lean() as any
    expect(lot.writeOffKg).toBe(0)   // preview did not write
  })

  it('rejects a negative physical count (400)', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: -5 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_physical')
  })

  it('commit stamps the write-down', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile/commit').send({ variety: 'sharbati', physicalKg: 6000 })
    expect(res.status).toBe(200)
    const lot = await SubLot.findOne({ orgId: ORG }).lean() as any
    expect(lot.writeOffKg).toBe(3000)
    expect(lot.writeOffBy).toBe('pm-1')
  })
})
