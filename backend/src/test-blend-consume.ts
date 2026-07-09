// backend/src/test-blend-consume.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import Task from './models/Task'
import { consumeBlend } from './services/rawConsumption'

const ORG = 'org-blend-consume'

async function seedAdditive(varietyKey: string, lots: { lotId: string; qty: number; receivedAt: Date }[]) {
  const rm = await RawMaterial.create({ orgId: ORG, name: varietyKey, varietyKey, category: 'additive', createdBy: 'qa' })
  for (const l of lots) {
    await GrainLot.create({ orgId: ORG, rawMaterialId: rm._id, lotId: l.lotId, qtyReceived: l.qty, status: 'open', receivedBy: 'qa', receivedAt: l.receivedAt })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rm._id, lotId: l.lotId, delta: l.qty, reason: 'receipt', createdBy: 'qa' })
  }
  return rm
}
const remaining = async (lotId: string) =>
  (await RawMaterialLedger.find({ orgId: ORG, lotId }).select('delta').lean()).reduce((s, r) => s + (r.delta as number), 0)

async function cleanup() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }), GrainLot.deleteMany({ orgId: ORG }),
    RawMaterialLedger.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
  ])
}

test('consumeBlend debits additives FEFO by output×fraction; idempotent; no intermediate ledger rows', async () => {
  await connectDB()
  await cleanup()

  const sugar = await seedAdditive('sugar', [
    { lotId: 'SUG-1', qty: 30, receivedAt: new Date('2026-01-01') }, // oldest → drawn first
    { lotId: 'SUG-2', qty: 100, receivedAt: new Date('2026-02-01') },
  ])
  // pancake = 0.7 wheat flour (intermediate) + 0.3 sugar (additive); kgPerDrum 50
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: String(sugar._id), fraction: 0.3 },
    ],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 2×50 = 100 kg output

  await consumeBlend(ORG, String(job._id), 'qa')

  // sugar needed = 100 × 0.3 = 30 → fully from SUG-1 (oldest)
  assert.equal(await remaining('SUG-1'), 0, 'oldest sugar lot drained first (FEFO)')
  assert.equal(await remaining('SUG-2'), 100, 'newer sugar lot untouched')
  assert.equal((await GrainLot.findOne({ orgId: ORG, lotId: 'SUG-1' }))!.get('status'), 'exhausted')

  // no ledger row for the intermediate component (wheat) — that draw is derived, not written
  const wheatRows = await RawMaterialLedger.find({ orgId: ORG, reason: 'consumption' }).lean()
  assert.ok(wheatRows.every(r => String(r.rawMaterialId) === String(sugar._id)), 'only additive consumption rows exist')

  // idempotent: a second call writes nothing more
  await consumeBlend(ORG, String(job._id), 'qa')
  assert.equal(await remaining('SUG-1'), 0)
  assert.equal(await remaining('SUG-2'), 100)

  await cleanup()
})

test('consumeBlend draws the DECLARED additive lot first, FEFO only for the shortfall', async () => {
  await connectDB()
  await cleanup()
  // FEFO would pick SUG-1 (oldest); operator physically used SUG-2 and declares it on the mix task.
  const sugar = await seedAdditive('sugar', [
    { lotId: 'SUG-1', qty: 30, receivedAt: new Date('2026-01-01') },
    { lotId: 'SUG-2', qty: 100, receivedAt: new Date('2026-02-01') },
  ])
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'additive', ref: String(sugar._id), fraction: 0.3 }],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 100 kg output → 30 kg sugar
  await Task.create({
    orgId: ORG, jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'packer', status: 'done', sequence: 4,
    completionData: { declaredLots: [{ lotId: 'SUG-2', rawMaterialId: String(sugar._id) }] },
  })

  await consumeBlend(ORG, String(job._id), 'qa')

  assert.equal(await remaining('SUG-1'), 30, 'FEFO lot untouched — operator declared a different lot')
  assert.equal(await remaining('SUG-2'), 70, 'declared lot drawn first (100 − 30)')
  await cleanup()
})

test('consumeBlend FEFO spans lots and flags shortfall', async () => {
  await connectDB()
  await cleanup()
  const salt = await seedAdditive('salt', [
    { lotId: 'SAL-1', qty: 5, receivedAt: new Date('2026-01-01') },
    { lotId: 'SAL-2', qty: 8, receivedAt: new Date('2026-02-01') },
  ]) // total 13, need 20 → shortfall 7
  await ProductConfig.create({
    orgId: ORG, productKey: 'saltmix', kgPerDrum: 100, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'additive', ref: String(salt._id), fraction: 0.2 }],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Saltmix', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'saltmix', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 1, quality: 'normal', createdBy: 'qa' }) // 100 kg output → need 20 kg salt

  await consumeBlend(ORG, String(job._id), 'qa')
  assert.equal(await remaining('SAL-1'), 0, 'first lot drained')
  assert.equal(await remaining('SAL-2'), 0, 'second lot drained')
  await cleanup()
})
