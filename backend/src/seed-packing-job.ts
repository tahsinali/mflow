import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// Fast-forward seed for testing the PACKING + DISPATCH flow without clicking through
// the ~16 upstream milling/sieving/QC steps. Creates a fresh job, then marks every task
// before "Release Batch Code" done and unlocks it — so the QM release screen is the first
// thing ready, with the packing loggers + dispatch one step behind it.
const ORG = 'millstory-bangalore'
const RELEASE_TASK = 'qm_release_batch_code'

async function seed() {
  await connectDB()

  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG,
    product: 'Ragi Flour',
    productCategory: 'flour',
    qty: 500,
    unit: 'kg',
    status: 'in_progress',
    deliveryDeadline: new Date(now + 2 * 24 * 60 * 60 * 1000),
    expiryDate: new Date(now + 180 * 24 * 60 * 60 * 1000),
    clientName: 'FirstClub',
    grainVariety: 'ragi',
    packSizeGrams: 500,
    targetUnits: 1000,
    packForm: 'pouch',
    milledTotalKg: 510, // as if milling completed
    createdBy: 'seed-script',
  })

  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Find the Release Batch Code task's sequence, then mark everything before it done.
  const release = await Task.findOne({ orgId: ORG, jobId: job._id, taskType: RELEASE_TASK })
  if (!release) throw new Error('Release Batch Code task not found — is the workflow up to date?')
  const releaseSeq = release.get('sequence') as number

  await Task.updateMany(
    { orgId: ORG, jobId: job._id, sequence: { $lt: releaseSeq } },
    { $set: { status: 'done', completedAt: new Date(), assignedToName: 'seed', completionData: { method: 'seed_fast_forward' } } }
  )
  await Task.findByIdAndUpdate(release._id, { status: 'ready', readyAt: new Date() })

  console.log(`Packing-stage job created: ${job._id}`)
  console.log(`Ready now: "Release Batch Code" (log in as quality_manager) → then packer flow → dispatch.`)
  process.exit(0)
}

seed()
