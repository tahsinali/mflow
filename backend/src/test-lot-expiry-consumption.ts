import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import SystemFlag from './models/SystemFlag'
import { consumeInHouseMilling } from './services/rawConsumption'
import { drawIntermediateFefo } from './services/intermediateConsumption'
import { computeStock } from './services/stock'

// Lot-expiry hard block (Phase C): expired stock is filtered out of every draw pool so the existing
// hard gates 409 naturally, and an explicitly-declared expired lot is skipped + flagged, never consumed.

const PAST = new Date(Date.now() - 3 * 864e5)   // 3 days ago
const FUTURE = new Date(Date.now() + 30 * 864e5)

async function seedLot(orgId: string, varietyKey: string, lotId: string, qty: number, expiresAt?: Date) {
  const rm = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, lotId, qtyReceived: qty, status: 'open', receivedBy: 'qa', expiresAt })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rm._id, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
  return rm._id
}
async function seedMillJob(orgId: string, grainVariety: string, milledTotalKg: number, declaredLots: unknown[]) {
  const job = await ProductionJob.create({
    orgId, product: grainVariety, grainVariety, productionMode: 'in_house', milledTotalKg,
    createdBy: 'qa', productCategory: 'flour', qty: milledTotalKg, isTest: false,
    deliveryDeadline: new Date(Date.now() + 7 * 864e5),
  } as any)
  await Task.create({ orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, status: 'done', completionData: { declaredLots } })
  return job
}

test('consumeInHouseMilling: an EXPIRED declared grain lot is skipped (no debit) + flagged', async () => {
  await connectDB()
  const orgId = 'exp-mill'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-EXP', 100, PAST)
  const job = await seedMillJob(orgId, 'ragi', 100, [{ lotId: 'GRN-EXP', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0, 'expired lot must not be debited')
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean() as any
  assert.ok(flag, 'expected a discrepancy flag for the expired lot')
  assert.ok(/EXPIRED/i.test(flag.message), 'flag should name the lot as expired')
})

test('consumeInHouseMilling: an in-date lot IS consumed (control for the expiry gate)', async () => {
  await connectDB()
  const orgId = 'exp-mill-ok'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-OK', 100, FUTURE)
  const job = await seedMillJob(orgId, 'ragi', 100, [{ lotId: 'GRN-OK', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -100)
})

async function mkFlourJob(orgId: string, shortId: string, variety: string) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('drawIntermediateFefo: expired SubLots are excluded from the draw pool', async () => {
  await connectDB()
  const orgId = 'exp-int-excl'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkFlourJob(orgId, 'PJ', 'sharbati')
  await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 50, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', expiresAt: PAST } as any)
  const good = await SubLot.create({ orgId, jobId: pj._id, index: 2, kg: 50, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', expiresAt: FUTURE } as any)
  const consumer = await mkFlourJob(orgId, 'CJ', 'sharbati')

  const r = await drawIntermediateFefo(orgId, 'sharbati', 60, String(consumer._id), 'fill_consumption', 'qa')
  // Only the in-date 50kg is drawable; the expired 50kg is invisible to the pool.
  assert.equal(r.drawn, 50)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].subLotId), String(good._id))
})

test('drawIntermediateFefo: FEFO = first-EXPIRY-out (soonest expiry drawn first, not oldest createdAt)', async () => {
  await connectDB()
  const orgId = 'exp-int-fefo'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkFlourJob(orgId, 'PJ', 'ragi')
  // OLDER createdAt but LATER expiry:
  const laterExpiry = await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 50, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa',
    createdAt: new Date(Date.now() - 60000), expiresAt: new Date(Date.now() + 40 * 864e5) } as any)
  // NEWER createdAt but SOONER expiry — must be drawn first under FEFO-by-expiry:
  const soonerExpiry = await SubLot.create({ orgId, jobId: pj._id, index: 2, kg: 50, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa',
    createdAt: new Date(), expiresAt: new Date(Date.now() + 5 * 864e5) } as any)
  const consumer = await mkFlourJob(orgId, 'CJ', 'ragi')

  const r = await drawIntermediateFefo(orgId, 'ragi', 50, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.drawn, 50)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].subLotId), String(soonerExpiry._id), 'soonest-expiry lot drawn first')
  assert.notEqual(String(rows[0].subLotId), String(laterExpiry._id))
})

test('computeStock: expired flour stays in onHand but is NOT drawable (qcPassedOnHand) → gate 409s', async () => {
  await connectDB()
  const orgId = 'exp-stock'
  await ProductConfig.create({ orgId, productKey: 'jowar', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkFlourJob(orgId, 'PJ', 'jowar')
  // Only expired flour exists.
  await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 80, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', expiresAt: PAST } as any)

  const stock = await computeStock(orgId)
  assert.equal(stock['jowar'].onHand, 80, 'physical stock is still counted')
  assert.equal(stock['jowar'].qcPassedOnHand, 0, 'no drawable flour → the fill/pack gate 409s')
  assert.equal(stock['jowar'].expiredKg, 80, 'the non-drawable remainder is surfaced as expired, not pending-QC')
})

test('computeStock: in-date flour remains drawable (control)', async () => {
  await connectDB()
  const orgId = 'exp-stock-ok'
  await ProductConfig.create({ orgId, productKey: 'jowar', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkFlourJob(orgId, 'PJ', 'jowar')
  await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 80, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa', expiresAt: FUTURE } as any)

  const stock = await computeStock(orgId)
  assert.equal(stock['jowar'].onHand, 80)
  assert.equal(stock['jowar'].qcPassedOnHand, 80)
})
