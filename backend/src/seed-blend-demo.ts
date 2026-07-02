// Demo seed for the assembly-blend feature (millstory-demo org, isolated from prod).
// Stands up a full pancake-blend chain so you can browser-test end-to-end:
//   • component flours (wheat_sharbati, ragi) with on-hand stock (via StockAdjustment)
//   • additives (sugar, leavening) as RawMaterials with received lots (for FEFO draw)
//   • a 'pancake' blend variety: productType:'blend' + blendRecipe (Σ fraction = 1.0)
//   • a packing BOM (1 blank pouch / unit) + pouch stock, so the later fill step has materials
//   • a confirmed ClientSkuMapping + a ProductionJob sitting at the blender_blend_mix step
//
// Run:  cd backend && npx ts-node src/seed-blend-demo.ts
// Re-runnable (idempotent): clears its own prior artifacts (tagged) before reseeding.
// SAFE: everything is scoped to orgId 'millstory-demo' (isolated); prod org is untouched.

import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import StockAdjustment from './models/StockAdjustment'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import ClientSkuMapping from './models/ClientSkuMapping'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import { createTasksForJob } from './services/taskEngine'

const ORG = 'millstory-demo'
const TAG = 'blend-demo-seed'           // marks docs this seed owns, for idempotent cleanup
const SKU = 'PANCAKE-1KG'
const GSTIN = 'DEMOGSTIN0001'
const SUGAR_LOT = 'DEMO-SUGAR-1'
const LEAVEN_LOT = 'DEMO-LEAVEN-1'
const POUCH_NAME = 'Pancake 1kg blank pouch (demo)'

async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG, createdBy: TAG }).select('_id')
  const jobIds = jobs.map(j => j._id)
  await Task.deleteMany({ jobId: { $in: jobIds } })
  await SubLot.deleteMany({ jobId: { $in: jobIds } })
  await ProductionJob.deleteMany({ orgId: ORG, createdBy: TAG })
  await StockAdjustment.deleteMany({ orgId: ORG, source: TAG })
  await RawMaterialLedger.deleteMany({ orgId: ORG, note: TAG })
  await GrainLot.deleteMany({ orgId: ORG, lotId: { $in: [SUGAR_LOT, LEAVEN_LOT] } })
  const pouch = await PackingMaterial.findOne({ orgId: ORG, name: POUCH_NAME }).select('_id')
  if (pouch) {
    await MaterialLedger.deleteMany({ orgId: ORG, materialId: pouch._id })
    await MaterialBom.deleteMany({ orgId: ORG, productSku: SKU })
    await PackingMaterial.deleteOne({ _id: pouch._id })
  }
}

