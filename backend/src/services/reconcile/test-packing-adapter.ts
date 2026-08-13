import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import PackingMaterial from '../../models/PackingMaterial'
import MaterialLedger from '../../models/MaterialLedger'
import { packingAdapter } from './packingAdapter'

async function seed(orgId: string) {
  const mat = await PackingMaterial.create({ orgId, name: 'Ragi 1kg pouch', category: 'blank_pouch', unit: 'pcs',
    tracking: 'manual', createdBy: 'qa' } as any)
  await MaterialLedger.create({ orgId, materialId: mat._id, delta: 5000, reason: 'receipt', createdBy: 'qa' })
  return mat
}
async function onHand(orgId: string, materialId: string) {
  const rows = await MaterialLedger.find({ orgId, materialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('packingAdapter shrink: single negative adjustment row', async () => {
  await connectDB()
  const orgId = 'pk-shrink'
  const mat = await seed(orgId)
  const plan = await packingAdapter.plan(orgId, String(mat._id), 4800)   // book 5000 → gap 200
  assert.equal(plan.gap, 200)
  assert.equal(plan.correction, -200)
  assert.equal(await onHand(orgId, String(mat._id)), 5000, 'preview must not write')
  await packingAdapter.commit(orgId, String(mat._id), 4800, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 4800)
})

test('packingAdapter overage: single positive adjustment row', async () => {
  await connectDB()
  const orgId = 'pk-over'
  const mat = await seed(orgId)
  await packingAdapter.commit(orgId, String(mat._id), 5200, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 5200)
})
