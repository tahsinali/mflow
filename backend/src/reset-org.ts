import 'dotenv/config'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getDatabase } from 'firebase-admin/database'
import { connectDB } from './db'

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Clean-slate reset for ONE org. Deletes all operational/transactional data (jobs, stock, ledgers,
// alarms, POs, invoices, challans, counters, audit log) + the org's RTDB mill-check timers, while
// KEEPING all config/master data (Organization, User, Equipment, ProductConfig, ClientSkuMapping,
// MaterialBom, RawMaterial, PackingMaterial, Vendor, Driver, Truck, TaskDurationConfig).
//
//   DRY RUN (default):  npx ts-node src/reset-org.ts <orgId>
//   EXECUTE:            npx ts-node src/reset-org.ts <orgId> --yes
//
// ⚠️  localhost shares the PROD Atlas DB. orgId 'millstory-bangalore' IS production — deleting it
//     wipes real data. Rehearse on a throwaway org first. Everything is scoped to the given orgId.
// ──────────────────────────────────────────────────────────────────────────────────────────────

// Operational models to wipe (all carry an `orgId` field). Imported lazily by name so this file is
// the single source of truth for the reset surface.
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import MillRun from './models/MillRun'
import PackTally from './models/PackTally'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import MaterialLedger from './models/MaterialLedger'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'
import StockFlag from './models/StockFlag'
import Challan from './models/Challan'
import MaterialPO from './models/MaterialPO'
import PoDraft from './models/PoDraft'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'
import PackingInvoiceDraft from './models/PackingInvoiceDraft'
import ConfigAuditLog from './models/ConfigAuditLog'
import Counter from './models/Counter'

if (!getApps().length) {
  initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })
}

// orgId-scoped collections (the bulk of the reset).
const ORG_SCOPED = [
  // Tier 1 — jobs, workflow & job-driven data
  ['ProductionJob', ProductionJob], ['Task', Task], ['SubLot', SubLot], ['MillRun', MillRun], ['PackTally', PackTally],
  // Tier 1 — stock levels & movements
  ['GrainLot', GrainLot], ['RawMaterialLedger', RawMaterialLedger], ['MaterialLedger', MaterialLedger],
  ['FinishedGoodsLot', FinishedGoodsLot], ['FinishedGoodsLedger', FinishedGoodsLedger], ['StockAdjustment', StockAdjustment],
  // Tier 1 — alarms / flags
  ['SystemFlag', SystemFlag], ['StockFlag', StockFlag],
  // Tier 1 — dispatch
  ['Challan', Challan],
  // Tier 2 — procurement pipeline
  ['MaterialPO', MaterialPO], ['PoDraft', PoDraft], ['VendorInvoiceDraft', VendorInvoiceDraft], ['PackingInvoiceDraft', PackingInvoiceDraft],
  // Tier 3 — audit log
  ['ConfigAuditLog', ConfigAuditLog],
] as const

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function main() {
  const orgId = process.argv[2]
  const execute = process.argv.includes('--yes')
  if (!orgId || orgId.startsWith('--')) {
    console.error('Usage: npx ts-node src/reset-org.ts <orgId> [--yes]')
    console.error('  (no --yes = dry run: counts only, deletes nothing)')
    process.exit(1)
  }

  await connectDB()
  console.log(`\n${execute ? '🔥 EXECUTING' : '🔎 DRY RUN'} clean-slate reset for org "${orgId}"\n`)

  let grand = 0
  for (const [name, model] of ORG_SCOPED) {
    const filter = { orgId }
    if (execute) {
      const r = await (model as any).deleteMany(filter)
      const n = r.deletedCount ?? 0
      grand += n
      console.log(`  ${name.padEnd(22)} deleted ${n}`)
    } else {
      const n = await (model as any).countDocuments(filter)
      grand += n
      console.log(`  ${name.padEnd(22)} would delete ${n}`)
    }
  }

  // Counter has no orgId field — key encodes it as ":<orgId>:" (e.g. shortid:<org>:<code>:<date>).
  const counterFilter = { key: { $regex: `:${escapeRegex(orgId)}:` } }
  if (execute) {
    const r = await Counter.deleteMany(counterFilter)
    const n = r.deletedCount ?? 0
    grand += n
    console.log(`  ${'Counter'.padEnd(22)} deleted ${n}`)
  } else {
    const n = await Counter.countDocuments(counterFilter)
    grand += n
    console.log(`  ${'Counter'.padEnd(22)} would delete ${n}`)
  }

  // RTDB mill-check timers: the only non-Mongo state. Whole subtree under timers/<orgId>.
  if (execute) {
    try {
      await getDatabase().ref(`timers/${orgId}`).remove()
      console.log(`  ${'RTDB timers/' + orgId} removed`)
    } catch (e) {
      console.error('  RTDB timer cleanup failed (non-fatal):', (e as Error).message)
    }
  } else {
    console.log(`  RTDB timers/${orgId}     would be removed`)
  }

  console.log(`\n${execute ? `✅ Done. ${grand} Mongo docs deleted` : `Would delete ${grand} Mongo docs. Re-run with --yes to execute.`}\n`)
  console.log('Kept (config/master): Organization, User, Equipment, ProductConfig, ClientSkuMapping,')
  console.log('  MaterialBom, RawMaterial, PackingMaterial, Vendor, Driver, Truck, TaskDurationConfig\n')
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
