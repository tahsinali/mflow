/**
 * Seed clean dispatch test fixtures into the CURRENT database (mflow_dev via backend/.env
 * MONGODB_DB) for org millstory-bangalore. Idempotent: wipes prior ZTEST-* fixtures first.
 *
 * Run:  cd backend && npx tsx src/seed-dispatch-test.ts
 *
 * Creates three completed, dispatch-eligible fixtures in a distinct `ZTEST-*` namespace:
 *   1. Simple single-PO job (100u)                          — basic dispatch + close
 *   2. Consolidated 2-PO job (150u split 100/50)            — per-PO Review + per-PO close
 *   3. Partial-pack 2-PO job (packed 60, ordered 50+50)     — packed-share apportionment
 *
 * All share one client GSTIN (mirrors real consolidations, which are same-client/multi-PO).
 */
import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'

const ORG = 'millstory-bangalore'
const GSTIN = '29ZZTEST0000A1Z5'
const CLIENT = 'ZTEST Traders Pvt Ltd'
const NS = /^ZTEST-/   // namespace marker for cleanup

const deadline = new Date('2026-08-15')
const expiry = new Date('2026-09-30')

const jobBase = {
  orgId: ORG, productCategory: 'flour' as const, unit: 'kg', deliveryDeadline: deadline,
  createdBy: 'seed-dispatch-test', clientName: CLIENT, clientGstin: GSTIN,
  status: 'completed' as const, dispatchState: 'not_dispatched' as const,
  hsn: '11010000', gstRate: 5, coo: 'India', isTest: true,
}

