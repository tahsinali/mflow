import 'dotenv/config'
import crypto from 'crypto'
import { connectDB } from './db'
import mongoose from 'mongoose'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import Organization from './models/Organization'
import User from './models/User'
import RawMaterial from './models/RawMaterial'
import Vendor from './models/Vendor'
import GrainLot from './models/GrainLot'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { recordInwarding } from './services/rawInwarding'
import { createTasksForJob } from './services/taskEngine'

// Local-only fixture for hand-testing GRAIN INSPECTION PHOTO CAPTURE in a browser.
//
// Sets up both inwarding checks so each can be exercised end-to-end:
//   1. lot-level  — a QUARANTINED lot on /raw-materials/stock (the release strip)
//   2. task-level — a ready qm_grain_inspection task on /tasks (the QM's panel)
//
// Idempotent: re-running resets the fixture (drops and recreates the two lots + job) so you can test
// the flow repeatedly. Scoped to its OWN org slug, never the live one.

// Org slug matches the LIVE one on purpose: roles + orgId come from the Firebase token claim, not the
// database, so you must sign in with a real account and the fixture has to live under that account's
// orgId. This is safe ONLY because MONGODB_DB walls localhost off into `mflow_dev` — the production
// `mflow` database is a different database entirely and is never touched. The guard below enforces it.
const ORG_ID = 'millstory-bangalore'
const EMAIL = 'localtest@millstory.in'
const ROLES = ['plant_manager', 'quality_manager', 'inventory_manager']
const SEED_UID = 'seed-local'   // lot/ledger creator — independent of whether the test login provisioned

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

function guard() {
  if (process.env.NODE_ENV === 'production') throw new Error('refusing to run in production')
  // The single most important check: this script writes real documents, so it must never point at the
  // live `mflow` database. Local .env sets MONGODB_DB=mflow_dev, which walls localhost off entirely.
  const db = process.env.MONGODB_DB
  if (!db) throw new Error('MONGODB_DB is not set — refusing to run against the URI default (could be prod `mflow`)')
  if (db === 'mflow') throw new Error(`MONGODB_DB is "${db}" — that is the PRODUCTION database. Refusing.`)
}

