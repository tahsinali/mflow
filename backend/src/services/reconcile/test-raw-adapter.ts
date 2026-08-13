import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import RawMaterial from '../../models/RawMaterial'
import GrainLot from '../../models/GrainLot'
import RawMaterialLedger from '../../models/RawMaterialLedger'
import { rawAdapter } from './rawAdapter'

async function seed(orgId: string) {
  const mat = await RawMaterial.create({ orgId, name: 'sharbati wheat', varietyKey: 'sharbati', unit: 'kg', createdBy: 'qa' } as any)
  // Two lots: old (expires sooner) 300, fresh 700 → book 1000.
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-001', qtyReceived: 300, status: 'open',
    receivedBy: 'qa', receivedAt: new Date(Date.now() - 5 * 864e5), expiresAt: new Date(Date.now() + 10 * 864e5) } as any)
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-002', qtyReceived: 700, status: 'open',
    receivedBy: 'qa', receivedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 864e5) } as any)
  await RawMaterialLedger.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-001', delta: 300, reason: 'receipt', createdBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-002', delta: 700, reason: 'receipt', createdBy: 'qa' })
  return mat
}

async function onHand(orgId: string, rawMaterialId: string) {
  const rows = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('rawAdapter shrink: writes negative rows FEFO oldest-first, book drops to physical', async () => {
  await connectDB()
  const orgId = 'raw-shrink'
  const mat = await seed(orgId)
  const preview = await rawAdapter.plan(orgId, String(mat._id), 600)   // book 1000 → gap 400
  assert.equal(preview.gap, 400)
  assert.deepEqual(preview.writeOffs.map(w => [w.lotId, w.qty]), [['GRN-SH-001', 300], ['GRN-SH-002', 100]])
  assert.equal(await onHand(orgId, String(mat._id)), 1000, 'preview must not write')
  await rawAdapter.commit(orgId, String(mat._id), 600, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 600)
})

test('rawAdapter overage: books a positive adjustment on the seed lot', async () => {
  await connectDB()
  const orgId = 'raw-over'
  const mat = await seed(orgId)
  const plan = await rawAdapter.commit(orgId, String(mat._id), 1200, 'pm-1')   // physical 1200 > book 1000
  assert.equal(plan.gap, -200)
  assert.equal(plan.correction, 200)
  assert.equal(await onHand(orgId, String(mat._id)), 1200)
  const seed0 = await GrainLot.findOne({ orgId, rawMaterialId: mat._id, qtyReceived: 0 }).lean() as any
  assert.ok(seed0, 'a seed adjustment lot was minted')
})

test('rawAdapter shrink: resultingOnHand equals physicalQty and matches post-commit state', async () => {
  await connectDB()
  const orgId = 'raw-shrink-result'
  const mat = await seed(orgId)
  // seed creates book = 1000kg (300 + 700)
  // Reconcile to 250kg physical: gap = 1000 - 250 = 750kg
  const preview = await rawAdapter.plan(orgId, String(mat._id), 250)
  assert.equal(preview.resultingOnHand, 250, 'plan.resultingOnHand must equal physicalQty')
  await rawAdapter.commit(orgId, String(mat._id), 250, 'pm-1')
  const postCommitOnHand = await onHand(orgId, String(mat._id))
  assert.equal(postCommitOnHand, 250, 'post-commit on-hand must equal physicalQty, confirming resultingOnHand formula is correct')
})
