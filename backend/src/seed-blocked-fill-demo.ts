import 'dotenv/config'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'

// Demo: two ready packer_fill_pouches tasks so you can SEE the new gate live —
//   • "BLOCKED DEMO" SKU has a BOM but ZERO pouch stock → card drops into "Waiting on materials".
//   • "STOCKED DEMO" SKU has 1000 pouches → normal Fully/Partially completion.
// Self-cleaning: re-deletes its own rows (createdBy 'seed-blocked-demo') first. Remove entirely with
// `npx ts-node src/seed-blocked-fill-demo.ts <org> --clean`.

const MARK = 'seed-blocked-demo'

async function purge(orgId: string) {
  const jobs = await ProductionJob.find({ orgId, createdBy: MARK }).select('_id').lean()
  const ids = jobs.map(j => j._id)
  await Promise.all([
    Task.deleteMany({ orgId, jobId: { $in: ids } }),
    ProductionJob.deleteMany({ orgId, createdBy: MARK }),
    MaterialBom.deleteMany({ orgId, updatedBy: MARK }),
    PackingMaterial.deleteMany({ orgId, createdBy: MARK }),
    MaterialLedger.deleteMany({ orgId, createdBy: MARK }),
  ])
}

async function makeFill(orgId: string, sku: string, label: string, pouchStock: number) {
  const pouch = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: `${label} pouch`, tracking: 'derived', createdBy: MARK })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pouch._id, qty: 1, isDefault: true }], updatedBy: MARK })
  if (pouchStock > 0) await MaterialLedger.create({ orgId, materialId: pouch._id, delta: pouchStock, reason: 'stock_in', note: 'demo stock', createdBy: MARK })
  const job = await ProductionJob.create({
    orgId, product: label, productCategory: 'flour', qty: 500, clientName: label, clientSku: sku,
    targetUnits: 500, packSizeGrams: 1000, packForm: 'pouch', deliveryDeadline: new Date(Date.now() + 2 * 864e5), createdBy: MARK,
  })
  await Task.create({ orgId, jobId: job._id, taskType: 'packer_fill_pouches', status: 'ready', roleRequired: 'packer', sequence: 23 })
}

async function main() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  const clean = process.argv.includes('--clean')
  await connectDB()
  await purge(orgId)
  if (clean) { console.log(`Removed blocked-fill demo from "${orgId}".`); process.exit(0) }
  await makeFill(orgId, 'BLOCKED-DEMO-1KG', 'BLOCKED DEMO', 0)      // zero stock → Waiting
  await makeFill(orgId, 'STOCKED-DEMO-1KG', 'STOCKED DEMO', 1000)   // stocked → normal
  console.log(`Seeded blocked-fill demo in "${orgId}": log in as a packer → /tasks.`)
  console.log(`  • "BLOCKED DEMO" → collapsed "Waiting on materials" section.`)
  console.log(`  • "STOCKED DEMO" → normal fill (log units → Fully/Partially Complete).`)
  console.log(`Remove later: npx ts-node src/seed-blocked-fill-demo.ts ${orgId} --clean`)
  process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
