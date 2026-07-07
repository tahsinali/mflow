/**
 * Seed a Mill Story client + a milled job parked at the QM "Release Batch Code" card, to exercise the
 * NEW auto-suggest batch-coding flow on localhost (mflow_dev, org millstory-bangalore). Idempotent;
 * hard-guarded to refuse any DB that isn't mflow_dev. (Distinct from seed-batchcode-test.ts, which
 * seeds the PACKER's coding step with a manual code.)
 *
 * Run:  cd backend && npx tsx src/seed-qm-batchcode-test.ts
 *
 * Creates:
 *  - ClientSkuMapping for 'FirstClub' (so it appears in Company Admin → Batch-code format; defaults Mill Story)
 *  - A Ragi job (grainVariety 'ragi' -> Mill Story code RGI) with its full task graph staged to
 *    qm_release_batch_code = ready, plus a MillRun dated 01 Jul 2026 so the milling date auto-fills.
 */
import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import MillRun from './models/MillRun'
import ClientSkuMapping from './models/ClientSkuMapping'
import ClientBatchFormat from './models/ClientBatchFormat'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

const ORG = 'millstory-bangalore'
const GSTIN = '29ZZFIRSTCLUB1Z0'
const CLIENT = 'FirstClub'
const SKU = 'BC-RAGI-1KG'
const millingDate = new Date('2026-07-01T09:00:00Z')

async function main() {
  await connectDB()
  const db = mongoose.connection.db!
  console.log('Connected to DB:', db.databaseName)
  if (db.databaseName !== 'mflow_dev') {
    throw new Error(`Refusing to seed: expected mflow_dev but connected to "${db.databaseName}". Check backend/.env MONGODB_DB.`)
  }

  // --- Idempotent cleanup of the prior QM-BC fixture ---
  const prior = await ProductionJob.find({ orgId: ORG, clientGstin: GSTIN }).select('_id').lean()
  const priorIds = prior.map(j => j._id)
  const del = await Promise.all([
    Task.deleteMany({ orgId: ORG, jobId: { $in: priorIds } }),
    MillRun.deleteMany({ orgId: ORG, jobId: { $in: priorIds } }),
    ProductionJob.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
    ClientSkuMapping.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
    ClientBatchFormat.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
  ])
  console.log('Cleaned prior QM-BC fixture:', del.map(d => d.deletedCount))

  // Client mapping — makes FirstClub appear in Company Admin's batch-format list (defaults Mill Story).
  await ClientSkuMapping.create({
    orgId: ORG, clientGstin: GSTIN, clientName: CLIENT, clientSku: SKU,
    grainVariety: 'ragi', productLabel: 'Ragi Atta 1kg Pouch', shortLabel: 'Ragi 1kg',
    packSizeGrams: 1000, gstRate: 5, status: 'confirmed',
  })

  // The job, with its full flour task graph staged to the QM batch-code card.
  const job = await ProductionJob.create({
    orgId: ORG, shortId: 'BC-1', product: 'Ragi Flour', grainVariety: 'ragi', productCategory: 'flour' as const,
    qty: 120, unit: 'kg', targetUnits: 120, packedUnits: 120, packSizeGrams: 1000,
    deliveryDeadline: new Date('2026-08-15'), createdBy: 'seed-qm-batchcode-test',
    clientGstin: GSTIN, clientName: CLIENT, clientSku: SKU, shelfLifeDays: 180, mrp: 199,
  })  // isTest defaults to true at the schema level (test data)
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), 'qm_release_batch_code', 'ready')

  // A mill run so the QM card auto-fills a real milling date (backdated for realism).
  const run = await MillRun.create({ orgId: ORG, jobId: job._id, equipmentId: job._id, millNumber: 1, status: 'done', createdBy: 'seed-qm-batchcode-test' })
  await MillRun.updateOne({ _id: run._id }, { $set: { createdAt: millingDate } }, { timestamps: false })

  const relTask = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: 'qm_release_batch_code' }).select('status').lean()
  console.log(`\nDone. Job ${job.get('shortId')} (Ragi, client ${CLIENT}) parked at qm_release_batch_code = ${relTask?.status}.`)
  console.log(`Log in as Quality Manager → Release Batch Code card. Milling date pre-fills to ${millingDate.toISOString().slice(0, 10)} → code auto-suggests RGI01G6 (editable).`)
  console.log(`FirstClub appears in Company Admin → Batch-code format (defaults Mill Story; toggle to NOICE to test).`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