async function seed() {
  await connectDB()
  console.log(`Seeding blend demo into org "${ORG}" …`)
  await cleanup()

  // 0. Ensure the demo org exists (don't clobber existing settings).
  await Organization.findOneAndUpdate(
    { slug: ORG },
    { $setOnInsert: { name: 'MillStory Demo', slug: ORG, type: 'platform_admin', productCategories: ['flour', 'spice', 'mix'], settings: {} } },
    { upsert: true },
  )

  // 1. Component intermediate flours — configs (don't clobber existing kgPerDrum) + on-hand stock.
  for (const variety of ['wheat_sharbati', 'ragi']) {
    await ProductConfig.findOneAndUpdate(
      { orgId: ORG, productKey: variety },
      { $setOnInsert: { kgPerDrum: 50, updatedBy: TAG } },
      { upsert: true },
    )
  }
  // wheat_sharbati is deliberately SHORT (40 kg on hand vs the blend's 60 kg demand) so demand
  // provisioning (Plan C) fires on seed and auto-creates a milling-only job for the 20 kg gap.
  // ragi is left sufficient (300 kg vs 20 kg demand) to show provisioning is selective per-component.
  await StockAdjustment.create([
    { orgId: ORG, grainVariety: 'wheat_sharbati', deltaKg: 40, reason: 'found_stock', source: TAG, createdBy: TAG },
    { orgId: ORG, grainVariety: 'ragi', deltaKg: 300, reason: 'found_stock', source: TAG, createdBy: TAG },
  ])

  // 2. Additives — RawMaterials (category 'additive') + received lots for FEFO draw.
  const additives: { key: string; name: string; lot: string; qty: number }[] = [
    { key: 'sugar', name: 'Sugar (demo)', lot: SUGAR_LOT, qty: 200 },
    { key: 'leavening', name: 'Leavening agent (demo)', lot: LEAVEN_LOT, qty: 50 },
  ]
  const additiveId: Record<string, string> = {}
  for (const a of additives) {
    const rm = await RawMaterial.findOneAndUpdate(
      { orgId: ORG, varietyKey: a.key },
      { $setOnInsert: { name: a.name, category: 'additive', createdBy: TAG } },
      { upsert: true, new: true },
    )
    additiveId[a.key] = String(rm!._id)
    await GrainLot.create({ orgId: ORG, rawMaterialId: rm!._id, lotId: a.lot, qtyReceived: a.qty, status: 'open', receivedBy: TAG, receivedAt: new Date() })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rm!._id, lotId: a.lot, delta: a.qty, reason: 'receipt', note: TAG, createdBy: TAG })
  }

  // 3. The pancake blend variety: productType 'blend' + recipe (fractions sum to 1.0).
  await ProductConfig.findOneAndUpdate(
    { orgId: ORG, productKey: 'pancake' },
    { $set: {
      kgPerDrum: 50, productType: 'blend', updatedBy: TAG,
      blendRecipe: [
        { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.6 },
        { kind: 'intermediate', ref: 'ragi', fraction: 0.2 },
        { kind: 'additive', ref: additiveId['sugar'], fraction: 0.15 },
        { kind: 'additive', ref: additiveId['leavening'], fraction: 0.05 },
      ],
    } },
    { upsert: true },
  )

  // 4. Packing material + BOM + stock, so the downstream fill step has pouches.
  const pouch = await PackingMaterial.create({ orgId: ORG, category: 'blank_pouch', name: POUCH_NAME, size: '1kg', tracking: 'derived', createdBy: TAG })
  await MaterialBom.findOneAndUpdate(
    { orgId: ORG, productSku: SKU },
    { $set: { lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: TAG } },
    { upsert: true },
  )
  await MaterialLedger.create({ orgId: ORG, materialId: pouch._id, delta: 500, reason: 'receipt', note: TAG, createdBy: TAG })

  // 5. The sellable SKU mapping (confirmed) → grainVariety 'pancake'.
  await ClientSkuMapping.findOneAndUpdate(
    { orgId: ORG, clientGstin: GSTIN, clientSku: SKU },
    { $set: {
      clientName: 'Demo Client', productLabel: 'Pancake Mix 1kg', shortLabel: 'Pancake 1kg',
      grainVariety: 'pancake', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
      status: 'confirmed',
    } },
    { upsert: true },
  )

  // 6. The production job — created with the blend variety so createTasksForJob picks blendWorkflow.
  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Pancake Mix 1kg', productCategory: 'mix',
    qty: 100, unit: 'kg',                            // 100 kg of mix to blend
    deliveryDeadline: new Date(now + 5 * 24 * 60 * 60 * 1000),
    grainVariety: 'pancake', clientGstin: GSTIN, clientSku: SKU, clientName: 'Demo Client',
    packSizeGrams: 1000, targetUnits: 100, packForm: 'pouch',
    productionMode: 'in_house', createdBy: TAG,   // isTest defaults true at schema level (demo data)
  })
  await createTasksForJob(String(job._id), ORG, 'mix')
  // Re-fetch from the DB: createTasksForJob unlocks root tasks AFTER building its return array,
  // so the returned objects still read 'locked'. The DB row is the source of truth ('ready').
  const blendTask = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: 'blender_blend_mix' }).select('status').lean()
  // Plan C: creating the blend job (above) fired provisionBlendComponents inside createTasksForJob,
  // which auto-created a milling-only job for any short intermediate component (wheat_sharbati here).
  const millingJobs = await ProductionJob.find({ orgId: ORG, millingOnly: true, createdBy: TAG }).select('shortId grainVariety qty status').lean()

  console.log('\n✅ Blend demo seeded.')
  console.log(`   Org:            ${ORG}`)
  console.log(`   Variety:        pancake (blend) = 60% wheat_sharbati + 20% ragi + 15% sugar + 5% leavening`)
  console.log(`   Component pool: wheat_sharbati 40 kg (SHORT vs 60 kg demand), ragi 300 kg (on-hand)`)
  console.log(`   Additives:      sugar 200 kg (${SUGAR_LOT}), leavening 50 kg (${LEAVEN_LOT})`)
  console.log(`   SKU:            ${SKU} (Pancake Mix 1kg) + BOM (1 pouch/unit, 500 pouches in stock)`)
  console.log(`   Job:            ${job._id}  (100 kg target → 100 units)`)
  console.log(`   Blend task:     ${blendTask?._id ?? 'NOT FOUND'} (${blendTask?.status})  → role: miller`)
  if (millingJobs.length) {
    console.log(`\n   🏭 Plan C fired — auto-created milling-only job(s) for short components:`)
    for (const m of millingJobs) console.log(`      • ${m.shortId}  ${m.grainVariety}  ${m.qty} kg  (${m.status})  [millingOnly]`)
  } else {
    console.log(`\n   ⚠️  No milling-only job created — check that wheat_sharbati demand (60kg) exceeds on-hand.`)
  }
  console.log('\nNext: log in as a user with the miller role, open "Blend & Mix", log 2 drums (=100 kg),')
  console.log('complete it, then watch wheat/ragi/sugar/leavening draw down and the pancake pool rise.')
  console.log('The auto-created wheat_sharbati milling job appears in the job list to mill the 20 kg gap.')
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
