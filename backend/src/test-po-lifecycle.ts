import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { as, makePoDraft, makeJob, makeTask } from './test/http'

// WS-5 #11b — explicit PO lifecycle: Discard a review draft, require a dispatch date before
// creating jobs, and Delete a PO together with its jobs/tasks (guarded when work is already done).

const ORG = 'org-lifecycle'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const tomorrow = () => new Date(Date.now() + 86_400_000)

const aLine = {
  clientSku: 'SKU-LC', description: 'Ragi 1kg', qty: 3, grainVariety: 'ragi',
  productLabel: 'Ragi Flour', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house',
}

beforeAll(async () => {
  await connectDB()
})

describe('PO discard (#11b)', () => {
  it('discards a review draft', async () => {
    const draft = await makePoDraft(ORG, { poNumber: 'LC-D1' })
    const res = await as(pm).post(`/api/po/${draft._id}/discard`)
    expect(res.status).toBe(200)
    expect((await PoDraft.findById(draft._id).lean())!.status).toBe('discarded')
  })

  it('refuses to discard a PO that is no longer in review', async () => {
    const draft = await makePoDraft(ORG, { poNumber: 'LC-D2', status: 'created' })
    const res = await as(pm).post(`/api/po/${draft._id}/discard`)
    expect(res.status).toBe(404)
    expect((await PoDraft.findById(draft._id).lean())!.status).toBe('created')
  })
})


describe('a PO cannot be deleted — only closed (Tahsin 2026-11-13)', () => {
  it('DELETE /api/po/:id no longer exists: the PO, its jobs and its tasks all survive, even with force', async () => {
    const job = await makeJob(ORG)
    await makeTask(ORG, { jobId: job._id, status: 'done' })
    const draft = await makePoDraft(ORG, { poNumber: 'LC-X2', status: 'created', createdJobIds: [job._id] })
    const res = await as(pm).delete(`/api/po/${draft._id}`).send({ force: true })
    expect(res.status).toBe(404)
    expect(await PoDraft.findById(draft._id).lean()).toBeTruthy()
    expect(await ProductionJob.findById(job._id).lean()).toBeTruthy()
    expect(await Task.countDocuments({ jobId: job._id })).toBe(1)
  })

  it('a review draft is not deletable either', async () => {
    const draft = await makePoDraft(ORG, { poNumber: 'LC-X3' })
    expect((await as(pm).delete(`/api/po/${draft._id}`)).status).toBe(404)
    expect(await PoDraft.findById(draft._id).lean()).toBeTruthy()
  })
})
