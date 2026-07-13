import { describe, it, beforeAll, expect } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import PoDraft from './models/PoDraft'
import { maybeSupersedeParent } from './services/makeup'
import { maybeCompletePo } from './services/poExpiry'
import { makeJob, makeTask, makePoDraft } from './test/http'

const ORG = 'org-supersede'
beforeAll(async () => { await connectDB() })

describe('maybeSupersedeParent', () => {
  it('supersedes a short parent that has a makeup child and no open tasks', async () => {
    const parent = await makeJob(ORG, { status: 'in_progress' })
    await makeJob(ORG, { parentJobId: parent._id }) // the makeup child
    await makeTask(ORG, { jobId: parent._id, status: 'done' })
    const changed = await maybeSupersedeParent(ORG, parent._id)
    expect(changed).toBe(true)
    expect((await ProductionJob.findById(parent._id).lean())!.status).toBe('superseded')
  })

  it('does NOT supersede while the parent still has an open task', async () => {
    const parent = await makeJob(ORG, { status: 'in_progress' })
    await makeJob(ORG, { parentJobId: parent._id })
    await makeTask(ORG, { jobId: parent._id, status: 'ready' })
    expect(await maybeSupersedeParent(ORG, parent._id)).toBe(false)
    expect((await ProductionJob.findById(parent._id).lean())!.status).toBe('in_progress')
  })

  it('does NOT supersede a job with no makeup child', async () => {
    const job = await makeJob(ORG, { status: 'in_progress' })
    await makeTask(ORG, { jobId: job._id, status: 'done' })
    expect(await maybeSupersedeParent(ORG, job._id)).toBe(false)
  })
})

describe('maybeCompletePo excludes superseded jobs', () => {
  it('completes a PO whose only non-dispatched job is superseded', async () => {
    const parent = await makeJob(ORG, { status: 'superseded', poNumber: 'PO-SUP' })
    const child = await makeJob(ORG, { status: 'dispatched', parentJobId: parent._id, poNumber: 'PO-SUP', shortfallUnits: 0 })
    const po = await makePoDraft(ORG, {
      poNumber: 'PO-SUP', status: 'created',
      createdJobIds: [parent._id, child._id], lines: [], sourcePos: [],
    })
    await maybeCompletePo(ORG, String(child._id))
    expect((await PoDraft.findById(po._id).lean())!.status).toBe('completed')
  })
})
