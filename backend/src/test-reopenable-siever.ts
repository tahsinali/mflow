import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg, makeJob } from './test/http'
import Task from './models/Task'

// Only the Sieve Run is reopenable among the siever sequence — not the terminal post-run clean (which
// used to surface as a stray reopen and land a "reopen the run" click on the clean instead).
const siever = (org: string) => ({ roles: ['siever'], orgId: org })

async function doneTask(orgId: string, jobId: any, taskType: string) {
  return Task.create({
    orgId, jobId, taskType, roleRequired: 'siever', sequence: 13, status: 'done',
    assignedTo: 'u-siever', assignedToName: 'Siever', completedAt: new Date(),
  })
}

describe('GET /api/tasks/reopenable — siever sequence', () => {
  beforeAll(async () => { await connectDB() })

  it('surfaces the Sieve Run but not the terminal Post-Run Clean', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { status: 'in_progress', grainVariety: 'ragi' })
    const run = await doneTask(org, job._id, 'siever_sieve_run')
    const clean = await doneTask(org, job._id, 'siever_clean_sieve_post_run')

    const res = await as(siever(org)).get('/api/tasks/reopenable')
    expect(res.status).toBe(200)
    const ids = (res.body as any[]).map(t => String(t._id))
    expect(ids).toContain(String(run._id))          // run is reopenable
    expect(ids).not.toContain(String(clean._id))    // terminal clean is not
  })
})

// Completed section is scoped to OPEN POs (job not yet shipped) AND tasks finished THIS week.
const packer = (org: string) => ({ roles: ['packer'], orgId: org })
const donePack = (orgId: string, jobId: any, completedAt: Date) =>
  Task.create({ orgId, jobId, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'done', assignedTo: 'u-packer', completedAt })

describe('GET /api/tasks/reopenable — open-PO + this-week scope', () => {
  beforeAll(async () => { await connectDB() })

  it("keeps a completed job's terminal Pack card (PO open), drops a dispatched job's (PO closed)", async () => {
    const org = await makeOrg()
    const openJob = await makeJob(org, { status: 'completed', grainVariety: 'ragi' })
    const shippedJob = await makeJob(org, { status: 'dispatched', grainVariety: 'ragi' })
    const openCard = await donePack(org, openJob._id, new Date())
    const shippedCard = await donePack(org, shippedJob._id, new Date())

    const res = await as(packer(org)).get('/api/tasks/reopenable')
    const ids = (res.body as any[]).map(t => String(t._id))
    expect(ids).toContain(String(openCard._id))         // completed → PO open → shown
    expect(ids).not.toContain(String(shippedCard._id))  // dispatched → PO closed → hidden
  })

  it('excludes tasks completed before this week', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { status: 'completed', grainVariety: 'ragi' })
    const oldCard = await donePack(org, job._id, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)) // last week
    const newCard = await donePack(org, job._id, new Date())

    const res = await as(packer(org)).get('/api/tasks/reopenable')
    const ids = (res.body as any[]).map(t => String(t._id))
    expect(ids).toContain(String(newCard._id))      // this week → shown
    expect(ids).not.toContain(String(oldCard._id))  // before this week → hidden
  })
})
