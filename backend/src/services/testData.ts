import mongoose from 'mongoose'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import PackingMaterial from '../models/PackingMaterial'
import MaterialBom from '../models/MaterialBom'
import MaterialLedger from '../models/MaterialLedger'
import Vendor from '../models/Vendor'
import StockAdjustment from '../models/StockAdjustment'
import SystemFlag from '../models/SystemFlag'
import Challan from '../models/Challan'
import PoDraft from '../models/PoDraft'
import MaterialPO from '../models/MaterialPO'
import StockFlag from '../models/StockFlag'
import Driver from '../models/Driver'
import Truck from '../models/Truck'

export type TestDataCounts = {
  jobs: number; tasks: number; subLots: number; packTallies: number; millRuns: number
  materials: number; boms: number; ledgers: number; vendors: number
  stockAdjustments: number; flags: number; challans: number
  poDrafts: number; materialPos: number; stockFlags: number; drivers: number; trucks: number
}

// Ids of this org's test jobs — the spine the whole purge hangs off.
async function testJobIds(orgId: string): Promise<mongoose.Types.ObjectId[]> {
  return ProductionJob.find({ orgId, isTest: true }).distinct('_id') as Promise<mongoose.Types.ObjectId[]>
}

export async function getTestDataStats(orgId: string): Promise<TestDataCounts> {
  const jobIds = await testJobIds(orgId)
  const jobIdStrings = jobIds.map(String)
  const ledgerFilter = { orgId, $or: [{ isTest: true }, { jobId: { $in: jobIds } }] }
  const challanFilter = { orgId, $or: [{ isTest: true }, { 'lines.jobId': { $in: jobIds } }] }
  // A draft is test data if tagged (pilot ingestion / orphaned) OR it spawned test jobs.
  const poDraftFilter = { orgId, $or: [{ isTest: true }, { createdJobIds: { $in: jobIds } }, { 'lines.jobId': { $in: jobIds } }] }
  const [jobs, tasks, subLots, packTallies, millRuns, materials, boms, ledgers, vendors, stockAdjustments, flags, challans,
    poDrafts, materialPos, stockFlags, drivers, trucks] =
    await Promise.all([
      ProductionJob.countDocuments({ orgId, isTest: true }),
      Task.countDocuments({ orgId, jobId: { $in: jobIds } }),
      SubLot.countDocuments({ orgId, jobId: { $in: jobIds } }),
      PackTally.countDocuments({ orgId, jobId: { $in: jobIds } }),
      MillRun.countDocuments({ orgId, jobId: { $in: jobIds } }),
      PackingMaterial.countDocuments({ orgId, isTest: true }),
      MaterialBom.countDocuments({ orgId, isTest: true }),
      MaterialLedger.countDocuments(ledgerFilter),
      Vendor.countDocuments({ orgId, isTest: true }),
      StockAdjustment.countDocuments({ orgId, isTest: true }),
      SystemFlag.countDocuments({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
      Challan.countDocuments(challanFilter),
      PoDraft.countDocuments(poDraftFilter),
      MaterialPO.countDocuments({ orgId, isTest: true }),
      StockFlag.countDocuments({ orgId, isTest: true }),
      Driver.countDocuments({ orgId, isTest: true }),
      Truck.countDocuments({ orgId, isTest: true }),
    ])
  return { jobs, tasks, subLots, packTallies, millRuns, materials, boms, ledgers, vendors, stockAdjustments, flags, challans,
    poDrafts, materialPos, stockFlags, drivers, trucks }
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

  const poDraftFilter = { orgId, $or: [{ isTest: true }, { createdJobIds: { $in: jobIds } }, { 'lines.jobId': { $in: jobIds } }] }

  // jobIds are already captured, so deletion order does not affect correctness.
  const [jobR, taskR, subLotR, tallyR, millRunR, matR, bomR, ledgerR, vendorR, stockR, flagR, challanR,
    poDraftR, materialPoR, stockFlagR, driverR, truckR] = await Promise.all([
    ProductionJob.deleteMany({ orgId, _id: { $in: jobIds }, isTest: true }),
    Task.deleteMany({ orgId, jobId: { $in: jobIds } }),
    SubLot.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackTally.deleteMany({ orgId, jobId: { $in: jobIds } }),
    MillRun.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackingMaterial.deleteMany({ orgId, isTest: true }),
    MaterialBom.deleteMany({ orgId, isTest: true }),
    MaterialLedger.deleteMany({ orgId, $or: [{ isTest: true }, { jobId: { $in: jobIds } }] }),
    Vendor.deleteMany({ orgId, isTest: true }),
    StockAdjustment.deleteMany({ orgId, isTest: true }),
    SystemFlag.deleteMany({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
    Challan.deleteMany({ orgId, $or: [{ isTest: true }, { 'lines.jobId': { $in: jobIds } }] }),
    PoDraft.deleteMany(poDraftFilter),
    MaterialPO.deleteMany({ orgId, isTest: true }),
    StockFlag.deleteMany({ orgId, isTest: true }),
    Driver.deleteMany({ orgId, isTest: true }),
    Truck.deleteMany({ orgId, isTest: true }),
  ])

  const counts: TestDataCounts = {
    jobs: jobR.deletedCount ?? 0, tasks: taskR.deletedCount ?? 0,
    subLots: subLotR.deletedCount ?? 0, packTallies: tallyR.deletedCount ?? 0,
    millRuns: millRunR.deletedCount ?? 0,
    materials: matR.deletedCount ?? 0, boms: bomR.deletedCount ?? 0,
    ledgers: ledgerR.deletedCount ?? 0, vendors: vendorR.deletedCount ?? 0,
    stockAdjustments: stockR.deletedCount ?? 0, flags: flagR.deletedCount ?? 0,
    challans: challanR.deletedCount ?? 0,
    poDrafts: poDraftR.deletedCount ?? 0, materialPos: materialPoR.deletedCount ?? 0,
    stockFlags: stockFlagR.deletedCount ?? 0, drivers: driverR.deletedCount ?? 0,
    trucks: truckR.deletedCount ?? 0,
  }
  return { counts, taskIds, millRunIds }
}
