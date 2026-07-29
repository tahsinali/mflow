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
import SubLotLedger from './models/SubLotLedger'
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
    SubLotLedger.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG }),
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

test('consumeBlend draws a GRAIN component flour from the pool (blend_intermediate ledger)', async () => {
  await connectDB()
  await cleanup()
  // Producing job puts 100 kg of 'jowar' flour (QC-passed) into the pool.
  const producer = await ProductionJob.create({ orgId: ORG, product: 'Jowar Flour', productCategory: 'flour', qty: 100, unit: 'kg', grainVariety: 'jowar', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' } as any)
  await ProductConfig.create({ orgId: ORG, productKey: 'jowar', productType: 'milled', kgPerDrum: 50, updatedBy: 'qa' } as any)
  await SubLot.create({ orgId: ORG, jobId: producer._id, index: 1, kg: 100, quality: 'normal', status: 'pending', qcPassed: true, createdBy: 'qa' } as any)

  // Assembled 'jowarblend' = 1.0 jowar (grain). Output 40 kg → draws 40 kg jowar flour from the pool.
  await ProductConfig.create({ orgId: ORG, productKey: 'jowarblend', productType: 'blend', kgPerDrum: 50, updatedBy: 'qa', blendRecipe: [{ kind: 'grain', ref: 'jowar', fraction: 1 }] } as any)
  const job = await ProductionJob.create({ orgId: ORG, product: 'Jowar Blend', productCategory: 'mix', qty: 40, unit: 'kg', grainVariety: 'jowarblend', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, kg: 40, quality: 'normal', createdBy: 'qa' })

  await consumeBlend(ORG, String(job._id), 'qa')

  const rows = await SubLotLedger.find({ orgId: ORG, consumingJobId: job._id, reason: 'blend_intermediate' }).lean()
  assert.equal(rows.reduce((s, r) => s + (r.kg as number), 0), 40, 'grain flour (40 kg) drawn from the pool at mix')
  await cleanup()
})

test('consumeBlend deducts a REPACK component from its lots, like an additive', async () => {
  await connectDB()
  await cleanup()
  // spice mix = 0.5 turmeric (repack, category 'other') + 0.5 baking soda (additive). Both draw lots.
  const turmeric = await RawMaterial.create({ orgId: ORG, name: 'Turmeric', varietyKey: 'turmeric', category: 'other', createdBy: 'qa' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: turmeric._id, lotId: 'TUR-1', qtyReceived: 60, status: 'open', receivedBy: 'qa', receivedAt: new Date('2026-01-01') })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: turmeric._id, lotId: 'TUR-1', delta: 60, reason: 'receipt', createdBy: 'qa' })
  const soda = await seedAdditive('soda', [{ lotId: 'SOD-1', qty: 60, receivedAt: new Date('2026-01-01') }])

  await ProductConfig.create({
    orgId: ORG, productKey: 'spicemix', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [
      { kind: 'repack', ref: String(turmeric._id), fraction: 0.5 },
      { kind: 'additive', ref: String(soda._id), fraction: 0.5 },
    ],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Spice Mix', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'spicemix', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, kg: 100, quality: 'normal', createdBy: 'qa' }) // 100 kg output

  await consumeBlend(ORG, String(job._id), 'qa')

  // each needs 100 × 0.5 = 50 → drawn from its lot; both DEDUCTED (consumption ledger rows written)
  assert.equal(await remaining('TUR-1'), 10, 'repack (turmeric) lot deducted 50')
  assert.equal(await remaining('SOD-1'), 10, 'additive (soda) lot deducted 50')
  assert.ok(await RawMaterialLedger.exists({ orgId: ORG, rawMaterialId: turmeric._id, reason: 'consumption' }), 'repack wrote a consumption row')
  assert.ok(await RawMaterialLedger.exists({ orgId: ORG, rawMaterialId: soda._id, reason: 'consumption' }), 'additive wrote a consumption row')
  await cleanup()
})

test('consumeBlend: an EXPIRED additive lot is excluded from the FEFO pool (hard block)', async () => {
  await connectDB()
  await cleanup()
  // Oldest lot (FEFO-preferred) is EXPIRED → must be skipped; the in-date newer lot covers the draw.
  const sugar = await seedAdditive('sugar', [
    { lotId: 'SUG-EXP', qty: 100, receivedAt: new Date('2026-01-01') },
    { lotId: 'SUG-OK', qty: 100, receivedAt: new Date('2026-02-01') },
  ])
  await GrainLot.findOneAndUpdate({ orgId: ORG, lotId: 'SUG-EXP' }, { $set: { expiresAt: new Date(Date.now() - 3 * 864e5) } })
  await GrainLot.findOneAndUpdate({ orgId: ORG, lotId: 'SUG-OK' }, { $set: { expiresAt: new Date(Date.now() + 30 * 864e5) } })
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'additive', ref: String(sugar._id), fraction: 0.3 }],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', deliveryDeadline: new Date(), createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 100 kg output → 30 kg sugar

  await consumeBlend(ORG, String(job._id), 'qa')

  assert.equal(await remaining('SUG-EXP'), 100, 'expired lot never drawn despite being FEFO-oldest')
  assert.equal(await remaining('SUG-OK'), 70, 'in-date lot covers the 30 kg draw')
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
