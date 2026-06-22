import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import PackTally from './models/PackTally'
import MillRun from './models/MillRun'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import RawMaterialLedger from './models/RawMaterialLedger'
import GrainLot from './models/GrainLot'
import Vendor from './models/Vendor'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'
import Challan from './models/Challan'
import PoDraft from './models/PoDraft'
import MaterialPO from './models/MaterialPO'
import StockFlag from './models/StockFlag'
import Driver from './models/Driver'
import Truck from './models/Truck'
import { getTestDataStats, purgeTestData } from './services/testData'

const ORG = 'qa-purge'

async function wipe() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG }),
    SubLot.deleteMany({ orgId: ORG }), PackTally.deleteMany({ orgId: ORG }),
    MillRun.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }), MaterialBom.deleteMany({ orgId: ORG }),
    MaterialLedger.deleteMany({ orgId: ORG }), RawMaterialLedger.deleteMany({ orgId: ORG }),
    Vendor.deleteMany({ orgId: ORG }),
    StockAdjustment.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }),
    PoDraft.deleteMany({ orgId: ORG }), MaterialPO.deleteMany({ orgId: ORG }),
    StockFlag.deleteMany({ orgId: ORG }), Driver.deleteMany({ orgId: ORG }),
    Truck.deleteMany({ orgId: ORG }),
  ])
}

