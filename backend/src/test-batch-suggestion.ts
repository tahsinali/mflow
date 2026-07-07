import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import MillRun from './models/MillRun'
import ClientBatchFormat from './models/ClientBatchFormat'
import ClientSkuMapping from './models/ClientSkuMapping'

const qm = (org: string) => ({ roles: ['quality_manager'], orgId: org })

async function ragiJob(org: string, clientGstin: string) {
  return ProductionJob.create({
    orgId: org, product: 'Ragi Flour', grainVariety: 'ragi', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', clientGstin, clientSku: 'S1', status: 'completed',
  })
}

describe('GET /api/jobs/:id/batch-suggestion', () => {
  beforeAll(async () => { await connectDB() })

  it('millstory (default): composes from product code + milling date; supplies a default milling date', async () => {
    const org = await makeOrg()
    const job = await ragiJob(org, 'G-FC')
    await MillRun.create({ orgId: org, jobId: job._id, equipmentId: job._id, millNumber: 1, createdBy: 'seed' })
    const r = await as(qm(org)).get(`/api/jobs/${job._id}/batch-suggestion?date=2026-03-10`)
    expect(r.status).toBe(200)
    expect(r.body.format).toBe('millstory')
    expect(r.body.dateBasis).toBe('milling')
    expect(r.body.productCode).toBe('RGI')
    expect(r.body.code).toBe('RGI10C6')       // Ragi + 10 Mar + 2026
    expect(r.body.defaultDate).toBeTruthy()    // from the mill run
  })

  it('unmapped product → no auto-code (manual fallback)', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'Mystery Item', productCategory: 'flour', qty: 10, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', clientGstin: 'G-FC', clientSku: 'S9', status: 'completed' })
    const r = await as(qm(org)).get(`/api/jobs/${job._id}/batch-suggestion?date=2026-03-10`)
    expect(r.status).toBe(200)
    expect(r.body.code).toBeNull()
    expect(r.body.reason).toBe('product_unmapped')
  })

  it('noice client without a per-SKU code → no auto-code (reason noice_no_code)', async () => {
    const org = await makeOrg()
    await ClientBatchFormat.create({ orgId: org, clientGstin: 'G-NO', clientName: 'NOICE', format: 'noice' })
    const job = await ragiJob(org, 'G-NO')
    const r = await as(qm(org)).get(`/api/jobs/${job._id}/batch-suggestion`)
    expect(r.status).toBe(200)
    expect(r.body.format).toBe('noice')
    expect(r.body.dateBasis).toBe('milling')
    expect(r.body.code).toBeNull()
    expect(r.body.reason).toBe('noice_no_code')
  })

  it('noice client WITH a per-SKU code composes RFB…SKU from the milling date', async () => {
    const org = await makeOrg()
    await ClientBatchFormat.create({ orgId: org, clientGstin: 'G-NO', clientName: 'NOICE', format: 'noice' })
    await ClientSkuMapping.create({ orgId: org, clientGstin: 'G-NO', clientName: 'NOICE', clientSku: 'SH400', productLabel: 'Sharbati 400g', noiceSkuCode: '01' })
    const job = await ProductionJob.create({ orgId: org, product: 'Sharbati Flour', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', clientGstin: 'G-NO', clientSku: 'SH400', status: 'completed' })
    const r = await as(qm(org)).get(`/api/jobs/${job._id}/batch-suggestion?date=2026-06-27`)
    expect(r.status).toBe(200)
    expect(r.body.format).toBe('noice')
    expect(r.body.skuCode).toBe('01')
    expect(r.body.code).toBe('RFB27F2601')   // 27 Jun 2026 + SKU 01
  })
})
