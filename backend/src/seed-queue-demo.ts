import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { startOfTodayIST } from './services/poExpiry'
import { assignShortId } from './services/shortId'

// Throwaway seed to exercise the Task Queue readability/card-identity UI in-browser.
// DELETE before production. Re-running cleans up its own prior data (clientName 'QueueDemo').
const ORG = 'millstory-bangalore'
const CLIENT = 'QueueDemo'
const sot = () => startOfTodayIST().getTime()
const day = 864e5

async function cleanup() {
  const prior = await ProductionJob.find({ orgId: ORG, clientName: CLIENT }).select('_id')
  const ids = prior.map(j => j._id)
  if (ids.length) await Promise.all([Task.deleteMany({ jobId: { $in: ids } }), ProductionJob.deleteMany({ _id: { $in: ids } })])
}

async function mkJob(product: string, variety: string, dueOffsetDays: number) {
  const deadline = new Date(sot() + dueOffsetDays * day)
  const shortId = await assignShortId(ORG, variety)
  return ProductionJob.create({
    orgId: ORG, product, productCategory: 'flour', qty: 100, unit: 'kg',
    targetUnits: 100, packSizeGrams: 1000, deliveryDeadline: deadline,
    grainVariety: variety, status: 'in_progress', clientName: CLIENT, shortId, createdBy: 'seed-queue',
  })
}
async function mkTask(jobId: any, taskType: string, role: string, dueOffsetDays: number, seq = 1) {
  return Task.create({
    orgId: ORG, jobId, taskType, roleRequired: role as any, status: 'ready' as any, sequence: seq,
    dueDate: new Date(sot() + dueOffsetDays * day),
  })
}

async function main() {
  await connectDB()
  await cleanup()

  // PACKER per-task cards: 4 varieties, dues spanning today/overdue -> later (divider shows).
  for (const [product, variety, due] of [
    ['Sharbati Atta 1kg', 'sharbati', -1],
    ['Ragi Atta 1kg', 'ragi', 0],
    ['Multigrain Atta 1kg', 'multigrain', 2],
    ['Bajra Atta 1kg', 'bajra', 4],
  ] as [string, string, number][]) {
    const job = await mkJob(product, variety, due)
    await mkTask(job._id, 'packer_fill_pouches', 'packer', due)
  }

  // SIEVER run cards: two sharbati orders consolidate into one SH run (per-order IDs), plus a ragi run.
  for (const [product, variety, due] of [
    ['Sharbati Atta 1kg', 'sharbati', 0],
    ['Sharbati Atta 5kg', 'sharbati', 1],
    ['Ragi Atta 1kg', 'ragi', 3],
  ] as [string, string, number][]) {
    const job = await mkJob(product, variety, due)
    await mkTask(job._id, 'siever_sieve_run', 'siever', due)
  }

  console.log('\n=== Queue demo seeded ===')
  console.log('Log in as PACKER -> /tasks: 4 per-task cards (color border + SH-7/RG-/MG-/BJ- chips); "Can wait" divider after the today/overdue ones.')
  console.log('Log in as SIEVER -> /tasks: a Sharbati run card (code SH, 2 orders w/ per-order IDs) + a Ragi run; divider between today vs later.')
  console.log('Start a task, then complete it -> green "Done ✓" afterglow then collapse.')
  console.log('Cleanup: re-run this script (idempotent) or delete jobs with clientName "QueueDemo".\n')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
