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

// End-to-end walkthrough seed (W4 verification): one in-house Ragi 500g job that starts at MILLING and
// flows through sieving → moisture QC → batch code → coding → labels → the MERGED Pack card (fill+seal+
// carton) → parallel non-blocking QC Gate. Runs against mflow_dev (MONGODB_DB in backend/.env).
//
//   cd backend && npx ts-node src/seed-e2e-walkthrough.ts
//
// Log in as tahsin@millstory.in (has every role + the cartoning skill) to walk all steps solo.
const ORG = 'millstory-bangalore'
const SKU = 'RAGI-500-STICKER'   // blank-pouch ragi SKU: front_label + back_label + 500g clear pouch
const PACK_G = 500
const TARGET_UNITS = 100         // → 5 cartons at 20/carton (reconciles cleanly)

async function seed() {
  await connectDB()

  // Regenerate cleanly: purge any prior walkthrough job(s) + their operational children so re-running
  // gives a single fresh E2E-1 rather than stacking duplicates.
  const priorIds = (await ProductionJob.find({ orgId: ORG, shortId: 'E2E-1' }).select('_id').lean()).map(j => j._id)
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
    console.log(`   purged ${priorIds.length} prior E2E-1 job(s)`)
  }

  // Packs-per-carton for 500g so the merged Pack card can reconcile sealed pouches vs cartons.
  await CartonConfig.findOneAndUpdate(
    { orgId: ORG, packSizeGrams: PACK_G },
    { $set: { packsPerCarton: 20, createdBy: 'seed-e2e' } },
    { upsert: true },
  )

  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG,
    shortId: 'E2E-1',
    product: 'Ragi Flour 500g',
    productCategory: 'flour',
    qty: 50, unit: 'kg',
    grainVariety: 'ragi',
    packForm: 'pouch',
    packSizeGrams: PACK_G,
    targetUnits: TARGET_UNITS,
    productionMode: 'in_house',
    clientName: 'Walkthrough Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: SKU,
    poNumber: 'E2E-PO-1',
    hsn: '1102',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 60,
    deliveryDeadline: new Date(now + 5 * 24 * 60 * 60 * 1000),
    isTest: true,          // purgeable test data
    createdBy: 'seed-e2e',
  } as any)

  await createTasksForJob(String(job._id), ORG, 'flour')
  const tasks = await Task.find({ jobId: job._id }).sort({ sequence: 1 }).select('taskType status sequence roleRequired').lean()

  console.log(`\n✅ Walkthrough job created: ${job.get('shortId')}  (id ${job._id})`)
  console.log(`   Ragi 500g · ${TARGET_UNITS} units target · in-house · SKU ${SKU} · 20 packs/carton\n`)
  console.log('   Task graph (start at the first "ready" task):')
  for (const t of tasks) {
    console.log(`     [${String(t.status).padEnd(11)}] seq ${String(t.sequence).padEnd(5)} ${String(t.taskType).padEnd(28)} (${t.roleRequired})`)
  }
  console.log('\n   Log in as tahsin@millstory.in — you hold every role + the cartoning skill.\n')
  await mongoose.connection.close()
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
