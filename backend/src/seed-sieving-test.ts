/**
 * Seed two sieving fixtures to exercise the W1/W8 consolidation on localhost (mflow_dev,
 * millstory-bangalore). Idempotent; hard-guarded to refuse any DB that isn't mflow_dev.
 *
 * Run:  cd backend && npx tsx src/seed-sieving-test.ts
 *
 *  - SV-1 parked at siever_sieve_run  → Sieve Run card: add a sub-lot, enter choker kg, Complete.
 *  - SV-2 parked at siever_clean_sieve_post_run → Post-Run Clean card: test the
 *    "No clean needed (same variety next)" skip button.
 * Log in as siever@millstory.in → /tasks. (SV-1 also needs the QM moisture gate after the run.)
 */
import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

const ORG = 'millstory-bangalore'
const CLIENT = 'SievingTest'

async function makeJob(shortId: string, stageAt: string) {
  const job = await ProductionJob.create({
    orgId: ORG, shortId, product: 'Sharbati Flour', grainVariety: 'sharbati', productCategory: 'flour' as const,
    qty: 200, unit: 'kg', targetUnits: 200, packSizeGrams: 1000,
    deliveryDeadline: new Date('2026-08-20'), createdBy: 'seed-sieving-test', clientName: CLIENT,
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), stageAt, 'ready')
  const t = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: stageAt }).select('status').lean()
  return { job, status: t?.status }
}

async function main() {
  await connectDB()
  const db = mongoose.connection.db!
  console.log('Connected to DB:', db.databaseName)
  if (db.databaseName !== 'mflow_dev') {
    throw new Error(`Refusing to seed: expected mflow_dev but connected to "${db.databaseName}". Check backend/.env MONGODB_DB.`)
  }

  // Idempotent cleanup of the prior sieving fixture (+ its tasks + sub-lots).
  const prior = await ProductionJob.find({ orgId: ORG, clientName: CLIENT }).select('_id').lean()
  const ids = prior.map(j => j._id)
  const del = await Promise.all([
    Task.deleteMany({ orgId: ORG, jobId: { $in: ids } }),
    SubLot.deleteMany({ orgId: ORG, jobId: { $in: ids } }),
    ProductionJob.deleteMany({ orgId: ORG, clientName: CLIENT }),
  ])
  console.log('Cleaned prior sieving fixture:', del.map(d => d.deletedCount))

  const a = await makeJob('SV-1', 'siever_sieve_run')
  const b = await makeJob('SV-2', 'siever_clean_sieve_post_run')

  console.log(`\nDone (log in as siever@millstory.in → /tasks):`)
  console.log(`  SV-1  Sharbati — parked at Sieve Run = ${a.status}. Add a sub-lot, enter choker kg, Complete. Then QM does the moisture gate.`)
  console.log(`  SV-2  Sharbati — parked at Post-Run Clean = ${b.status}. Test the "No clean needed (same variety next)" skip button.`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
