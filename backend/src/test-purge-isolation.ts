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
import Vendor from './models/Vendor'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'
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
    MaterialLedger.deleteMany({ orgId: ORG }), Vendor.deleteMany({ orgId: ORG }),
    StockAdjustment.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG }),
    PoDraft.deleteMany({ orgId: ORG }), MaterialPO.deleteMany({ orgId: ORG }),
    StockFlag.deleteMany({ orgId: ORG }), Driver.deleteMany({ orgId: ORG }),
    Truck.deleteMany({ orgId: ORG }),
  ])
}

test('purge isolation: test data swept, real data survives', async () => {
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
  // PoDraft via two paths: one linked to the test job (createdJobIds spine), one orphan tagged isTest.
  await PoDraft.create({ orgId: ORG, poNumber: 'QA-PO-LINKED', createdJobIds: [tjId], createdBy: 'qa' })
  await PoDraft.create({ orgId: ORG, poNumber: 'QA-PO-ORPHAN', createdBy: 'qa', isTest: true })
  await MaterialPO.create({ orgId: ORG, vendorId: new mongoose.Types.ObjectId(), poNumber: 'QA-PM', createdBy: 'qa', isTest: true })
  await StockFlag.create({ orgId: ORG, grainVariety: 'ragi', declaredBy: 'qa', systemOnHandKg: 5, isTest: true })
  await Driver.create({ orgId: ORG, name: 'QA Driver', phone: '0000000000', createdBy: 'qa', isTest: true })
  await Truck.create({ orgId: ORG, plate: 'QA-TRUCK-1', createdBy: 'qa', isTest: true })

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
  // Real draft links the REAL job — the test-job spine must NOT match it. Plus real master data.
  await PoDraft.create({ orgId: ORG, poNumber: 'REAL-PO', createdJobIds: [realJob._id], createdBy: 'qa' })
  await MaterialPO.create({ orgId: ORG, vendorId: new mongoose.Types.ObjectId(), poNumber: 'REAL-PM', createdBy: 'qa' })
  await StockFlag.create({ orgId: ORG, grainVariety: 'wheat', declaredBy: 'qa', systemOnHandKg: 3 })
  await Driver.create({ orgId: ORG, name: 'Real Driver', phone: '1111111111', createdBy: 'qa' })
  await Truck.create({ orgId: ORG, plate: 'REAL-TRUCK-1', createdBy: 'qa' })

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
  assert.equal(stats.poDrafts, 2, 'poDrafts (1 job-linked + 1 tagged orphan)')
  assert.equal(stats.materialPos, 1, 'materialPos')
  assert.equal(stats.stockFlags, 1, 'stockFlags')
  assert.equal(stats.drivers, 1, 'drivers')
  assert.equal(stats.trucks, 1, 'trucks')

  // ---- PURGE ----
  const { counts, taskIds, millRunIds } = await purgeTestData(ORG)
  assert.equal(counts.jobs, 1, 'purged jobs')
  assert.equal(counts.ledgers, 2, 'purged ledgers')
  assert.equal(counts.flags, 1, 'purged flags')
  assert.equal(counts.millRuns, 1, 'purged millRuns')
  assert.equal(counts.poDrafts, 2, 'purged poDrafts')
  assert.equal(counts.materialPos, 1, 'purged materialPos')
  assert.equal(counts.stockFlags, 1, 'purged stockFlags')
  assert.equal(counts.drivers, 1, 'purged drivers')
  assert.equal(counts.trucks, 1, 'purged trucks')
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
  assert.equal(await PoDraft.countDocuments({ orgId: ORG, poNumber: { $in: ['QA-PO-LINKED', 'QA-PO-ORPHAN'] } }), 0, 'test po drafts gone')
  assert.equal(await MaterialPO.countDocuments({ orgId: ORG, poNumber: 'QA-PM' }), 0, 'test material PO gone')
  assert.equal(await StockFlag.countDocuments({ orgId: ORG, grainVariety: 'ragi' }), 0, 'test stock flag gone')
  assert.equal(await Driver.countDocuments({ orgId: ORG, name: 'QA Driver' }), 0, 'test driver gone')
  assert.equal(await Truck.countDocuments({ orgId: ORG, plate: 'QA-TRUCK-1' }), 0, 'test truck gone')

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
  assert.equal(await PoDraft.countDocuments({ orgId: ORG, poNumber: 'REAL-PO' }), 1, 'real po draft survives (links real job, not test)')
  assert.equal(await MaterialPO.countDocuments({ orgId: ORG, poNumber: 'REAL-PM' }), 1, 'real material PO survives')
  assert.equal(await StockFlag.countDocuments({ orgId: ORG, grainVariety: 'wheat' }), 1, 'real stock flag survives')
  assert.equal(await Driver.countDocuments({ orgId: ORG, name: 'Real Driver' }), 1, 'real driver survives')
  assert.equal(await Truck.countDocuments({ orgId: ORG, plate: 'REAL-TRUCK-1' }), 1, 'real truck survives')
})
