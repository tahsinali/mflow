import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import Vendor from './models/Vendor'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { createTasksForJob } from './services/taskEngine'

// Packing-MATERIALS test seed. Unlike seed-stock-test-data (which marks fill DONE and so can
// never exercise material consumption), this drops a packer at the FILL step with everything
// wired: a vendor, a catalog, a BOM keyed on the job's clientSku, and deterministic starting
// stock — so filling in the UI decrements on-hand and you can watch thresholds/alerts/POs.
const ORG = 'millstory-bangalore'
const BY = 'seed-pm'
const CLIENT_SKU = 'PMTEST-RAGI-1KG'
const FILL_TASK = 'packer_fill_pouches'
const TARGET_UNITS = 100 // small, easy to count by hand

// Per-material starting on-hand, chosen so one 100-unit fill spreads across ok / amber / red:
//   printed pouch 350 → 250 (amber<300)   front label 1500 → 1400 (ok)   back label 150 → 50 (red<100)
const MATERIALS = [
  { key: 'pm-printed-ragi-1kg', category: 'printed_pouch', name: 'Ragi 1kg printed pouch', size: '1kg',
    productSku: CLIENT_SKU, tracking: 'derived', bomDefault: true, startOnHand: 350,
    parLevel: 1000, amberThreshold: 300, redThreshold: 100, orderMultiple: 500 },
  { key: 'pm-front-ragi-1kg', category: 'front_label', name: 'Ragi 1kg front label',
    productSku: CLIENT_SKU, tracking: 'derived', bomDefault: true, startOnHand: 1500,
    parLevel: 1000, amberThreshold: 300, redThreshold: 100, orderMultiple: 1000 },
  { key: 'pm-back-ragi-1kg', category: 'back_label', name: 'Ragi 1kg back label',
    productSku: CLIENT_SKU, tracking: 'derived', bomDefault: true, startOnHand: 150,
    parLevel: 1000, amberThreshold: 300, redThreshold: 100, orderMultiple: 1000 },
  { key: 'pm-blank-1kg', category: 'blank_pouch', name: '1kg blank pouch', size: '1kg',
    tracking: 'derived', bomDefault: false, startOnHand: 800,
    parLevel: 1000, amberThreshold: 300, redThreshold: 100, orderMultiple: 500 },
  { key: 'pm-tape', category: 'consumable', name: 'Packing tape',
    tracking: 'manual', bomDefault: false, startOnHand: 0,
    parLevel: 0, amberThreshold: 0, redThreshold: 0, orderMultiple: 1 },
] as const

