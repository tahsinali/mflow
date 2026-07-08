import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import MaterialBom from './models/MaterialBom'
import PackingMaterial from './models/PackingMaterial'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// WS-6 21b: the stickering step (packer_apply_labels) is created for every job EXCEPT printed-pouch
// jobs (detected from the SKU's BOM). W4: fill/seal/carton merged into the terminal Pack card
// (packer_box_and_carton), so the Pack card always depends on coding; on labels only when present.

const ORG = 'org-labels'

async function makeJobWithPouch(clientSku: string, pouchCategory: 'blank_pouch' | 'printed_pouch') {
  const mat = await PackingMaterial.create({ orgId: ORG, name: `${clientSku} pouch`, category: pouchCategory, tracking: 'manual', createdBy: 'seed' })
  await MaterialBom.create({ orgId: ORG, productSku: clientSku, lines: [{ materialId: mat._id, qty: 1 }], updatedBy: 'seed' })
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Ragi Flour 1kg', productCategory: 'flour', qty: 100, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 10 * 86_400_000), grainVariety: 'ragi', clientSku,
    productionMode: 'in_house', packForm: 'pouch', createdBy: 'seed',
  })
  await createTasksForJob(String(job._id), ORG, 'flour')
  return job
}
const taskTypes = async (jobId: string) => (await Task.find({ jobId }).lean()).map(t => t.taskType)

beforeAll(async () => { await connectDB() })

describe('conditional Apply Labels step (#21b)', () => {
  it('includes packer_apply_labels for a blank-pouch job; Pack card depends on it + coding', async () => {
    const job = await makeJobWithPouch('SKU-BLANK', 'blank_pouch')
    expect(await taskTypes(String(job._id))).toContain('packer_apply_labels')
    const labels = await Task.findOne({ jobId: job._id, taskType: 'packer_apply_labels' }).lean()
    const code = await Task.findOne({ jobId: job._id, taskType: 'packer_code_all_pouches' }).lean()
    const pack = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' }).lean()
    const packDeps = (pack!.dependsOn ?? []).map(String)
    expect(packDeps).toContain(String(labels!._id))
    expect(packDeps).toContain(String(code!._id))
  })

  it('omits packer_apply_labels for a printed-pouch job; Pack card depends on coding alone (no moisture gate)', async () => {
    const job = await makeJobWithPouch('SKU-PRINTED', 'printed_pouch')
    expect(await taskTypes(String(job._id))).not.toContain('packer_apply_labels')
    const code = await Task.findOne({ jobId: job._id, taskType: 'packer_code_all_pouches' }).lean()
    const pack = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' }).lean()
    const packDeps = (pack!.dependsOn ?? []).map(String)
    expect(packDeps).toContain(String(code!._id))       // coding dependency preserved
    expect(packDeps).toHaveLength(1)                    // coding only (labels absent; moisture no longer a Pack dep)
  })
})
