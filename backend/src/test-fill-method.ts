import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// WS-6 21b stamped fillMethod (machine/manual) on the standalone fill task to route fill specialists.
// W4 merged fill + seal + carton into the terminal Pack card (packer_box_and_carton, cartoning-gated),
// so new-graph jobs have NO fill task and no fillMethod — the machine/manual split is retired for new
// jobs (in-flight jobs created before the merge keep their stamped fill task + handler).
const ORG = 'org-fillmethod'

async function makeJob(grainVariety: string) {
  const job = await ProductionJob.create({
    orgId: ORG, product: `${grainVariety} 1kg`, productCategory: 'flour', qty: 50, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 10 * 86_400_000), grainVariety, productionMode: 'in_house',
    packForm: 'pouch', createdBy: 'seed',
  })
  await createTasksForJob(String(job._id), ORG, 'flour')
  return job
}

beforeAll(async () => { await connectDB() })

describe('W4: fill/seal merged — no standalone fill task on new jobs', () => {
  it('creates no packer_fill_pouches task even for a machine-filled product (fill folded into the Pack card)', async () => {
    await ProductConfig.create({ orgId: ORG, productKey: 'sharbati', kgPerDrum: 70, machineFilled: true, updatedBy: 'seed' })
    const job = await makeJob('sharbati')
    expect(await Task.findOne({ jobId: job._id, taskType: 'packer_fill_pouches' }).lean()).toBeNull()
    const pack = await Task.findOne({ jobId: job._id, taskType: 'packer_box_and_carton' }).lean()
    expect(pack).not.toBeNull()
    expect(pack!.fillMethod).toBeUndefined() // machine/manual split retired on the merged card
  })
})
