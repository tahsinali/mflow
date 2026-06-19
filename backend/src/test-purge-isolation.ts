import 'dotenv/config'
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
import Vendor from './models/Vendor'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'
import { getTestDataStats, purgeTestData } from './services/testData'

const ORG = 'qa-purge'

async function wipe() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG }),
    SubLot.deleteMany({ orgId: ORG }), PackTally.deleteMany({ orgId: ORG }),
    MillRun.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }), MaterialBom.deleteMany({ orgId: ORG }),
    MaterialLedger.deleteMany({ orgId: ORG }), Vendor.deleteMany({ orgId: ORG }),
    StockAdjustment.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG }),
  ])
}

async function main() {
  await connectDB()
  await wipe()

  // ---- TEST DATA: a test job + its subtree + standalone tagged rows ----
  const tj = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa', isTest: true })
  const tjId = tj._id
  const tMat = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: 'QA pouch',
    tracking: 'derived', createdBy: 'qa', isTest: true })
  await Task.create({ orgId: ORG, jobId: tjId, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  await SubLot.create({ orgId: ORG, jobId: tjId, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' })
  await PackTally.create({ orgId: ORG, jobId: tjId, taskType: 'packer_fill_pouches', count: 10, addedBy: 'qa' })
  const tMillRun = await MillRun.create({ orgId: ORG, jobId: tjId, equipmentId: new mongoose.Types.ObjectId(), millNumber: 1, status: 'running', createdBy: 'qa' })
  await MaterialBom.create({ orgId: ORG, productSku: 'QA-SKU', lines: [{ materialId: tMat._id, qty: 1 }], updatedBy: 'qa', isTest: true })
  const tLedger = await MaterialLedger.create({ orgId: ORG, materialId: tMat._id, delta: 100, reason: 'stock_in', createdBy: 'qa', isTest: true })       // seeded opening stock → tag path
  await MaterialLedger.create({ orgId: ORG, materialId: tMat._id, delta: -10, reason: 'consumption', jobId: tjId, createdBy: 'qa' })     // runtime consumption → job-link path
  await Vendor.create({ orgId: ORG, name: 'QA Vendor', createdBy: 'qa', isTest: true })
  await StockAdjustment.create({ orgId: ORG, grainVariety: 'ragi', deltaKg: 5, reason: 'found_stock', createdBy: 'qa', isTest: true })
  await SystemFlag.create({ orgId: ORG, type: 'packing_leftover', message: 'leftover', source: 'packing', payload: { jobId: String(tjId) } })

  // ---- REAL DATA (must survive): same org, isTest:false, no test-job link ----
  // isTest defaults to TRUE on ProductionJob (pilot mode marks every new job as test data
  // until go-live), so a post-go-live "real" job must opt out explicitly.
  const realJob = await ProductionJob.create({ orgId: ORG, product: 'Real', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa', isTest: false })
  await Task.create({ orgId: ORG, jobId: realJob._id, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  await MillRun.create({ orgId: ORG, jobId: realJob._id, equipmentId: new mongoose.Types.ObjectId(), millNumber: 2, status: 'running', createdBy: 'qa' })
  const realMat = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: 'Real pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId: ORG, productSku: 'REAL-SKU', lines: [{ materialId: realMat._id, qty: 1 }], updatedBy: 'qa' })
  await MaterialLedger.create({ orgId: ORG, materialId: realMat._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  await Vendor.create({ orgId: ORG, name: 'Real Vendor', createdBy: 'qa' })
  await StockAdjustment.create({ orgId: ORG, grainVariety: 'wheat', deltaKg: 5, reason: 'found_stock', createdBy: 'qa' })
  await SystemFlag.create({ orgId: ORG, type: 'rush_po', message: 'real', source: 'po_ingestion', payload: { poId: 'X' } })

  // ---- STATS reflect the test footprint ----
  const stats = await getTestDataStats(ORG)
  assert.equal(stats.jobs, 1, 'jobs')
  assert.equal(stats.tasks, 1, 'tasks')
  assert.equal(stats.subLots, 1, 'subLots')
  assert.equal(stats.packTallies, 1, 'packTallies')
  assert.equal(stats.millRuns, 1, 'millRuns')
  assert.equal(stats.materials, 1, 'materials')
  assert.equal(stats.boms, 1, 'boms')
  assert.equal(stats.ledgers, 2, 'ledgers (1 tagged + 1 job-linked)')
  assert.equal(stats.vendors, 1, 'vendors')
  assert.equal(stats.stockAdjustments, 1, 'stockAdjustments')
  assert.equal(stats.flags, 1, 'flags')

  // ---- PURGE ----
  const { counts, taskIds, millRunIds } = await purgeTestData(ORG)
  assert.equal(counts.jobs, 1, 'purged jobs')
  assert.equal(counts.ledgers, 2, 'purged ledgers')
  assert.equal(counts.flags, 1, 'purged flags')
  assert.equal(counts.millRuns, 1, 'purged millRuns')
  assert.equal(taskIds.length, 1, 'taskIds returned for timer cleanup')
  assert.deepEqual(millRunIds, [String(tMillRun._id)], 'millRunIds returned for RTDB node cleanup')

  // ---- TEST DATA gone ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, isTest: true }), 0, 'test jobs gone')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'test tasks gone')
  assert.equal(await SubLot.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'sublots gone')
  assert.equal(await PackTally.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'tallies gone')
  assert.equal(await MillRun.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'mill runs gone')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'runtime ledger gone')
  assert.equal(await SystemFlag.countDocuments({ orgId: ORG, 'payload.jobId': String(tjId) }), 0, 'flags gone')
  // Standalone tagged rows gone (the isTest path, not just the job-link path).
  assert.equal(await PackingMaterial.countDocuments({ orgId: ORG, _id: tMat._id }), 0, 'test material gone')
  assert.equal(await MaterialBom.countDocuments({ orgId: ORG, productSku: 'QA-SKU' }), 0, 'test bom gone')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, _id: tLedger._id }), 0, 'tagged opening-stock ledger gone')
  assert.equal(await Vendor.countDocuments({ orgId: ORG, name: 'QA Vendor' }), 0, 'test vendor gone')
  assert.equal(await StockAdjustment.countDocuments({ orgId: ORG, grainVariety: 'ragi', isTest: true }), 0, 'test adjustment gone')

  // ---- REAL DATA survives ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, _id: realJob._id }), 1, 'real job survives')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: realJob._id }), 1, 'real task survives')
  assert.equal(await MillRun.countDocuments({ orgId: ORG, jobId: realJob._id }), 1, 'real mill run survives')
  assert.equal(await PackingMaterial.countDocuments({ orgId: ORG, _id: realMat._id }), 1, 'real material survives')
  assert.equal(await MaterialBom.countDocuments({ orgId: ORG, productSku: 'REAL-SKU' }), 1, 'real bom survives')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, materialId: realMat._id }), 1, 'real ledger survives')
  assert.equal(await Vendor.countDocuments({ orgId: ORG, name: 'Real Vendor' }), 1, 'real vendor survives')
  assert.equal(await StockAdjustment.countDocuments({ orgId: ORG, grainVariety: 'wheat' }), 1, 'real adjustment survives')
  assert.equal(await SystemFlag.countDocuments({ orgId: ORG, type: 'rush_po' }), 1, 'real flag survives')

  await wipe()
  console.log('test-purge-isolation: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