test('purge isolation: test production run swept, master/config + real data survive', async () => {
  await connectDB()
  await wipe()

  // ---- TEST PRODUCTION RUN: a test job + its operational subtree. This is all purge removes. ----
  const tj = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa', isTest: true })
  const tjId = tj._id
  await Task.create({ orgId: ORG, jobId: tjId, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  await SubLot.create({ orgId: ORG, jobId: tjId, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' })
  await PackTally.create({ orgId: ORG, jobId: tjId, taskType: 'packer_fill_pouches', count: 10, addedBy: 'qa' })
  const tMillRun = await MillRun.create({ orgId: ORG, jobId: tjId, equipmentId: new mongoose.Types.ObjectId(), millNumber: 1, status: 'running', createdBy: 'qa' })
  await MaterialLedger.create({ orgId: ORG, materialId: new mongoose.Types.ObjectId(), delta: -10, reason: 'consumption', jobId: tjId, createdBy: 'qa' })  // runtime consumption → job-linked, purged
  const rawMatId = new mongoose.Types.ObjectId()
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rawMatId, lotId: 'LOT-TEST-1', delta: -5, reason: 'consumption', jobId: tjId, createdBy: 'qa' })  // milling consumption → job-linked, purged
  await SystemFlag.create({ orgId: ORG, type: 'packing_leftover', message: 'leftover', source: 'packing', payload: { jobId: String(tjId) } })
  await Challan.create({ orgId: ORG, clientGstin: 'GST-TEST', createdBy: 'qa', lines: [{ jobId: tjId, dispatchedUnits: 5 }] })  // dispatch for the test job → purged

  // ---- MASTER / CONFIG: tagged isTest (pilot-created) but MUST SURVIVE the purge. ----
  // This is the regression guard: reference data you build once and carry across go-live is never
  // swept, even though pilot-era rows may carry isTest:true.
  const mMat = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: 'Pilot pouch', tracking: 'derived', createdBy: 'qa', isTest: true })
  const mBom = await MaterialBom.create({ orgId: ORG, productSku: 'CFG-SKU', lines: [{ materialId: mMat._id, qty: 1 }], updatedBy: 'qa', isTest: true })
  const mLedger = await MaterialLedger.create({ orgId: ORG, materialId: mMat._id, delta: 100, reason: 'stock_in', createdBy: 'qa', isTest: true })  // opening stock, NO jobId → survives
  const mVendor = await Vendor.create({ orgId: ORG, name: 'Pilot Vendor', createdBy: 'qa', isTest: true })
  const mAdj = await StockAdjustment.create({ orgId: ORG, grainVariety: 'ragi', deltaKg: 5, reason: 'found_stock', createdBy: 'qa', isTest: true })
  const mPoLinked = await PoDraft.create({ orgId: ORG, poNumber: 'CFG-PO-LINKED', createdJobIds: [tjId], createdBy: 'qa', isTest: true })  // even job-linked drafts survive now
  const mPoOrphan = await PoDraft.create({ orgId: ORG, poNumber: 'CFG-PO-ORPHAN', createdBy: 'qa', isTest: true })
  const mMatPo = await MaterialPO.create({ orgId: ORG, vendorId: new mongoose.Types.ObjectId(), poNumber: 'CFG-PM', createdBy: 'qa', isTest: true })
  const mStockFlag = await StockFlag.create({ orgId: ORG, grainVariety: 'ragi', declaredBy: 'qa', systemOnHandKg: 5, isTest: true })
  const mDriver = await Driver.create({ orgId: ORG, name: 'Pilot Driver', phone: '0000000000', createdBy: 'qa', isTest: true })
  const mTruck = await Truck.create({ orgId: ORG, plate: 'CFG-TRUCK-1', createdBy: 'qa', isTest: true })

  // ---- REAL DATA (must survive): a separate live job + master ----
  const realJob = await ProductionJob.create({ orgId: ORG, product: 'Real', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa', isTest: false })
  await Task.create({ orgId: ORG, jobId: realJob._id, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  const survRawLedger = await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rawMatId, lotId: 'LOT-REAL-1', delta: -3, reason: 'consumption', jobId: realJob._id, createdBy: 'qa' })  // real job → must survive

  // ---- STATS reflect ONLY the test production run ----
  const stats = await getTestDataStats(ORG)
  assert.equal(stats.jobs, 1, 'jobs')
  assert.equal(stats.tasks, 1, 'tasks')
  assert.equal(stats.subLots, 1, 'subLots')
  assert.equal(stats.packTallies, 1, 'packTallies')
  assert.equal(stats.millRuns, 1, 'millRuns')
  assert.equal(stats.ledgers, 1, 'ledgers (job-linked consumption only; opening-stock ledger excluded)')
  assert.equal(stats.rawLedgers, 1, 'rawLedgers (milling consumption row for test job only)')
  assert.equal(stats.flags, 1, 'flags')
  assert.equal(stats.challans, 1, 'challans')

  // ---- PURGE ----
  const { counts, taskIds, millRunIds } = await purgeTestData(ORG)
  assert.equal(counts.jobs, 1, 'purged jobs')
  assert.equal(counts.tasks, 1, 'purged tasks')
  assert.equal(counts.subLots, 1, 'purged subLots')
  assert.equal(counts.packTallies, 1, 'purged packTallies')
  assert.equal(counts.millRuns, 1, 'purged millRuns')
  assert.equal(counts.ledgers, 1, 'purged ledgers')
  assert.equal(counts.rawLedgers, 1, 'purged rawLedgers')
  assert.equal(counts.flags, 1, 'purged flags')
  assert.equal(counts.challans, 1, 'purged challans')
  assert.equal(taskIds.length, 1, 'taskIds returned for timer cleanup')
  assert.deepEqual(millRunIds, [String(tMillRun._id)], 'millRunIds returned for RTDB node cleanup')

  // ---- TEST PRODUCTION RUN gone ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, isTest: true }), 0, 'test jobs gone')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'test tasks gone')
  assert.equal(await SubLot.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'sublots gone')
  assert.equal(await PackTally.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'tallies gone')
  assert.equal(await MillRun.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'mill runs gone')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'job-linked ledger gone')
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'job-linked rawLedger gone')
  assert.equal(await SystemFlag.countDocuments({ orgId: ORG, 'payload.jobId': String(tjId) }), 0, 'flags gone')
  assert.equal(await Challan.countDocuments({ orgId: ORG, 'lines.jobId': tjId }), 0, 'test-job challan gone')

  // ---- MASTER / CONFIG survives (the fix: pilot isTest tag does NOT make it purgeable) ----
  assert.equal(await PackingMaterial.countDocuments({ orgId: ORG, _id: mMat._id }), 1, 'packing material survives')
  assert.equal(await MaterialBom.countDocuments({ orgId: ORG, _id: mBom._id }), 1, 'bom survives')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, _id: mLedger._id }), 1, 'opening-stock ledger survives')
  assert.equal(await Vendor.countDocuments({ orgId: ORG, _id: mVendor._id }), 1, 'vendor survives')
  assert.equal(await StockAdjustment.countDocuments({ orgId: ORG, _id: mAdj._id }), 1, 'stock adjustment survives')
  assert.equal(await PoDraft.countDocuments({ orgId: ORG, _id: { $in: [mPoLinked._id, mPoOrphan._id] } }), 2, 'ingested PO drafts survive')
  assert.equal(await MaterialPO.countDocuments({ orgId: ORG, _id: mMatPo._id }), 1, 'material PO survives')
  assert.equal(await StockFlag.countDocuments({ orgId: ORG, _id: mStockFlag._id }), 1, 'stock flag survives')
  assert.equal(await Driver.countDocuments({ orgId: ORG, _id: mDriver._id }), 1, 'driver survives')
  assert.equal(await Truck.countDocuments({ orgId: ORG, _id: mTruck._id }), 1, 'truck survives')

  // ---- REAL DATA survives ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, _id: realJob._id }), 1, 'real job survives')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: realJob._id }), 1, 'real task survives')
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: ORG, _id: survRawLedger._id }), 1, 'real-job rawLedger survives')
})

