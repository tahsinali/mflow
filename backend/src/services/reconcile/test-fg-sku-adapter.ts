import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import { fgSkuAdapter } from './fgSkuAdapter'

// One count per product: shortfall off the oldest batches first, extras onto the newest.
async function seed(orgId: string) {
  const mk = async (batch: string, qty: number, at: string) => {
    const lot = await FinishedGoodsLot.create({ orgId, source: 'white_label', clientSku: 'OIL1', productLabel: 'Oil 1Kg', producedQty: qty, batchCode: batch, receivedAt: new Date(at), createdBy: 'qa' } as any)
    await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: qty, reason: 'received', createdBy: 'qa' })
    return lot
  }
  return { old: await mk('OIL', 19, '2026-10-12'), nu: await mk('OIL2', 50, '2026-11-02') }
}
const oh = async (orgId: string, lotId: any) => (await FinishedGoodsLedger.find({ orgId, lotId }).lean() as any[]).reduce((s, r) => s + r.delta, 0)

test('sku count below book takes the oldest batch first', async () => {
  await connectDB()
  const orgId = 'fg-sku-shrink'
  const { old, nu } = await seed(orgId)
  const p = await fgSkuAdapter.plan(orgId, 'OIL1', 40)
  assert.equal(p.bookOnHand, 69)
  assert.equal(await oh(orgId, old._id), 19, 'preview must not write')
  await fgSkuAdapter.commit(orgId, 'OIL1', 40, 'pm')
  assert.equal(await oh(orgId, old._id), 0)
  assert.equal(await oh(orgId, nu._id), 40)
})

test('sku count above book lands on the newest batch; zero empties all', async () => {
  await connectDB()
  const orgId = 'fg-sku-over'
  const { old, nu } = await seed(orgId)
  await fgSkuAdapter.commit(orgId, 'OIL1', 80, 'pm')
  assert.equal(await oh(orgId, old._id), 19)
  assert.equal(await oh(orgId, nu._id), 61)
  await fgSkuAdapter.commit(orgId, 'OIL1', 0, 'pm')
  assert.equal(await oh(orgId, old._id), 0)
  assert.equal(await oh(orgId, nu._id), 0)
})

test('sku with no batches refuses', async () => {
  await connectDB()
  await assert.rejects(() => fgSkuAdapter.commit('fg-sku-none', 'NOPE', 5, 'pm'), /fg_sku_no_batches/)
})
