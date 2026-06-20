import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import ClientSkuMapping from './models/ClientSkuMapping'
import { withSkuShortLabel } from './routes/tasks'

const ORG = 'qa-skulabel'

async function wipe() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG }),
    ClientSkuMapping.deleteMany({ orgId: ORG }),
  ])
}

async function main() {
  await connectDB()
  await wipe()

  // A SKU WITH a curated short label, and one WITHOUT.
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', clientSku: 'SKU-A',
    productLabel: 'Sharbati 1kg Pouch', shortLabel: 'Sharb 1kg' })
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', clientSku: 'SKU-B',
    productLabel: 'Ragi 5kg Pouch' }) // no shortLabel

  const mk = async (clientSku: string) => {
    const job = await ProductionJob.create({ orgId: ORG, product: `Full Name ${clientSku}`, productCategory: 'flour',
      qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', clientSku, createdBy: 'qa' })
    await Task.create({ orgId: ORG, jobId: job._id, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1, status: 'ready' })
  }
  await mk('SKU-A')
  await mk('SKU-B')

  const tasks = await Task.find({ orgId: ORG }).populate('jobId').sort({ sequence: 1 })
  const out = await withSkuShortLabel(ORG, tasks)
  const bySku: Record<string, any> = {}
  for (const t of out) bySku[t.jobId.clientSku] = t.jobId

  assert.equal(bySku['SKU-A'].skuShortLabel, 'Sharb 1kg', 'SKU with shortLabel → attached')
  assert.equal(bySku['SKU-A'].product, 'Full Name SKU-A', 'full product still present alongside')
  assert.equal(bySku['SKU-B'].skuShortLabel, undefined, 'SKU without shortLabel → no field (card falls back to product)')

  await wipe()
  console.log('test-sku-shortlabel: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
