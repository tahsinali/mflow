import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'
import CartonConfig from './models/CartonConfig'
import Task from './models/Task'
import PackTally from './models/PackTally'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import MillRun from './models/MillRun'
import SystemFlag from './models/SystemFlag'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

// End-to-end walkthrough seed (runs against mflow_dev). Creates:
//   E2E-1   — a Ragi 500g job at the START (milling) to walk the whole graph.
//   E2E-2   — a Ragi 500g job PRE-STAGED at packing (Apply Batch Code ready) to jump straight to the
//             packing lane: Apply Batch Code → Apply Stickers → Pack & Carton → QC Gate.
//   E2E-SUP — a bit of QC-passed Ragi flour in the shared pool so E2E-2's Pack card doesn't soft-block.
//
//   cd backend && npx ts-node src/seed-e2e-walkthrough.ts
//
// Log in as tahsin@millstory.in (every role + the cartoning skill) to walk all steps solo.
const ORG = 'millstory-bangalore'
const SKU = 'RAGI-500-STICKER'   // blank-pouch ragi SKU: front_label + back_label + 500g clear pouch
const PACK_G = 500
const TARGET_UNITS = 100         // → 5 cartons at 20/carton
const SHORT_IDS = ['E2E-1', 'E2E-2', 'E2E-SUP']

async function seed() {
  await connectDB()

  // Regenerate cleanly: purge any prior walkthrough jobs + their operational children.
  const priorIds = (await ProductionJob.find({ orgId: ORG, shortId: { $in: SHORT_IDS } }).select('_id').lean()).map(j => j._id)
  if (priorIds.length) {
    await Promise.all([
      Task.deleteMany({ jobId: { $in: priorIds } }),
      PackTally.deleteMany({ jobId: { $in: priorIds } }),
      SubLot.deleteMany({ jobId: { $in: priorIds } }),
      SubLotLedger.deleteMany({ consumingJobId: { $in: priorIds } }),
      MillRun.deleteMany({ jobId: { $in: priorIds } }),
      SystemFlag.deleteMany({ 'payload.jobId': { $in: priorIds.map(String) } }),
      ProductionJob.deleteMany({ _id: { $in: priorIds } }),
    ])
    console.log(`   purged ${priorIds.length} prior walkthrough job(s)`)
  }

  // Packs-per-carton for 500g so the merged Pack card can reconcile sealed pouches vs cartons.
  await CartonConfig.findOneAndUpdate(
    { orgId: ORG, packSizeGrams: PACK_G },
    { $set: { packsPerCarton: 20, createdBy: 'seed-e2e' } },
    { upsert: true },
  )

  const now = Date.now()
  const deadline = new Date(now + 5 * 24 * 60 * 60 * 1000)
  const base = {
    orgId: ORG, product: 'Ragi Flour 500g', productCategory: 'flour', qty: 50, unit: 'kg',
    grainVariety: 'ragi', packForm: 'pouch', packSizeGrams: PACK_G, targetUnits: TARGET_UNITS,
    productionMode: 'in_house', clientName: 'Walkthrough Foods', clientGstin: '29AAAAA0000A1Z5',
    clientSku: SKU, poNumber: 'E2E-PO-1', hsn: '1102', gstRate: 5, coo: 'India', unitSellPrice: 60,
    deliveryDeadline: deadline, isTest: true, createdBy: 'seed-e2e',
  }

  // ── E2E-1: full walkthrough from milling ──
  const job1 = await ProductionJob.create({ ...base, shortId: 'E2E-1' } as any)
  await createTasksForJob(String(job1._id), ORG, 'flour')

  // ── E2E-SUP: QC-passed Ragi flour in the shared pool (so E2E-2's Pack card has flour to draw) ──
  const sup = await ProductionJob.create({
    ...base, shortId: 'E2E-SUP', product: 'Ragi Flour (pool stock)', qty: 210, targetUnits: 0,
    millingOnly: true, status: 'completed',
  } as any)
  await SubLot.create({
    orgId: ORG, jobId: sup._id, index: 1, kg: 210, quality: 'normal', status: 'pending',
    qcPassed: true, createdBy: 'seed-e2e',
  } as any)

  // ── E2E-2: pre-staged at packing (Apply Batch Code ready), with batch-code label fields set ──
  const packing = new Date(now)
  const expiry = new Date(now + 180 * 24 * 60 * 60 * 1000)
  const job2 = await ProductionJob.create({
    ...base, shortId: 'E2E-2', poNumber: 'E2E-PO-2',
    batchCode: 'RGI-E2E-02', batchCodeApproved: true, packingDate: packing, shelfLifeDays: 180,
    expiryDate: expiry, mrp: 75,
  } as any)
  await createTasksForJob(String(job2._id), ORG, 'flour')
  await stageJobToStep(String(job2._id), 'packer_code_all_pouches', 'ready')

  console.log(`\n✅ Seeded ${SHORT_IDS.join(', ')} (org ${ORG})`)
  console.log(`   E2E-1  — walk from milling (id ${job1._id})`)
  console.log(`   E2E-2  — jump to packing: Apply Batch Code → Apply Stickers → Pack & Carton → QC Gate (id ${job2._id})`)
  console.log(`   E2E-SUP — 210 kg QC-passed Ragi flour in the pool\n`)
  console.log('   Log in as tahsin@millstory.in — every role + the cartoning skill.\n')
  await mongoose.connection.close()
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
