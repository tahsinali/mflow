import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import { drawIntermediateFefo } from './services/intermediateConsumption'

const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('drawIntermediateFefo: a DATED lot is drawn before a NO-BEST-BEFORE lot', async () => {
  await connectDB()
  const orgId = 'fefo-null-last'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkJob(orgId, 'PJ', 'ragi')
  // No best-before, created EARLIER — under the old query sort (null first) this would be drawn first.
  const noExpiry = await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 50, quality: 'normal', status: 'pending',
    qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 60000) } as any)
  // Has a best-before → must be drawn FIRST under corrected FEFO.
  const dated = await SubLot.create({ orgId, jobId: pj._id, index: 2, kg: 50, quality: 'normal', status: 'pending',
    qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  const consumer = await mkJob(orgId, 'CJ', 'ragi')

  const r = await drawIntermediateFefo(orgId, 'ragi', 50, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.drawn, 50)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].subLotId), String(dated._id), 'dated lot drawn before the no-best-before lot')
  assert.notEqual(String(rows[0].subLotId), String(noExpiry._id))
})
