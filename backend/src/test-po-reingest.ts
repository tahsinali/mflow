import { beforeAll, describe, expect, it, vi } from 'vitest'

// Mock the Claude PDF parser so we can drive the real /po/upload route deterministically.
vi.mock('./services/poParse', () => ({
  parsePoPdf: vi.fn(async () => ({
    poNumber: 'RE-1', clientName: 'VerifyCo', clientGstin: '29AAAAA0000A1Z5',
    lines: [{ clientSku: 'RE-SKU', description: 'Ragi 1kg', qty: 2, unitPrice: 50, hsn: '1101', gstRate: 5 }],
  })),
}))

import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { as, makePoDraft, makeJob, makeTask } from './test/http'

// WS-5 #11c — re-ingesting a PO that already created jobs OVERWRITES it: without force it's blocked
// (so the UI can warn), with force the old jobs/tasks are erased and the draft is replaced in place —
// never duplicated.

const ORG = 'org-reingest'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => {
  await connectDB()
})

async function seedCreatedPo() {
  const job = await makeJob(ORG, { poNumber: 'RE-1' })
  await makeTask(ORG, { jobId: job._id, status: 'done' })
  const draft = await makePoDraft(ORG, { poNumber: 'RE-1', status: 'created', createdJobIds: [job._id] })
  return { job, draft }
}

describe('PO re-ingest (#11c)', () => {
  it('blocks a re-ingest of an already-created PO when not forced', async () => {
    await seedCreatedPo()
    const res = await as(pm).post('/api/po/upload').send({ dataBase64: 'cmVpbmdlc3Q=' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('po_already_created')
    expect(res.body.poNumber).toBe('RE-1')
  })

  it('overwrites on force: erases old jobs/tasks, replaces the draft, no duplicates', async () => {
    const { job, draft } = await seedCreatedPo()
    const res = await as(pm).post('/api/po/upload').send({ dataBase64: 'cmVpbmdlc3Q=', force: true })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('review')          // back to review for re-entry
    expect(res.body.poNumber).toBe('RE-1')

    // old production is gone
    expect(await ProductionJob.findById(job._id).lean()).toBeNull()
    expect(await Task.countDocuments({ jobId: job._id })).toBe(0)

    // exactly one draft for this PO (old replaced, not duplicated), and it has no jobs linked
    const drafts = await PoDraft.find({ orgId: ORG, poNumber: 'RE-1' }).lean()
    expect(drafts).toHaveLength(1)
    expect(String(drafts[0]._id)).not.toBe(String(draft._id)) // replaced
    expect(drafts[0].createdJobIds ?? []).toHaveLength(0)
  })
})
