import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { createTasksForJob } from './services/taskEngine'

// Throwaway test seed: stands up two jobs already advanced to the batch-coding step
// (packer_code_all_pouches = ready), one sticker-mode SKU and one printed-pouch-mode SKU,
// with packing materials + opening stock + BOMs + a released batch code — so the seq-22
// article-type branch and the per-task deduction can be tested in the browser.
//   Run:  cd backend && npx ts-node src/seed-batchcode-test.ts
// All rows are isTest/seed-marked so the /admin "Purge test data" path can clear them.

const ORG = 'millstory-bangalore'
const BY = 'seed-script'
const CLIENT = 'BatchcodeTest'   // tag for this seed's own jobs (self-clean target)

// Upsert a packing material by (orgId, name); returns its id. Seeds opening stock once.
async function material(
  name: string, category: string, opts: { tracking?: 'derived' | 'manual'; stock?: number } = {},
) {
  const tracking = opts.tracking ?? 'derived'
  const m = await PackingMaterial.findOneAndUpdate(
    { orgId: ORG, name },
    {
      $setOnInsert: {
        orgId: ORG, name, category, tracking, unit: 'pieces',
        parLevel: 500, amberThreshold: 200, redThreshold: 100, orderMultiple: 100,
        active: true, createdBy: BY, isTest: true,
      },
    },
    { upsert: true, new: true },
  )
  // Reset stock to opening each run: wipe this material's ledger, then a single stock_in.
  // (Scoped to the seed's own materials, so other materials' ledgers are untouched.)
  if (opts.stock && opts.stock > 0) {
    await MaterialLedger.deleteMany({ orgId: ORG, materialId: m._id })
    await MaterialLedger.create({
      orgId: ORG, materialId: m._id, delta: opts.stock, reason: 'stock_in',
      note: 'seed opening stock', createdBy: BY, isTest: true,
    })
  }
  return m._id
}

// Build one batch-coding-ready job for the given SKU + BOM lines.
async function jobAtBatchcode(
  clientSku: string, batchCode: string, bomLines: { materialId: unknown; qty: number }[],
  stageAt: string = 'packer_code_all_pouches',
) {
  const now = Date.now()
  const packingDate = new Date(now)
  const shelfLifeDays = 180
  const job = await ProductionJob.create({
    orgId: ORG,
    product: `Ragi Flour (${clientSku})`,
    productCategory: 'flour',
    qty: 50, unit: 'kg',
    deliveryDeadline: new Date(now + 7 * 86400_000),
    clientName: CLIENT,
    grainVariety: 'ragi',
    clientSku,
    packSizeGrams: 500,
    targetUnits: 100,
    packForm: 'pouch',
    // Batch code + WS-3 label fields already "released" by QM so the coding/photo cards show them.
    batchCode, packingDate, shelfLifeDays,
    expiryDate: new Date(packingDate.getTime() + shelfLifeDays * 86400_000),
    mrp: 199, batchCodeReleasedBy: BY,
    batchCodeReleasedAt: new Date(), batchCodeApproved: true,
    isTest: true,
    createdBy: BY,
  })

  await MaterialBom.findOneAndUpdate(
    { orgId: ORG, productSku: clientSku },
    { $set: { lines: bomLines.map(l => ({ materialId: l.materialId, qty: l.qty, isDefault: true })), updatedBy: BY, isTest: true } },
    { upsert: true },
  )

  await createTasksForJob(job._id.toString(), ORG, 'flour')

  // Advance: everything before the target step → done; the target step itself → ready.
  const tasks = await Task.find({ jobId: job._id })
  const target = tasks.find(t => t.get('taskType') === stageAt)
  const targetSeq = target?.get('sequence') as number
  for (const t of tasks) {
    const seq = t.get('sequence') as number
    if (seq < targetSeq) await Task.findByIdAndUpdate(t._id, { status: 'done', completedAt: new Date() })
    else if (t._id.equals(target!._id)) await Task.findByIdAndUpdate(t._id, { status: 'ready', readyAt: new Date() })
  }
  return job._id
}

async function seed() {
  await connectDB()

  // Self-clean: remove this seed's OWN prior jobs (+ their tasks and leftover flags) so each run
  // starts fresh. Scoped to clientName so unrelated test data is never touched (unlike global purge).
  const priorJobs = await ProductionJob.find({ orgId: ORG, clientName: CLIENT }).select('_id').lean()
  if (priorJobs.length) {
    const ids = priorJobs.map(j => j._id)
    await Task.deleteMany({ orgId: ORG, jobId: { $in: ids } })
    await SystemFlag.deleteMany({ orgId: ORG, type: 'packing_leftover', 'payload.jobId': { $in: ids.map(String) } })
    await ProductionJob.deleteMany({ _id: { $in: ids } })
    console.log(`Cleaned ${ids.length} prior ${CLIENT} job(s).`)
  }

  // Materials (opening stock so deductions are visible; consumable is manual/flag-only).
  const front = await material('Ragi Front Label', 'front_label', { stock: 1000 })
  const back = await material('Ragi Back Label', 'back_label', { stock: 1000 })
  const blank = await material('500g Blank Pouch', 'blank_pouch', { stock: 1000 })
  const printed = await material('Ragi 500g Printed Pouch', 'printed_pouch', { stock: 1000 })
  await material('Sealing Tape', 'consumable', { tracking: 'manual' })

  // Sticker mode: front + back label + blank pouch (labels coded at seq-22, pouch filled at seq-23).
  const stickerJob = await jobAtBatchcode('RAGI-500-STICKER', 'RG-260619-S',
    [{ materialId: front, qty: 1 }, { materialId: back, qty: 1 }, { materialId: blank, qty: 1 }])

  // Printed-pouch mode: the printed pouch is the coded article (no blank pouch — it IS the container).
  const printedJob = await jobAtBatchcode('RAGI-500-PRINTED', 'RG-260619-P',
    [{ materialId: printed, qty: 1 }])

  // Sample-photo approval step (WS-3 #7): parked at Print Sample Pouches so the packer can confirm
  // the released code + label details (Packed / Expiry / MRP) show on the FIRST batch-code step.
  const sampleJob = await jobAtBatchcode('RAGI-500-STICKER', 'RG-260619-X',
    [{ materialId: front, qty: 1 }, { materialId: back, qty: 1 }, { materialId: blank, qty: 1 }],
    'packer_print_sample_pouches')

  console.log('Batch-coding test jobs ready (login as packer@millstory.in → /tasks):')
  console.log(`  STICKER  job ${stickerJob}  (SKU RAGI-500-STICKER, batch RG-260619-S) — at "Batchcode all labels/pouches"`)
  console.log(`  PRINTED  job ${printedJob}  (SKU RAGI-500-PRINTED, batch RG-260619-P) — at "Batchcode all labels/pouches"`)
  console.log(`  SAMPLE   job ${sampleJob}  (batch RG-260619-X) — at "Print Sample Pouches" (first batch-code step)`)
  console.log('Coding cards target = 100 units. All show code + Packed / Expiry / MRP.')
  process.exit(0)
}

seed()
