import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import User from '../models/User'
import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import SystemFlag from '../models/SystemFlag'
import StockAdjustment from '../models/StockAdjustment'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import { createTasksForJob } from '../services/taskEngine'
import { stageJobToStep } from './stageJob'
import { reconcile } from '../services/grnReconcile'
import { connectDB } from '../db'
import { purgeDemo } from './purgeDemo'

export const DEMO_ORG = 'millstory-demo'
export const DEMO_EMAIL = 'demo@millstory.in'
export const DEMO_ROLES = [
  'plant_manager', 'ops_manager', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer',
]

export async function seedDemoOrg() {
  await Organization.findOneAndUpdate(
    { slug: DEMO_ORG },
    {
      name: 'MillStory Demo',
      slug: DEMO_ORG,
      type: 'platform_admin',
      productCategories: ['flour', 'spice', 'mix'],
      settings: {
        drumVolumeLitres: 50,
        weeklyMaintenanceDay: 'sunday',
        poEmailAddress: 'demo-po@millstory.in',
      },
    },
    { upsert: true },
  )

  for (let i = 1; i <= 10; i++) {
    await Equipment.findOneAndUpdate(
      { orgId: DEMO_ORG, machineNumber: i },
      {
        orgId: DEMO_ORG,
        name: `Mill ${i}`,
        machineNumber: i,
        type: 'stone_mill',
        stoneType: 'natural_granite',
        manufacturer: 'Millstory Custom',
      },
      { upsert: true },
    )
  }
}