async function seed() {
  guard()
  await connectDB()
  console.log(`\n→ database: "${mongoose.connection.name}"   org: "${ORG_ID}"\n`)

  await Organization.findOneAndUpdate(
    { slug: ORG_ID },
    {
      name: 'MillStory Local Test', slug: ORG_ID, type: 'platform_admin',
      productCategories: ['flour'],
      settings: { drumVolumeLitres: 50, weeklyMaintenanceDay: 'sunday', mode: 'live' },
    },
    { upsert: true, new: true },
  )

  // ── Login (best-effort) ──────────────────────────────────────────────────────────────────────
  // Creating a user and setting custom claims needs Firebase Admin credentials (gcloud ADC). If those
  // are stale the fixture is still fully usable — you just sign in with your own existing account
  // instead, which already carries this orgId. Roles come from the TOKEN, so a plant_manager account
  // can drive the quarantine strip but NOT the quality_manager inspection task; the multi-role test
  // user below exists to cover both in one login.
  let login: { email: string; password: string } | null = null
  try {
    const password = crypto.randomBytes(12).toString('base64url')
    let uid: string
    try {
      uid = (await getAuth().getUserByEmail(EMAIL)).uid
      await getAuth().updateUser(uid, { password })
    } catch {
      uid = (await getAuth().createUser({ email: EMAIL, password, displayName: 'Local Test' })).uid
    }
    await getAuth().setCustomUserClaims(uid, { roles: ROLES, role: ROLES[0], orgId: ORG_ID, displayName: 'Local Test' })
    await User.findOneAndUpdate(
      { firebaseUid: uid },
      { orgId: ORG_ID, firebaseUid: uid, email: EMAIL, displayName: 'Local Test', roles: ROLES },
      { upsert: true },
    )
    login = { email: EMAIL, password }
  } catch (e: any) {
    console.log(`  ⚠ could not provision the test login (${String(e.message).slice(0, 60)}…)`)
    console.log('    → run: gcloud auth application-default login   then re-run this seed')
    console.log('    → meanwhile, sign in with your own account (plant_manager reaches the lot check)\n')
  }

  // ── Reset the fixture so re-running gives a clean slate ──────────────────────────────────────
  // Scoped to THIS seed's own rows (createdBy / supplierBatchRef), never "everything in the org" —
  // the slug is shared with real local dev data and a blanket delete would take that out too.
  const BATCH_REFS = ['VENDOR-BATCH-001', 'VENDOR-BATCH-002']
  const oldJobs = await ProductionJob.find({ orgId: ORG_ID, createdBy: 'seed-local' }).select('_id').lean()
  if (oldJobs.length) {
    const ids = oldJobs.map(j => j._id)
    await Task.deleteMany({ orgId: ORG_ID, jobId: { $in: ids } })
    await ProductionJob.deleteMany({ orgId: ORG_ID, _id: { $in: ids } })
  }
  await GrainLot.deleteMany({ orgId: ORG_ID, supplierBatchRef: { $in: BATCH_REFS } })
  if (oldJobs.length) console.log(`  reset: cleared ${oldJobs.length} previous fixture job(s) + their tasks/lots`)

  const vendor = await Vendor.findOneAndUpdate(
    { orgId: ORG_ID, name: 'Test Grain Traders' },
    { $setOnInsert: { createdBy: 'seed-local' } }, { upsert: true, new: true },
  )
  const material = await RawMaterial.findOneAndUpdate(
    { orgId: ORG_ID, varietyKey: 'sharbati' },
    { $setOnInsert: { name: 'Sharbati Wheat', category: 'grain', unit: 'kg', createdBy: 'seed-local' } },
    { upsert: true, new: true },
  )

  // 1) QUARANTINED lot → the release strip on the Raw Materials Stock page.
  const quarantined = await recordInwarding({
    orgId: ORG_ID, createdBy: SEED_UID, rawMaterialId: String(material._id), qtyReceived: 500,
    vendorId: String(vendor._id), supplierBatchRef: 'VENDOR-BATCH-001', unitCost: 32,
    qc: { result: 'hold' },
  })

  // 2) An OPEN lot, so the QM's inspection task has stock to declare against.
  const open = await recordInwarding({
    orgId: ORG_ID, createdBy: SEED_UID, rawMaterialId: String(material._id), qtyReceived: 800,
    vendorId: String(vendor._id), supplierBatchRef: 'VENDOR-BATCH-002', unitCost: 31,
    qc: { result: 'pass' },
  })

  // 3) A job whose root task is the grain inspection.
  const now = Date.now()
  const job = await ProductionJob.create({
    orgId: ORG_ID, product: 'Sharbati Atta', productCategory: 'flour',
    qty: 500, unit: 'kg', grainVariety: 'sharbati',
    packSizeGrams: 1000, targetUnits: 500, packForm: 'pouch',
    clientName: 'Local Test Client', productionMode: 'in_house',
    deliveryDeadline: new Date(now + 7 * 864e5), expiryDate: new Date(now + 180 * 864e5),
    createdBy: 'seed-local',
    // `isTest` isn't on the inferred create type but is a real schema field (defaults TRUE, which
    // would hide this job from Watchtower and the review pages) — set it explicitly via cast.
    ...({ isTest: false } as Record<string, unknown>),
  })
  await createTasksForJob(job._id.toString(), ORG_ID, 'flour')
  const inspection = await Task.findOne({ orgId: ORG_ID, jobId: job._id, taskType: 'qm_grain_inspection' }).lean() as any

  console.log('─'.repeat(72))
  if (login) {
    console.log('  LOGIN     ', login.email)
    console.log('  PASSWORD  ', login.password)
    console.log('  roles     ', ROLES.join(', '))
  } else {
    console.log('  LOGIN      use your own account (test user not provisioned — see warning above)')
  }
  console.log('─'.repeat(72))
  console.log('  Quarantined lot  ', quarantined.lotId, '(500 kg) → /raw-materials/stock')
  console.log('  Open lot         ', open.lotId, '(800 kg) → declarable on the inspection task')
  console.log('  Job              ', job.get('shortId') || job._id, '→ Sharbati Atta 500 kg')
  console.log('  Inspection task  ', inspection ? `${inspection._id} (${inspection.status})` : 'NOT FOUND — check the workflow graph')
  console.log('─'.repeat(72))
  await mongoose.disconnect()
  process.exit(0)
}

seed().catch(e => { console.error('\nSEED FAILED:', e.message, '\n'); process.exit(1) })
