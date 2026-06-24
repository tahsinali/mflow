import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

// WS-6 21b: the fill task is stamped with fillMethod from the product's machineFilled config, so
// machine-fill / manual-fill specialists can be routed to the right fills.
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
const fillMethod = async (jobId: string) =>
  (await Task.findOne({ jobId, taskType: 'packer_fill_pouches' }).lean())!.fillMethod

beforeAll(async () => { await connectDB() })

describe('fill method stamping (#21b)', () => {
  it('stamps machine when the product is configured machine-filled', async () => {
    await ProductConfig.create({ orgId: ORG, productKey: 'sharbati', kgPerDrum: 70, machineFilled: true, updatedBy: 'seed' })
    const job = await makeJob('sharbati')
    expect(await fillMethod(String(job._id))).toBe('machine')
  })

  it('defaults to manual when no config / not machine-filled', async () => {
    const job = await makeJob('ragi') // no ProductConfig
    expect(await fillMethod(String(job._id))).toBe('manual')
    await ProductConfig.create({ orgId: ORG, productKey: 'bajra', kgPerDrum: 70, machineFilled: false, updatedBy: 'seed' })
    const job2 = await makeJob('bajra')
    expect(await fillMethod(String(job2._id))).toBe('manual')
  })
})
