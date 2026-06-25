import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import MaterialLedger from '../models/MaterialLedger'
import RawMaterialLedger from '../models/RawMaterialLedger'
import GrainLot from '../models/GrainLot'
import SystemFlag from '../models/SystemFlag'
import Challan from '../models/Challan'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../models/FinishedGoodsLedger'

// Counts of the job + child rows a delete removed. Returned by deleteJobsCascade so the PO-delete
// route can report what it removed.
export type TestDataCounts = {
  jobs: number; tasks: number; subLots: number; packTallies: number; millRuns: number
  ledgers: number; rawLedgers: number; rawLots: number; flags: number; challans: number
  fgLots: number; fgLedgers: number
}

// Lot ids of the per-job flow-through receipt lots a test repack/outsourced job auto-created at
// receipt (ProductionJob.receivedLotId). These GrainLots + their receipt ledger rows are test data
// (the receipt row carries no jobId, so it can't be swept by jobId). Standing grain lots an in_house
// test job merely *consumed* from are never here — those are shared inventory, not per-job test data.
async function testReceivedLotIds(orgId: string, jobIds: mongoose.Types.ObjectId[]): Promise<string[]> {
  const jobs = await ProductionJob.find({ orgId, _id: { $in: jobIds }, receivedLotId: { $exists: true, $ne: null } })
    .select('receivedLotId').lean()
  return jobs.map(j => String((j as { receivedLotId?: unknown }).receivedLotId)).filter(Boolean)
}

// Hard-delete a specific set of jobs and everything hanging off them, scoped to one org. Used by
// the PO delete (#11b): it removes exactly the jobs a PO created (caller decides whether deletion is
// allowed), cascading through every operational child so no orphans are left behind. Returns child
// ids for the route's RTDB timer cleanup.
export async function deleteJobsCascade(
  orgId: string, jobIds: mongoose.Types.ObjectId[],
): Promise<{ counts: TestDataCounts; taskIds: string[]; millRunIds: string[] }> {
  if (!jobIds.length) {
    return { counts: { jobs: 0, tasks: 0, subLots: 0, packTallies: 0, millRuns: 0, ledgers: 0, rawLedgers: 0, rawLots: 0, flags: 0, challans: 0, fgLots: 0, fgLedgers: 0 }, taskIds: [], millRunIds: [] }
  }
  const jobIdStrings = jobIds.map(String)
  const lotIds = await testReceivedLotIds(orgId, jobIds)
  const [tasks, millRuns] = await Promise.all([
    Task.find({ orgId, jobId: { $in: jobIds } }).select('_id'),
    MillRun.find({ orgId, jobId: { $in: jobIds } }).select('_id'),
  ])
  const taskIds = tasks.map(t => String(t._id))
  const millRunIds = millRuns.map(m => String(m._id))

  const [jobR, taskR, subLotR, tallyR, millRunR, ledgerR, rawLedgerR, rawLotR, flagR, challanR, fgLotR, fgLedgerR] = await Promise.all([
    ProductionJob.deleteMany({ orgId, _id: { $in: jobIds } }),
    Task.deleteMany({ orgId, jobId: { $in: jobIds } }),
    SubLot.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackTally.deleteMany({ orgId, jobId: { $in: jobIds } }),
    MillRun.deleteMany({ orgId, jobId: { $in: jobIds } }),
    MaterialLedger.deleteMany({ orgId, jobId: { $in: jobIds } }),
    RawMaterialLedger.deleteMany({ orgId, $or: [{ jobId: { $in: jobIds } }, { lotId: { $in: lotIds } }] }),
    GrainLot.deleteMany({ orgId, lotId: { $in: lotIds } }),
    SystemFlag.deleteMany({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
    Challan.deleteMany({ orgId, 'lines.jobId': { $in: jobIds } }),
    FinishedGoodsLot.deleteMany({ orgId, jobId: { $in: jobIds } }),
    FinishedGoodsLedger.deleteMany({ orgId, jobId: { $in: jobIds } }),
  ])

  const counts: TestDataCounts = {
    jobs: jobR.deletedCount ?? 0, tasks: taskR.deletedCount ?? 0,
    subLots: subLotR.deletedCount ?? 0, packTallies: tallyR.deletedCount ?? 0,
    millRuns: millRunR.deletedCount ?? 0,
    ledgers: ledgerR.deletedCount ?? 0, rawLedgers: rawLedgerR.deletedCount ?? 0,
    rawLots: rawLotR.deletedCount ?? 0,
    flags: flagR.deletedCount ?? 0, challans: challanR.deletedCount ?? 0,
    fgLots: fgLotR.deletedCount ?? 0, fgLedgers: fgLedgerR.deletedCount ?? 0,
  }
  return { counts, taskIds, millRunIds }
}