export async function seedDemoData() {
  const now = new Date()
  const future = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
  // Near-term deadlines so backward-scheduled stage due dates land within the queue's
  // NEAR_DAYS(3) horizon — otherwise the miller/siever cards read "0 kg to mill now".
  const day = (n: number) => new Date(now.getTime() + n * 24 * 60 * 60 * 1000)

  // --- Snapshot jobs (5 total) ---

  // SH-D1: Acme · Sharbati Atta 1kg · mid-production, ready for batch-code release. In-house milling
  // is plan-driven now (a manager's daily Mill Plan spawns job-less flour lots, not a per-job
  // miller_milling task), so this job's task graph is packing-only and starts straight at
  // qm_release_batch_code — the milled flour it needs already exists in the shared pool, seeded below
  // as a released job-less SubLot for 'sharbati' (mirroring what the Mill Plan would have produced).
  const d1 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'SH-D1',
    product: 'Sharbati Atta 1kg',
    productCategory: 'flour',
    qty: 1000,
    unit: 'kg',
    grainVariety: 'sharbati',
    packForm: 'pouch',
    packSizeGrams: 1000,
    targetUnits: 1000,
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: 'ACME-SHA-1KG',
    poNumber: 'ACME-001',
    hsn: '1101',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 62,
    deliveryDeadline: day(5),
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(d1._id), DEMO_ORG, 'flour')
  // Packing-only graph: qm_release_batch_code is the root task, already 'ready' by construction.
  // Stage explicitly anyway so the intent reads clearly next to the other stageJobToStep calls below.
  await stageJobToStep(String(d1._id), 'qm_release_batch_code', 'ready')   // BATCH-CODE stage (root)

  // Job-less, QC-released flour lots — what the daily Mill Plan would have produced ahead of SH-D1/SH-D2
  // (plan-driven production, outside the job/task graph). Gives the packing line real flour to draw.
  await SubLot.create([
    { orgId: DEMO_ORG, index: 0, variety: 'sharbati', kg: 650, quality: 'normal', chokerKg: 0,
      plannedForDay: day(0).toISOString().slice(0, 10), qcPassed: true, status: 'released',
      releasedBy: 'seed-demo', releasedAt: now, createdBy: 'seed-demo' },
    { orgId: DEMO_ORG, index: 0, variety: 'multigrain', kg: 700, quality: 'normal', chokerKg: 0,
      plannedForDay: day(0).toISOString().slice(0, 10), qcPassed: true, status: 'released',
      releasedBy: 'seed-demo', releasedAt: now, createdBy: 'seed-demo' },
  ])

  // SH-D2: Acme · Multigrain Atta 1kg · batch code done, sample print/photograph ready. Same
  // plan-driven-milling story as SH-D1 — packing-only graph, flour drawn from the shared pool
  // (seeded below as a released job-less SubLot for 'multigrain').
  const d2 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'SH-D2',
    product: 'Multigrain Atta 1kg',
    productCategory: 'flour',
    qty: 1000,
    unit: 'kg',
    grainVariety: 'multigrain',
    packForm: 'pouch',
    packSizeGrams: 1000,
    targetUnits: 1000,
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: 'ACME-MG-1KG',
    poNumber: 'ACME-001',
    hsn: '1101',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 95,
    deliveryDeadline: day(4),
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(d2._id), DEMO_ORG, 'flour')
  await stageJobToStep(String(d2._id), 'packer_code_all_pouches', 'ready')   // PACKING stage (Apply Batch Code — sample-print folded in)

  // SH-D3: Acme · Besan 500g · packing — merged Pack card ready (W4: fill/seal/carton in one step)
  const d3 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'SH-D3',
    product: 'Besan 500g',
    productCategory: 'flour',
    qty: 200,
    unit: 'kg',
    grainVariety: 'besan',
    packForm: 'pouch',
    packSizeGrams: 500,
    targetUnits: 400,
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: 'ACME-BES-500G',
    poNumber: 'ACME-001',
    hsn: '1101',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 58,
    deliveryDeadline: day(2),
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(d3._id), DEMO_ORG, 'flour')
  await stageJobToStep(String(d3._id), 'packer_box_and_carton', 'ready')   // PACKING stage (merged Pack card)

  // SH-D4: Globex · Sooji 1kg · completed + dispatched, with challan + reconciled GRN
  const d4 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'SH-D4',
    product: 'Sooji 1kg',
    productCategory: 'flour',
    qty: 200,
    unit: 'kg',
    grainVariety: 'sooji',
    packForm: 'pouch',
    packSizeGrams: 1000,
    targetUnits: 200,
    packedUnits: 200,
    packedTotalKg: 200,
    cartonCount: 20,
    clientName: 'Globex Grocers',
    clientGstin: '27BBBBB1111B1Z5',
    clientSku: 'GLX-SOO-1KG',
    poNumber: 'GLOBEX-001',
    batchCode: 'D-SOO-01',
    hsn: '1103',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 48,
    status: 'dispatched',
    dispatchState: 'dispatched',
    deliveryDeadline: future,
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(d4._id), DEMO_ORG, 'flour')
  // Box & Carton is the terminal production step (WS-2 #10); the job's dispatched status is set
  // explicitly above and its challan is built below, so the narrative dispatched-job is preserved.
  await stageJobToStep(String(d4._id), 'packer_box_and_carton', 'done')

  // Build SH-D4 challan + reconciled GRN (mirroring routes/challans.ts reconcile handler)
  const d4ChallanLine = {
    jobId: d4._id,
    clientSku: 'GLX-SOO-1KG',
    productLabel: 'Sooji 1kg',
    batchCode: 'D-SOO-01',
    packSizeGrams: 1000,
    dispatchedUnits: 200,
    dispatchedCartons: 20,
    dispatchedWeightKg: 200,
    unitSellPrice: 48,
    hsn: '1103',
    gstRate: 5,
    coo: 'India',
  }
  // Lite shape matching the route's reconcile input
  const d4ChallanLineLite = {
    clientSku: 'GLX-SOO-1KG',
    batchCode: 'D-SOO-01',
    dispatchedUnits: 200,
    unitSellPrice: 48,
    gstRate: 5,
  }
  // Full match: received == dispatched
  const d4GrnLine = { clientSku: 'GLX-SOO-1KG', batchCode: 'D-SOO-01', receivedQty: 200 }
  const recon = reconcile([d4ChallanLineLite], [d4GrnLine], 'inter')

  // parsedLines mirrors the parsed GRN PDF structure (Challan.grn.parsedLines schema)
  const d4ParsedLines = [{ clientSku: 'GLX-SOO-1KG', batchCode: 'D-SOO-01', receivedQty: 200, damagedQty: 0, rejectedQty: 0 }]

  await Challan.create({
    orgId: DEMO_ORG,
    clientGstin: '27BBBBB1111B1Z5',
    clientName: 'Globex Grocers',
    challanNo: 'CH-DEMO-001',
    invoiceNo: 'INV/DEMO/1',
    driverName: 'Ramesh Kumar',
    driverPhone: '98700 12345',
    truckPlate: 'MH-04-AB-5678',
    gstMode: 'inter',
    status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled',
    lines: [d4ChallanLine],
    grn: {
      uploadedAt: now,
      fileHash: 'demo-grn-hash-d4',
      parsedLines: d4ParsedLines,
      reconciliation: recon,
    },
    dispatchedBy: 'seed-demo',
    dispatchedAt: now,
    createdBy: 'seed-demo',
  })

  // SH-D5: Acme · Sharbati Atta 500g · traceability job with 2 flags
  const mfgDate = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000)
  const expiryDate = new Date(now.getTime() + 180 * 24 * 60 * 60 * 1000)
  const d5 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'SH-D5',
    product: 'Sharbati Atta 500g',
    productCategory: 'flour',
    qty: 500,
    unit: 'kg',
    grainVariety: 'sharbati',
    packForm: 'pouch',
    packSizeGrams: 500,
    targetUnits: 1000,
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: 'ACME-SHA-500G',
    poNumber: 'ACME-001',
    batchCode: 'D-TRACE-01',
    mfgDate: mfgDate,
    expiryDate: expiryDate,
    mrp: 199,
    hsn: '1101',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 52,
    deliveryDeadline: future,
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(d5._id), DEMO_ORG, 'flour')
  await stageJobToStep(String(d5._id), 'qm_release_batch_code', 'done')

  // Rush PO ACME-002 sitting in review (no jobs yet) — backs the rush alarm so it links to a real,
  // openable draft you can create a job from, demonstrating the PO → review → create-job flow.
  const rushDraft = await PoDraft.create({
    orgId: DEMO_ORG,
    poNumber: 'ACME-002',
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    dispatchTargetDate: day(1),
    poExpiryDate: day(1),
    rush: true,
    status: 'review',
    lines: [{
      clientSku: 'ACME-SHA-1KG', description: 'Sharbati Atta 1kg', qty: 120, unitPrice: 62,
      hsn: '1101', gstRate: 5, grainVariety: 'sharbati', productLabel: 'Sharbati Atta 1kg',
      packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
    }],
    createdBy: 'seed-demo',
  })

  await SystemFlag.create([
    {
      orgId: DEMO_ORG,
      type: 'rush_po',
      severity: 'critical',
      audience: ['plant_manager', 'ops_manager'],
      message: 'Rush PO ACME-002 dropped — Sharbati Atta 1kg ×120, due tomorrow. No job created yet.',
      source: 'po_ingestion',
      payload: { poDraftId: String(rushDraft._id), poNumber: 'ACME-002' },
      status: 'open',
      createdBy: 'seed-demo',
    },
    {
      orgId: DEMO_ORG,
      type: 'mill_temp_high',
      severity: 'warning',
      audience: ['plant_manager', 'ops_manager'],
      message: 'Mill temperature hit 49°C mid-run on SH-D5; cooled and corrected.',
      source: 'mill_check',
      payload: { jobId: String(d5._id) },
      status: 'resolved',
      createdBy: 'seed-demo',
    },
    {
      orgId: DEMO_ORG,
      type: 'qc_review',
      severity: 'info',
      audience: ['quality_manager'],
      message: 'QC passed on SH-D5; moisture 11.6%, PSD within spec.',
      source: 'qc',
      payload: { jobId: String(d5._id) },
      status: 'acknowledged',
      createdBy: 'seed-demo',
    },
  ])

  // --- PO drafts ---
  await PoDraft.create({
    orgId: DEMO_ORG,
    poNumber: 'ACME-001',
    dispatchTargetDate: future,
    poExpiryDate: future,
    status: 'created',
    createdJobIds: [d1._id, d2._id, d3._id, d5._id],
    createdBy: 'seed-demo',
  })
  await PoDraft.create({
    orgId: DEMO_ORG,
    poNumber: 'GLOBEX-001',
    dispatchTargetDate: future,
    poExpiryDate: future,
    status: 'created',
    createdJobIds: [d4._id],
    createdBy: 'seed-demo',
  })

  // --- Live jobs --- LIVE-1 staged ready-to-dispatch (fills the dispatch queue); LIVE-2 left
  // fresh at the first step so you can advance one mill→sieve→pack live during a demo.
  const live1 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'LIVE-1',
    product: 'Sharbati Atta 1kg',
    productCategory: 'flour',
    qty: 500,
    unit: 'kg',
    grainVariety: 'sharbati',
    packForm: 'pouch',
    packSizeGrams: 1000,
    targetUnits: 500,
    clientName: 'Acme Foods',
    clientGstin: '29AAAAA0000A1Z5',
    clientSku: 'ACME-SHA-1KG',
    hsn: '1101',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 62,
    deliveryDeadline: day(1),
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(live1._id), DEMO_ORG, 'flour')
  // "Ready to dispatch" is now: Box & Carton done + status:'completed' → shows in the challan
  // eligibility queue (WS-2 #10; dispatch is the Challan action). stageJobToStep bypasses the
  // completion handler, so set the terminal job state explicitly.
  await stageJobToStep(String(live1._id), 'packer_box_and_carton', 'done')
  await ProductionJob.findByIdAndUpdate(live1._id, {
    status: 'completed', packedUnits: 500, cartonCount: 50, packedTotalKg: 500,
  })

  const live2 = await ProductionJob.create({
    orgId: DEMO_ORG,
    shortId: 'LIVE-2',
    product: 'Sooji 1kg',
    productCategory: 'flour',
    qty: 100,
    unit: 'kg',
    grainVariety: 'sooji',
    packForm: 'pouch',
    packSizeGrams: 1000,
    targetUnits: 100,
    clientName: 'Globex Grocers',
    clientGstin: '27BBBBB1111B1Z5',
    clientSku: 'GLX-SOO-1KG',
    hsn: '1103',
    gstRate: 5,
    coo: 'India',
    unitSellPrice: 48,
    deliveryDeadline: day(6),
    createdBy: 'seed-demo',
  })
  await createTasksForJob(String(live2._id), DEMO_ORG, 'flour')

  // Believable on-hand intermediate-goods stock per variety so the Stock page isn't all 0 kg.
  // A found-stock adjustment is the simplest primitive that lands directly in on-hand
  // (on-hand = produced − consumed + adjustments). Random 10–500 kg, fresh each reseed.
  const randKg = () => Math.floor(Math.random() * (500 - 10 + 1)) + 10
  for (const grainVariety of ['sharbati', 'multigrain', 'besan', 'sooji']) {
    // kg/drum + a 150 kg safety floor; random on-hand (10–500) lands some varieties below the
    // floor ("short") and some above ("covered") so the Stock page shows a realistic mix.
    await ProductConfig.findOneAndUpdate(
      { orgId: DEMO_ORG, productKey: grainVariety },
      { orgId: DEMO_ORG, productKey: grainVariety, kgPerDrum: 70, minStockKg: 150, updatedBy: 'seed-demo' },
      { upsert: true },
    )
    await StockAdjustment.create({
      orgId: DEMO_ORG, grainVariety, deltaKg: randKg(),
      reason: 'found_stock', createdBy: 'seed-demo',
    })
  }
}

