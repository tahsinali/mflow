// Task 6: trace surfaces the white-label source lot(s) an outsourced job was dispatched from.
// Backward-chain mirrors the grain-lot trace: FinishedGoodsLedger 'dispatched' rows for the
// job → FinishedGoodsLot (source:'white_label') populated with vendorId.name.
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Vendor from './models/Vendor'
import { assembleTrace } from './services/traceAssembly'
import { recordWhiteLabelReceipt, recordDispatch } from './services/finishedGoods'
import { makeJob } from './test/http'

const ORG = 'org-trace-wl'

beforeAll(async () => { await connectDB() })

describe('assembleTrace — white-label source lots', () => {
  it('reports the white-label lot, vendor name, received date, and units dispatched', async () => {
    const vendor = await Vendor.create({ orgId: ORG, name: 'Patna Makhana Co.', createdBy: 'seed' })
    const lot = await recordWhiteLabelReceipt(ORG, {
      clientSku: 'MK-200G', productLabel: 'Makhana 200g', qty: 500,
      batchCode: 'VEND-MK-TRACE-1',
      vendorId: String(vendor._id),
      receivedAt: new Date('2026-06-15'),
    }, 'seed')

    // Outsourced job dispatches 200 units from that lot
    const job = await makeJob(ORG, {
      batchCode: 'WL-TRACE-1', shortId: 'WLT-1',
      productionMode: 'outsourced', clientSku: 'MK-200G',
    })
    await recordDispatch(ORG, String(job._id), 200, undefined as any, 'seed')

    const trace = await assembleTrace(ORG, 'WL-TRACE-1')
    expect(trace).not.toBeNull()
    expect(trace!.whiteLabelSource).toBeDefined()
    expect(trace!.whiteLabelSource).toHaveLength(1)
    expect(trace!.whiteLabelSource![0]).toMatchObject({
      batchCode: 'VEND-MK-TRACE-1',
      vendorName: 'Patna Makhana Co.',
      units: 200,
    })
    expect(trace!.whiteLabelSource![0].receivedAt).toBeInstanceOf(Date)
  })

  it('returns empty whiteLabelSource for a non-outsourced (in-house) batch', async () => {
    const job = await makeJob(ORG, {
      batchCode: 'WL-TRACE-INHOUSE', shortId: 'WLT-IH',
      productionMode: 'in_house', grainVariety: 'ragi',
    })
    const trace = await assembleTrace(ORG, 'WL-TRACE-INHOUSE')
    expect(trace).not.toBeNull()
    expect(trace!.whiteLabelSource).toEqual([])
  })

  it('aggregates units correctly when two dispatches draw from the same lot', async () => {
    const lot2 = await recordWhiteLabelReceipt(ORG, {
      clientSku: 'MK-500G', productLabel: 'Makhana 500g', qty: 1000,
      batchCode: 'VEND-MK-TRACE-2',
      receivedAt: new Date('2026-06-20'),
    }, 'seed')

    const job2 = await makeJob(ORG, {
      batchCode: 'WL-TRACE-2', shortId: 'WLT-2',
      productionMode: 'outsourced', clientSku: 'MK-500G',
    })
    // Two dispatches on the same job (simulate re-dispatch scenarios via direct ledger)
    const { default: FinishedGoodsLedger } = await import('./models/FinishedGoodsLedger')
    await FinishedGoodsLedger.create({ orgId: ORG, lotId: lot2._id, jobId: job2._id, delta: -100, reason: 'dispatched', createdBy: 'seed' })
    await FinishedGoodsLedger.create({ orgId: ORG, lotId: lot2._id, jobId: job2._id, delta: -50, reason: 'dispatched', createdBy: 'seed' })

    const trace = await assembleTrace(ORG, 'WL-TRACE-2')
    expect(trace!.whiteLabelSource).toHaveLength(1)
    expect(trace!.whiteLabelSource![0].units).toBe(150) // 100 + 50
    expect(trace!.whiteLabelSource![0].batchCode).toBe('VEND-MK-TRACE-2')
  })
})