test('purge sweeps a test job\'s flow-through receipt lot; a standing lot it consumed survives', async () => {
  await connectDB()
  const ORG2 = 'qa-purge-flow'
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG2 }), GrainLot.deleteMany({ orgId: ORG2 }),
    RawMaterialLedger.deleteMany({ orgId: ORG2 }),
  ])
  const rmId = new mongoose.Types.ObjectId()

  // TEST repack job: the receipt auto-created a per-job flow-through lot (receivedLotId). Its receipt
  // ledger row carries NO jobId — the gap this fix closes — while the consumption row carries jobId.
  const tj = await ProductionJob.create({ orgId: ORG2, product: 'Masala', productCategory: 'spice',
    qty: 50, deliveryDeadline: new Date(), productionMode: 'repack', grainVariety: 'masala',
    receivedLotId: 'GRN-FLOW-1', createdBy: 'qa', isTest: true })
  await GrainLot.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-FLOW-1', qtyReceived: 50, status: 'exhausted', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-FLOW-1', delta: 50, reason: 'receipt', createdBy: 'qa' })
  await RawMaterialLedger.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-FLOW-1', delta: -50, reason: 'consumption', jobId: tj._id, createdBy: 'qa' })

  // A STANDING grain lot an in_house TEST job merely CONSUMED from — shared inventory, MUST survive.
  const inhouse = await ProductionJob.create({ orgId: ORG2, product: 'Ragi', productCategory: 'flour',
    qty: 100, deliveryDeadline: new Date(), productionMode: 'in_house', grainVariety: 'ragi', createdBy: 'qa', isTest: true })
  await GrainLot.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-STANDING', qtyReceived: 200, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-STANDING', delta: 200, reason: 'receipt', createdBy: 'qa' })
  await RawMaterialLedger.create({ orgId: ORG2, rawMaterialId: rmId, lotId: 'GRN-STANDING', delta: -30, reason: 'consumption', jobId: inhouse._id, createdBy: 'qa' })

  const stats = await getTestDataStats(ORG2)
  assert.equal(stats.rawLots, 1, 'only the flow-through lot is counted (not the standing lot)')

  const { counts } = await purgeTestData(ORG2)
  assert.equal(counts.rawLots, 1, 'flow-through lot purged')

  // Flow-through lot + ALL its ledger rows (receipt by lotId, consumption by jobId) gone.
  assert.equal(await GrainLot.countDocuments({ orgId: ORG2, lotId: 'GRN-FLOW-1' }), 0, 'flow-through lot gone')
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: ORG2, lotId: 'GRN-FLOW-1' }), 0, 'flow-through ledger rows gone')

  // Standing lot survives; only its test-job consumption row is removed (restoring true on-hand).
  assert.equal(await GrainLot.countDocuments({ orgId: ORG2, lotId: 'GRN-STANDING' }), 1, 'standing lot survives')
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: ORG2, lotId: 'GRN-STANDING', reason: 'receipt' }), 1, 'standing receipt survives')
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: ORG2, lotId: 'GRN-STANDING', reason: 'consumption' }), 0, 'test-job consumption against standing lot removed')
})