export async function seedDemo() {
  await connectDB()
  await purgeDemo()
  await seedDemoOrg()
  await ensureDemoUser()
  await seedDemoData()
  console.log('Demo seeded. Log in as demo@millstory.in / (DEMO_USER_PASSWORD or "millstory-demo")')
}

if (require.main === module) {
  seedDemo().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
}

export async function ensureDemoUser() {
  const { initializeApp, getApps } = await import('firebase-admin/app')
  const { getAuth } = await import('firebase-admin/auth')
  if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

  const password = process.env.DEMO_USER_PASSWORD || 'millstory-demo'
  let uid: string
  try {
    uid = (await getAuth().getUserByEmail(DEMO_EMAIL)).uid
  } catch {
    uid = (await getAuth().createUser({ email: DEMO_EMAIL, password, displayName: 'Demo User' })).uid
  }
  await getAuth().setCustomUserClaims(uid, {
    roles: DEMO_ROLES,
    role: 'plant_manager',
    orgId: DEMO_ORG,
    displayName: 'Demo User',
  })
  await User.findOneAndUpdate(
    { firebaseUid: uid },
    {
      orgId: DEMO_ORG,
      firebaseUid: uid,
      email: DEMO_EMAIL,
      displayName: 'Demo User',
      roles: DEMO_ROLES,
    },
    { upsert: true },
  )
}