async function seed() {
  await connectDB()

  // Vendor (idempotent), set as preferred on every derived material below.
  const vendor = await Vendor.findOneAndUpdate(
    { orgId: ORG, name: 'PackPro Supplies' },
    { $setOnInsert: { address: 'Peenya Industrial Area, Bengaluru', gstin: '29ABCDE1234F1Z5',
      contact: 'orders@packpro.example · 98860 11223', active: true, createdBy: BY, isTest: true } },
    { upsert: true, new: true },
  )

  // Catalog (idempotent on name); collect _ids and reset their ledger for a clean on-hand.
  const idByKey: Record<string, string> = {}
  for (const m of MATERIALS) {
    const doc = await PackingMaterial.findOneAndUpdate(
      { orgId: ORG, name: m.name },
      { $set: {
          category: m.category, size: (m as any).size, productSku: (m as any).productSku,
          tracking: m.tracking, unit: 'pieces', active: true,
          preferredVendorId: m.tracking === 'derived' ? vendor._id : undefined,
          parLevel: m.parLevel, amberThreshold: m.amberThreshold,
          redThreshold: m.redThreshold, orderMultiple: m.orderMultiple,
        }, $setOnInsert: { createdBy: BY, isTest: true } },
      { upsert: true, new: true },
    )
    idByKey[m.key] = String(doc._id)
  }

  // Deterministic on-hand: wipe THIS seed's materials' ledger, then add fresh stock_in.
  const matIds = Object.values(idByKey)
  await MaterialLedger.deleteMany({ orgId: ORG, materialId: { $in: matIds } })
  const stockRows = MATERIALS.filter(m => m.startOnHand > 0).map(m => ({
    orgId: ORG, materialId: idByKey[m.key], delta: m.startOnHand,
    reason: 'stock_in', note: 'seed-pm initial stock', createdBy: BY, isTest: true,
  }))
  if (stockRows.length) await MaterialLedger.insertMany(stockRows)

  // BOM for the client SKU: printed pouch + front + back labels, 1 each per unit (defaults).
  const bomLines = MATERIALS.filter(m => m.bomDefault).map(m => ({
    materialId: idByKey[m.key], qty: 1, isDefault: true,
  }))
  await MaterialBom.findOneAndUpdate(
    { orgId: ORG, productSku: CLIENT_SKU },
    { $set: { lines: bomLines, updatedBy: BY, isTest: true } },
    { upsert: true },
  )

  // The packing job, carrying the clientSku so the fill screen auto-prefills the BOM.
  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG,
    product: 'Ragi Atta 1kg (PM test)',
    productCategory: 'flour',
    productionMode: 'in_house',
    qty: TARGET_UNITS * 1, // 1kg/unit → 100 kg
    unit: 'kg',
    status: 'in_progress',
    deliveryDeadline: new Date(now + 2 * 24 * 60 * 60 * 1000), // within default 3-day stock horizon
    expiryDate: new Date(now + 180 * 24 * 60 * 60 * 1000),
    clientName: 'PM Test Client',
    clientSku: CLIENT_SKU,
    grainVariety: 'ragi',
    packSizeGrams: 1000,
    targetUnits: TARGET_UNITS,
    packForm: 'pouch',
    milledTotalKg: 110, // as if milling completed
    isTest: true,
    createdBy: BY,
  })

  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Fast-forward: mark every task before Fill done, leave Fill ready (the first thing the packer sees).
  const fill = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: FILL_TASK })
  if (!fill) throw new Error('Fill task not found — is the workflow up to date?')
  const fillSeq = fill.get('sequence') as number
  await Task.updateMany(
    { orgId: ORG, jobId: job._id, sequence: { $lt: fillSeq } },
    { $set: { status: 'done', completedAt: new Date(), assignedToName: 'seed', completionData: { method: 'seed_fast_forward' } } },
  )
  await Task.findByIdAndUpdate(fill._id, { status: 'ready', readyAt: new Date() })

  console.log('\n✓ PM test seed complete.')
  console.log(`  Job ${job._id} — "Ragi Atta 1kg (PM test)" — clientSku ${CLIENT_SKU}, target ${TARGET_UNITS} units.`)
  console.log('  Starting on-hand: printed pouch 350, front label 1500, back label 150, blank pouch 800, tape 0(manual).')
  console.log('  BOM (default): 1 printed pouch + 1 front label + 1 back label per unit.')
  console.log('\n  Test flow:')
  console.log('   1. Log in as packer → Task Queue shows "Fill Pouches/Jars" READY. Start it.')
  console.log('   2. Default materials are pre-filled from the BOM; swap one to the blank pouch to test substitution.')
  console.log(`   3. Log ${TARGET_UNITS} units + scrap a few back labels. Complete Filling.`)
  console.log('   4. /materials → printed pouch should be ~250 (amber), back label ~50 (red); banner shows projected shortfall.')
  console.log('   5. /materials/po → "Generate drafts from low stock" → approve (plant_manager) → PDF → receive.')
  console.log('\n  Re-run anytime: wipes the ledger for these 5 test materials (clean on-hand slate) and creates a fresh job. Real production materials/jobs are untouched.')
  process.exit(0)
}

seed().catch(e => { console.error(e); process.exit(1) })
