import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import MillRun from './models/MillRun'
import SubLot from './models/SubLot'
import Challan from './models/Challan'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import SystemFlag from './models/SystemFlag'
import Equipment from './models/Equipment'
import { createTasksForJob } from './services/taskEngine'
import { assignShortId } from './services/shortId'

// Seeds ONE fully-run job so every traceability section has data.
// All test data (isTest / payload.jobId) → purgeable via the admin "Purge test data" button.
// Idempotent: wipes the prior demo (by batchCode) and recreates. Look it up in the
// Traceability page by batch code TRACE-DEMO-001 (or the printed short ID).

const ORG = 'millstory-bangalore'
const BATCH = 'TRACE-DEMO-001'
const MAT_NAME = 'TRACE-DEMO Sharbati 500g Pouch'

const ASSIGNEE: Record<string, string> = {
  plant_manager: 'Tahsin (PM)', ops_manager: 'Shobhit (Ops)', quality_manager: 'Vedika (QM)',
  supervisor: 'Sonu (Sup)', inventory_manager: 'Inv Mgr', miller: 'Ravi (Miller)',
  siever: 'Sieve Op', packer: 'Pack Op', dispatcher: 'Suresh K',
}
const day = 24 * 60 * 60 * 1000

async function wipePrior() {
  const prior = await ProductionJob.find({ orgId: ORG, batchCode: BATCH }).select('_id').lean()
  for (const p of prior) {
    const jid = p._id
    await Promise.all([
      Task.deleteMany({ jobId: jid }), MillRun.deleteMany({ jobId: jid }),
      SubLot.deleteMany({ jobId: jid }), Challan.deleteMany({ orgId: ORG, 'lines.jobId': jid }),
      MaterialLedger.deleteMany({ jobId: jid }),
      SystemFlag.deleteMany({ orgId: ORG, 'payload.jobId': String(jid) }),
    ])
    await ProductionJob.deleteOne({ _id: jid })
  }
  await PackingMaterial.deleteMany({ orgId: ORG, name: MAT_NAME })
}

