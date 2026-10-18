import { describe, it, beforeAll, expect } from 'vitest'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import { maybeSupersedeParent } from './services/makeup'
import { maybeCompletePoByNumber } from './services/poExpiry'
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

// A superseded parent can't block its PO — but that's now true by construction rather than by a
// filter: maybeCompletePoByNumber measures delivered units against ordered units and never looks at a job's
// status at all. What matters is that the child actually SHIPPED the order.
describe('a superseded parent does not block PO completion', () => {
  it('closes the PO when the makeup child delivered the full ordered quantity', async () => {
    const parent = await makeJob(ORG, { status: 'superseded', poNumber: 'PO-SUP', clientGstin: 'G-SUP', clientSku: 'S1' })
    const child = await makeJob(ORG, { status: 'dispatched', parentJobId: parent._id, poNumber: 'PO-SUP',
      clientGstin: 'G-SUP', clientSku: 'S1', shortfallUnits: 0 })
    const po = await makePoDraft(ORG, {
      poNumber: 'PO-SUP', clientGstin: 'G-SUP', status: 'created', createdJobIds: [parent._id, child._id],
      lines: [{ clientSku: 'S1', qty: 60, unitPrice: 10, gstRate: 5 }],
    })
    await Challan.create({
      orgId: ORG, clientGstin: 'G-SUP', clientName: 'Acme', poNumbers: ['PO-SUP'], status: 'dispatched',
      dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ jobId: child._id, clientSku: 'S1', dispatchedUnits: 60, unitSellPrice: 10 }],
    })
    await maybeCompletePoByNumber(ORG, 'PO-SUP', 'G-SUP')
    expect((await PoDraft.findById(po._id).lean())!.status).toBe('completed')
  })

  it('leaves the PO open when the child shipped less than was ordered', async () => {
    const parent = await makeJob(ORG, { status: 'superseded', poNumber: 'PO-SUP2', clientGstin: 'G-SUP', clientSku: 'S1' })
    const child = await makeJob(ORG, { status: 'dispatched', parentJobId: parent._id, poNumber: 'PO-SUP2',
      clientGstin: 'G-SUP', clientSku: 'S1', shortfallUnits: 0 })
    const po = await makePoDraft(ORG, {
      poNumber: 'PO-SUP2', clientGstin: 'G-SUP', status: 'created', createdJobIds: [parent._id, child._id],
      lines: [{ clientSku: 'S1', qty: 60, unitPrice: 10, gstRate: 5 }],
    })
    await Challan.create({
      orgId: ORG, clientGstin: 'G-SUP', clientName: 'Acme', poNumbers: ['PO-SUP2'], status: 'dispatched',
      dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ jobId: child._id, clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 10 }],
    })
    await maybeCompletePoByNumber(ORG, 'PO-SUP2', 'G-SUP')
    expect((await PoDraft.findById(po._id).lean())!.status).toBe('created')
  })
})