async function main() {
  await connectDB()
  const db = mongoose.connection.db!
  console.log('Connected to DB:', db.databaseName)
  if (db.databaseName !== 'mflow_dev') {
    throw new Error(`Refusing to seed: expected mflow_dev but connected to "${db.databaseName}". Check backend/.env MONGODB_DB.`)
  }

  // --- Idempotent cleanup of any prior ZTEST-* fixtures (jobs, drafts, challans, closeouts) ---
  const priorJobs = await ProductionJob.find({ orgId: ORG, clientGstin: GSTIN }).select('_id').lean()
  const priorJobIds = priorJobs.map(j => j._id)
  const del = await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
    PoDraft.deleteMany({ orgId: ORG, $or: [{ poNumber: NS }, { clientGstin: GSTIN }] }),
    Challan.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
    Challan.deleteMany({ orgId: ORG, 'lines.jobId': { $in: priorJobIds } }),
    PoCloseout.deleteMany({ orgId: ORG, clientGstin: GSTIN }),
  ])
  console.log('Cleaned prior ZTEST fixtures:', del.map(d => d.deletedCount))

  // ---------- Fixture 1: simple single-PO ----------
  {
    const job = await ProductionJob.create({
      ...jobBase, product: 'ZTEST Ragi Flour', shortId: 'ZT-1', clientSku: 'ZT-500', poNumber: 'ZTEST-SINGLE',
      qty: 100, packedUnits: 100, targetUnits: 100, packSizeGrams: 500, unitSellPrice: 45,
      sourceAllocations: [{ poNumber: 'ZTEST-SINGLE', clientGstin: GSTIN, units: 100 }],
    })
    await PoDraft.create({
      orgId: ORG, poNumber: 'ZTEST-SINGLE', clientName: CLIENT, clientGstin: GSTIN, createdBy: 'seed-dispatch-test',
      status: 'created', createdJobIds: [job._id], dispatchTargetDate: deadline, poExpiryDate: expiry,
      sourcePos: [{ poNumber: 'ZTEST-SINGLE', clientGstin: GSTIN, lines: [{ clientSku: 'ZT-500', qty: 100, unitPrice: 45, gstRate: 5 }] }],
      lines: [{ clientSku: 'ZT-500', qty: 100, unitPrice: 45, gstRate: 5 }],
    })
    console.log('F1 single-PO:', job.get('shortId'), 'PO ZTEST-SINGLE, 100u')
  }

  // ---------- Fixture 2: consolidated 2-PO (fully packed) ----------
  {
    const job = await ProductionJob.create({
      ...jobBase, product: 'ZTEST Wheat Flour', shortId: 'ZT-2', clientSku: 'ZT-1000', poNumber: 'ZTEST-CONS-A + ZTEST-CONS-B',
      qty: 150, packedUnits: 150, targetUnits: 150, packSizeGrams: 1000, unitSellPrice: 60,
      sourceAllocations: [
        { poNumber: 'ZTEST-CONS-A', clientGstin: GSTIN, units: 100 },
        { poNumber: 'ZTEST-CONS-B', clientGstin: GSTIN, units: 50 },
      ],
    })
    await PoDraft.create({
      orgId: ORG, poNumber: 'ZTEST-CONS-A + ZTEST-CONS-B', clientName: CLIENT, clientGstin: GSTIN, createdBy: 'seed-dispatch-test',
      status: 'created', createdJobIds: [job._id], dispatchTargetDate: deadline, poExpiryDate: expiry,
      sourcePos: [
        { poNumber: 'ZTEST-CONS-A', clientGstin: GSTIN, lines: [{ clientSku: 'ZT-1000', qty: 100, unitPrice: 60, gstRate: 5 }] },
        { poNumber: 'ZTEST-CONS-B', clientGstin: GSTIN, lines: [{ clientSku: 'ZT-1000', qty: 50, unitPrice: 60, gstRate: 5 }] },
      ],
      lines: [{ clientSku: 'ZT-1000', qty: 150, unitPrice: 60, gstRate: 5 }],
    })
    console.log('F2 consolidated:', job.get('shortId'), 'POs ZTEST-CONS-A(100) + ZTEST-CONS-B(50), packed 150')
  }

  // ---------- Fixture 3: partial-pack 2-PO (packed 60 < ordered 100) ----------
  {
    const job = await ProductionJob.create({
      ...jobBase, product: 'ZTEST Sattu', shortId: 'ZT-3', clientSku: 'ZT-2000', poNumber: 'ZTEST-PART-A + ZTEST-PART-B',
      qty: 100, targetUnits: 100, packedUnits: 60, packSizeGrams: 2000, unitSellPrice: 90,
      sourceAllocations: [
        { poNumber: 'ZTEST-PART-A', clientGstin: GSTIN, units: 50 },
        { poNumber: 'ZTEST-PART-B', clientGstin: GSTIN, units: 50 },
      ],
    })
    await PoDraft.create({
      orgId: ORG, poNumber: 'ZTEST-PART-A + ZTEST-PART-B', clientName: CLIENT, clientGstin: GSTIN, createdBy: 'seed-dispatch-test',
      status: 'created', createdJobIds: [job._id], dispatchTargetDate: deadline, poExpiryDate: expiry,
      sourcePos: [
        { poNumber: 'ZTEST-PART-A', clientGstin: GSTIN, lines: [{ clientSku: 'ZT-2000', qty: 50, unitPrice: 90, gstRate: 5 }] },
        { poNumber: 'ZTEST-PART-B', clientGstin: GSTIN, lines: [{ clientSku: 'ZT-2000', qty: 50, unitPrice: 90, gstRate: 5 }] },
      ],
      lines: [{ clientSku: 'ZT-2000', qty: 100, unitPrice: 90, gstRate: 5 }],
    })
    console.log('F3 partial-pack:', job.get('shortId'), 'POs ZTEST-PART-A(50) + ZTEST-PART-B(50), packed only 60 → split should prefill 50/10')
  }

  const eligible = await ProductionJob.countDocuments({ orgId: ORG, clientGstin: GSTIN, status: 'completed', dispatchState: { $ne: 'dispatched' } })
  console.log(`\nDone. ${eligible} ZTEST jobs are dispatch-eligible (client ${CLIENT}, GSTIN ${GSTIN}).`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
