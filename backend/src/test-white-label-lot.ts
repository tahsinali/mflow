import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'

const ORG = 'org-wl-lot'
beforeAll(async () => { await connectDB() })

it('creates a job-less white-label lot and a received ledger row, and allows multiple', async () => {
  const a = await FinishedGoodsLot.create({ orgId: ORG, source: 'white_label', clientSku: 'MK-200', productLabel: 'Makhana 200g', producedQty: 1000, batchCode: 'VEND-MK-1', receivedAt: new Date(), createdBy: 'seed' })
  await FinishedGoodsLedger.create({ orgId: ORG, lotId: a._id, delta: 1000, reason: 'received', createdBy: 'seed' })
  // a SECOND white-label lot (no jobId) must NOT collide on the unique index
  const b = await FinishedGoodsLot.create({ orgId: ORG, source: 'white_label', clientSku: 'MK-200', productLabel: 'Makhana 200g', producedQty: 500, batchCode: 'VEND-MK-2', receivedAt: new Date(), createdBy: 'seed' })
  expect(String(a._id)).not.toBe(String(b._id))
  expect(await FinishedGoodsLot.countDocuments({ orgId: ORG, source: 'white_label' })).toBe(2)
})
