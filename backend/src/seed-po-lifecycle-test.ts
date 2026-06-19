import 'dotenv/config'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import PackTally from './models/PackTally'
import { startOfTodayIST, sweepExpiredPos } from './services/poExpiry'

// Throwaway seed to exercise the PO-lifecycle UI in-browser (Monitor / recommendations /
// expiry+reopen). DELETE before production. Re-running cleans up its own prior data.
const ORG = 'millstory-bangalore'
const MON = 'PO-MON-TEST'
const EXP = 'PO-EXP-TEST'
const sot = () => startOfTodayIST().getTime()
const day = 864e5

async function cleanup() {
  const prior = await PoDraft.find({ orgId: ORG, poNumber: { $in: [MON, EXP] } }).select('createdJobIds')
  const jobIds = prior.flatMap(p => (p.get('createdJobIds') as any[]) ?? [])
  if (jobIds.length) {
    await Promise.all([
      Task.deleteMany({ jobId: { $in: jobIds } }),
      SubLot.deleteMany({ jobId: { $in: jobIds } }),
      PackTally.deleteMany({ jobId: { $in: jobIds } }),
      ProductionJob.deleteMany({ _id: { $in: jobIds } }),
    ])
  }
  await PoDraft.deleteMany({ orgId: ORG, poNumber: { $in: [MON, EXP] } })
}

async function mkJob(product: string, variety: string, status: string, deadline: Date) {
  return ProductionJob.create({
    orgId: ORG, product, productCategory: 'flour', qty: 100, unit: 'kg',
    targetUnits: 100, packSizeGrams: 1000, deliveryDeadline: deadline,
    grainVariety: variety, status: status as any, createdBy: 'seed-lifecycle',
  })
}
async function mkTask(jobId: any, taskType: string, role: string, status: string, seq: number, dueOffsetDays: number) {
  return Task.create({
    orgId: ORG, jobId, taskType, roleRequired: role as any, status: status as any,
    sequence: seq, dueDate: new Date(sot() + dueOffsetDays * day),
  })
}

async function main() {
  await connectDB()
  await cleanup()

  // --- PO-MON-TEST: active, future dispatch, mixed task states -> "behind" (one overdue task) ---
  const monExpiry = new Date(sot() + 10 * day)
  const jobA = await mkJob('Sharbati Atta 1kg', 'sharbati', 'in_progress', monExpiry)
  await mkTask(jobA._id, 'miller_mill_setup', 'miller', 'done', 1, -5)
  await mkTask(jobA._id, 'siever_sieve_run', 'siever', 'ready', 2, -1)        // OVERDUE -> behind
  await mkTask(jobA._id, 'packer_fill_pouches', 'packer', 'locked', 3, 1)
  const jobB = await mkJob('Ragi Atta 1kg', 'ragi', 'pending', monExpiry)
  await mkTask(jobB._id, 'miller_mill_setup', 'miller', 'locked', 1, 1)       // not started, near -> at_risk
  await mkTask(jobB._id, 'packer_fill_pouches', 'packer', 'locked', 2, 3)
  await PoDraft.create({
    orgId: ORG, poNumber: MON, clientName: 'Demo Client (monitor)', poExpiryDate: monExpiry,
    status: 'created', createdJobIds: [jobA._id, jobB._id], createdBy: 'seed-lifecycle',
  })

  // --- PO-EXP-TEST: past dispatch + unfinished work + produced flour & packed units ---
  const expExpiry = new Date(sot() - 3 * day)
  const jobC = await mkJob('Sharbati Atta 5kg', 'sharbati', 'in_progress', expExpiry)
  await mkTask(jobC._id, 'qm_grain_inspection', 'quality_manager', 'done', 1, -4)
  await mkTask(jobC._id, 'siever_sieve_run', 'siever', 'in_progress', 2, -2)
  await mkTask(jobC._id, 'packer_fill_pouches', 'packer', 'ready', 3, -1)
  // produced flour -> left-behind producedKg = 6 drums * 70 kg/drum (sharbati) = 420 kg
  await SubLot.create({ orgId: ORG, jobId: jobC._id, index: 1, drumCount: 3, quality: 'normal', createdBy: 'seed-lifecycle' })
  await SubLot.create({ orgId: ORG, jobId: jobC._id, index: 2, drumCount: 3, quality: 'normal', createdBy: 'seed-lifecycle' })
  // stranded packed units
  await PackTally.create({ orgId: ORG, jobId: jobC._id, taskType: 'packer_fill_pouches', count: 40, addedBy: 'seed-lifecycle' })
  await PoDraft.create({
    orgId: ORG, poNumber: EXP, clientName: 'Demo Client (expiry)', poExpiryDate: expExpiry,
    status: 'created', createdJobIds: [jobC._id], createdBy: 'seed-lifecycle',
  })

  // Run the sweep so PO-EXP-TEST is expired + cascaded right now (PO-MON-TEST is future-dated, untouched).
  const { expiredPoIds } = await sweepExpiredPos(ORG)
  const expDraft = await PoDraft.findOne({ orgId: ORG, poNumber: EXP })

  console.log('\n=== PO lifecycle test data seeded ===')
  console.log(`PO-MON-TEST  (created, dispatch ${monExpiry.toISOString().slice(0, 10)}) -> /po/monitor, expect "BEHIND"`)
  console.log(`PO-EXP-TEST  (now ${expDraft?.get('status')}) -> /po/expired, ~420kg produced + 40 packed units, then Reopen`)
  console.log(`sweep expired ${expiredPoIds.length} PO(s) this run`)
  console.log('Cleanup: re-run this script (idempotent) or drop poNumbers PO-MON-TEST / PO-EXP-TEST before prod.\n')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
