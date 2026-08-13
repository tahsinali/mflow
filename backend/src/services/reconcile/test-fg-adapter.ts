import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import { finishedGoodsAdapter } from './finishedGoodsAdapter'

async function seed(orgId: string) {
  const lot = await FinishedGoodsLot.create({ orgId, source: 'white_label', clientSku: 'SKU1', productLabel: 'Ragi 1kg',
    producedQty: 100, batchCode: 'B1', createdBy: 'qa' } as any)
  await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: 100, reason: 'received', createdBy: 'qa' })
  return lot
}
async function onHand(orgId: string, lotId: string) {
  const rows = await FinishedGoodsLedger.find({ orgId, lotId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('fgAdapter shrink: single negative adjustment row', async () => {
  await connectDB()
  const orgId = 'fg-shrink'
  const lot = await seed(orgId)
  const plan = await finishedGoodsAdapter.plan(orgId, String(lot._id), 90)   // book 100 → gap 10
  assert.equal(plan.gap, 10)
  assert.equal(plan.writeOffs.length, 0)
  assert.equal(plan.correction, -10)
  assert.equal(await onHand(orgId, String(lot._id)), 100, 'preview must not write')
  await finishedGoodsAdapter.commit(orgId, String(lot._id), 90, 'pm-1')
  assert.equal(await onHand(orgId, String(lot._id)), 90)
})

test('fgAdapter overage: single positive adjustment row', async () => {
  await connectDB()
  const orgId = 'fg-over'
  const lot = await seed(orgId)
  await finishedGoodsAdapter.commit(orgId, String(lot._id), 130, 'pm-1')   // physical 130 > book 100
  assert.equal(await onHand(orgId, String(lot._id)), 130)
})
