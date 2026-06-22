import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import MaterialLedger from '../models/MaterialLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import SystemFlag from '../models/SystemFlag'
import Challan from '../models/Challan'

// "Test data" = a pilot/test PRODUCTION RUN and the operational rows hanging off it. Purge sweeps
// the test jobs plus their tasks, sub-lots, tallies, mill runs, the ledger consumption + flags they
// generated, and the challans dispatched for them. It deliberately NEVER touches master/config data
// (vendors, packing materials, BOMs, material POs, ingested PO drafts, stock adjustments, stock
// flags, drivers, trucks) — that's reference data you build once and carry across pilot → go-live.
export type TestDataCounts = {
  jobs: number; tasks: number; subLots: number; packTallies: number; millRuns: number
  ledgers: number; rawLedgers: number; flags: number; challans: number
}

// Ids of this org's test jobs — the spine the whole purge hangs off.
async function testJobIds(orgId: string): Promise<mongoose.Types.ObjectId[]> {
  return ProductionJob.find({ orgId, isTest: true }).distinct('_id') as Promise<mongoose.Types.ObjectId[]>
}

export async function getTestDataStats(orgId: string): Promise<TestDataCounts> {
  const jobIds = await testJobIds(orgId)
  const jobIdStrings = jobIds.map(String)
  const [jobs, tasks, subLots, packTallies, millRuns, ledgers, rawLedgers, flags, challans] =
    await Promise.all([
      ProductionJob.countDocuments({ orgId, isTest: true }),
      Task.countDocuments({ orgId, jobId: { $in: jobIds } }),
      SubLot.countDocuments({ orgId, jobId: { $in: jobIds } }),
      PackTally.countDocuments({ orgId, jobId: { $in: jobIds } }),
      MillRun.countDocuments({ orgId, jobId: { $in: jobIds } }),
      MaterialLedger.countDocuments({ orgId, jobId: { $in: jobIds } }),
      RawMaterialLedger.countDocuments({ orgId, jobId: { $in: jobIds } }),
      SystemFlag.countDocuments({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
      Challan.countDocuments({ orgId, 'lines.jobId': { $in: jobIds } }),
    ])
  return { jobs, tasks, subLots, packTallies, millRuns, ledgers, rawLedgers, flags, challans }
}

export async function purgeTestData(
  orgId: string,
): Promise<{ counts: TestDataCounts; taskIds: string[]; millRunIds: string[] }> {
  const jobIds = await testJobIds(orgId)
  const jobIdStrings = jobIds.map(String)

  // Capture child ids up front for the route's best-effort RTDB node cleanup:
  // task timers live at timers/{orgId}/{taskId}; per-mill nodes at timers/{orgId}/{millRunId}.
  const [tasks, millRuns] = await Promise.all([
    Task.find({ orgId, jobId: { $in: jobIds } }).select('_id'),
    MillRun.find({ orgId, jobId: { $in: jobIds } }).select('_id'),
  ])
  const taskIds = tasks.map(t => String(t._id))
  const millRunIds = millRuns.map(m => String(m._id))

  // jobIds are already captured, so deletion order does not affect correctness. Everything below is
  // hard-scoped to test jobs (by _id/jobId/payload.jobId/lines.jobId) — master/config data is never
  // in scope. A ledger/flag/challan only goes if it belongs to a test job.
  const [jobR, taskR, subLotR, tallyR, millRunR, ledgerR, rawLedgerR, flagR, challanR] = await Promise.all([
    ProductionJob.deleteMany({ orgId, _id: { $in: jobIds }, isTest: true }),
    Task.deleteMany({ orgId, jobId: { $in: jobIds } }),
    SubLot.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackTally.deleteMany({ orgId, jobId: { $in: jobIds } }),
    MillRun.deleteMany({ orgId, jobId: { $in: jobIds } }),
    MaterialLedger.deleteMany({ orgId, jobId: { $in: jobIds } }),
    RawMaterialLedger.deleteMany({ orgId, jobId: { $in: jobIds } }),
    SystemFlag.deleteMany({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
    Challan.deleteMany({ orgId, 'lines.jobId': { $in: jobIds } }),
  ])

  const counts: TestDataCounts = {
    jobs: jobR.deletedCount ?? 0, tasks: taskR.deletedCount ?? 0,
    subLots: subLotR.deletedCount ?? 0, packTallies: tallyR.deletedCount ?? 0,
    millRuns: millRunR.deletedCount ?? 0,
    ledgers: ledgerR.deletedCount ?? 0, rawLedgers: rawLedgerR.deletedCount ?? 0,
    flags: flagR.deletedCount ?? 0, challans: challanR.deletedCount ?? 0,
  }
  return { counts, taskIds, millRunIds }
}
