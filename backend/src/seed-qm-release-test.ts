import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// Throwaway test seed: one job parked at the QM batch-code RELEASE step
// (qm_release_batch_code = ready, batch code NOT yet set) so the WS-3 fields on
// ReleaseBatchCodeForm can be seen in the browser — Batch code + Packing date +
// Shelf life (days) + read-only derived Expiry + MRP.
//   Run:  cd backend && npx ts-node src/seed-qm-release-test.ts
//   Then: log in as the quality manager (vedika@millstory.in) → My Tasks →
//         open "Release batch code".
// isTest/jobId-linked → clears via /admin "Purge test data". Self-cleans its own prior runs.

const ORG = 'millstory-bangalore'
const CLIENT = 'QMReleaseTest'   // self-clean tag
const BY = 'seed-script'

async function seed() {
  await connectDB()

  // Self-clean prior runs (scoped to this seed's clientName).
  const prior = await ProductionJob.find({ orgId: ORG, clientName: CLIENT }).select('_id').lean()
  if (prior.length) {
    const ids = prior.map(j => j._id)
    await Task.deleteMany({ orgId: ORG, jobId: { $in: ids } })
    await ProductionJob.deleteMany({ _id: { $in: ids } })
    console.log(`Cleaned ${ids.length} prior ${CLIENT} job(s).`)
  }

  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Sharbati Atta (QM release test)', productCategory: 'flour',
    qty: 50, unit: 'kg', deliveryDeadline: new Date(now + 7 * 86400_000),
    clientName: CLIENT, grainVariety: 'sharbati', clientSku: 'QM-REL-500',
    packSizeGrams: 500, targetUnits: 100, packForm: 'pouch',
    // No batchCode / mfgDate / expiryDate / mrp — that's exactly what QM fills at release.
    isTest: true, createdBy: BY,
  })

  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Advance everything before the QM release step to done; set that step ready.
  const tasks = await Task.find({ jobId: job._id })
  const rel = tasks.find(t => t.get('taskType') === 'qm_release_batch_code')
  if (!rel) { console.error('qm_release_batch_code task not found in the flour graph.'); process.exit(1) }
  const relSeq = rel.get('sequence') as number
  for (const t of tasks) {
    const seq = t.get('sequence') as number
    if (seq < relSeq) await Task.findByIdAndUpdate(t._id, { status: 'done', completedAt: new Date() })
    else if (t._id.equals(rel._id)) await Task.findByIdAndUpdate(t._id, { status: 'ready', readyAt: new Date() })
  }

  console.log('\nQM batch-code release test job ready.')
  console.log(`  Job: ${job._id}  ·  SKU QM-REL-500  ·  client ${CLIENT}`)
  console.log('  Log in as the quality manager (vedika@millstory.in) → My Tasks →')
  console.log('  open "Release batch code" → expect Batch code, Packing date,')
  console.log('  Shelf life (days), auto-derived Expiry, and MRP.\n')
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