async function seed() {
  await connectDB()
  await wipePrior()

  const now = Date.now()
  const shortId = await assignShortId(ORG, 'sharbati')

  const job = await ProductionJob.create({
    orgId: ORG, product: 'Sharbati Atta', productCategory: 'flour', qty: 500, unit: 'kg',
    status: 'dispatched', shortId, batchCode: BATCH, grainVariety: 'sharbati',
    clientName: 'FirstClub', poNumber: 'PO-TRACE-7788', clientSku: 'FC-SHB-500',
    deliveryDeadline: new Date(now), mfgDate: new Date(now - 2 * day), expiryDate: new Date(now + 180 * day), mrp: 199,
    batchCodeApproved: true, batchCodeReleasedBy: ASSIGNEE.quality_manager, batchCodeReleasedAt: new Date(now - 1 * day),
    packSizeGrams: 500, targetUnits: 1000, packForm: 'pouch',
    milledTotalKg: 500, packedUnits: 1000, cartonCount: 50, packedTotalKg: 500,
    createdBy: 'seed-trace-demo', // isTest defaults true
  })
  const jobId = job._id

  // Tasks — create the real graph, then mark every step done with who/when + sample QC data.
  const tasks = await createTasksForJob(jobId.toString(), ORG, 'flour')
  let t = now - 2 * day
  for (const task of tasks) {
    t += 25 * 60 * 1000
    const role = task.get('roleRequired')
    const type = String(task.get('taskType'))
    const isQc = /qc|moisture|psd|gate|quality/i.test(type)
    task.set({
      status: 'done', assignedTo: 'seed', assignedToName: ASSIGNEE[role] ?? 'Operator',
      startedAt: new Date(t), completedAt: new Date(t + 18 * 60 * 1000), durationMinutes: 18,
      notes: isQc ? 'Within spec.' : undefined,
      completionData: isQc
        ? { moisturePct: 11.8, psd_above_500um: '2%', psd_212_500um: '63%', psd_below_212um: '35%', verdict: 'pass' }
        : { ok: true },
    })
    await task.save()
  }

  // Mill conditions
  const equip = await Equipment.findOne({ orgId: ORG, type: 'stone_mill' }).lean()
    ?? await Equipment.findOne({ orgId: ORG }).lean()
  if (equip) {
    await MillRun.create({
      orgId: ORG, jobId, equipmentId: (equip as any)._id, millNumber: (equip as any).machineNumber ?? 1,
      status: 'done',
      preClean: { items: ['hopper', 'chute'], grainVerified: true, at: new Date(now - 2 * day) },
      setup: { coarseness: 'medium', rpm: 420, at: new Date(now - 2 * day) },
      trial: { handFeel: 'normal', notes: 'Texture OK on trial', at: new Date(now - 2 * day) },
      hopperLoads: [{ sacks: 10, kgPerSack: 50, kg: 500, at: new Date(now - 2 * day) }],
      inRunChecks: [
        { at: new Date(now - 2 * day + 45 * 60000), temperature: 42, fineness: 'normal', remedied: false, action: null, notes: '' },
        { at: new Date(now - 2 * day + 90 * 60000), temperature: 48, fineness: 'coarse', remedied: true, action: 'cooled', notes: 'Cooled 10 min, re-checked' },
      ],
      postClean: { cleaned: true, items: ['hopper', 'chute', 'sieve'], note: 'Cleaned, no residue', at: new Date(now - 1 * day) },
      createdBy: 'seed-trace-demo',
    })
  } else {
    console.warn('No Equipment for org — mill conditions skipped (run seed-org.ts first).')
  }

  // Sub-lots
  await SubLot.create([
    { orgId: ORG, jobId, index: 1, drumCount: 2, quality: 'normal', status: 'released', notes: 'Clear', createdBy: 'seed-trace-demo' },
    { orgId: ORG, jobId, index: 2, drumCount: 1, quality: 'fine', status: 'released', notes: '', createdBy: 'seed-trace-demo' },
  ])

  // Packing materials used
  const mat = await PackingMaterial.create({
    orgId: ORG, category: 'printed_pouch', name: MAT_NAME, size: '500g', productSku: 'FC-SHB-500',
    tracking: 'manual', unit: 'pieces', createdBy: 'seed-trace-demo', isTest: true,
  })
  await MaterialLedger.create([
    { orgId: ORG, materialId: mat._id, delta: -1000, reason: 'consumption', jobId, note: 'Packed 1000 units', createdBy: 'seed-trace-demo', isTest: true },
    { orgId: ORG, materialId: mat._id, delta: -15, reason: 'misprint', jobId, note: 'Printer jam', createdBy: 'seed-trace-demo', isTest: true },
  ])

  // Flags raised against the batch (purged via payload.jobId)
  await SystemFlag.create([
    { orgId: ORG, type: 'mill_temp_high', severity: 'warning', audience: ['plant_manager', 'ops_manager'], message: 'Mill temperature hit 48°C mid-run; cooled and corrected.', source: 'mill_check', payload: { jobId: String(jobId) }, status: 'resolved', createdBy: 'seed-trace-demo' },
    { orgId: ORG, type: 'qc_review', severity: 'info', audience: ['quality_manager'], message: 'QC passed; moisture 11.8%, PSD within spec.', source: 'qc', payload: { jobId: String(jobId) }, status: 'acknowledged', createdBy: 'seed-trace-demo' },
  ])

  // Dispatch (forward leg) — a Challan shipment carrying this job's line.
  await Challan.create({
    orgId: ORG, clientGstin: '29ABCDE1234F1Z5', clientName: 'FirstClub',
    challanNo: 'CH-TRACE-001', invoiceNo: 'INV-TRACE-001',
    driverName: 'Suresh K', driverPhone: '98450 12345', truckPlate: 'KA-01-AB-1234',
    insuranceNo: 'INS-88210', receiverPhone: '90000 11122', gstMode: 'intra', status: 'dispatched',
    lines: [{ jobId, clientSku: 'FC-SHB-500', productLabel: 'Sharbati Atta', batchCode: BATCH, packSizeGrams: 500, dispatchedUnits: 1000, dispatchedCartons: 50, dispatchedWeightKg: 500, unitSellPrice: 199 }],
    dispatchedBy: ASSIGNEE.dispatcher, dispatchedAt: new Date(now), createdBy: 'seed-trace-demo', isTest: true,
  })

  console.log(`\nTraceability demo seeded.`)
  console.log(`  Batch code: ${BATCH}`)
  console.log(`  Short ID:   ${shortId}`)
  console.log(`  Job:        ${jobId}`)
  console.log(`  ${tasks.length} steps, mill run, 2 sub-lots, packing usage, 2 flags, dispatch.`)
  console.log(`Search either identifier in Quality → Traceability. Purgeable via admin "Purge test data".\n`)
  process.exit(0)
}

seed().catch(err => { console.error(err); process.exit(1) })
