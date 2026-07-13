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

// Completed section shows a worker's steps from the last 15 days, INCLUDING jobs whose PO has since
// shipped/closed (view-only) — the weekly + open-PO-only scope was relaxed.
const packer = (org: string) => ({ roles: ['packer'], orgId: org })
const donePack = (orgId: string, jobId: any, completedAt: Date) =>
  Task.create({ orgId, jobId, taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 23, status: 'done', assignedTo: 'u-packer', completedAt })

describe('GET /api/tasks/reopenable — 15-day window, includes shipped/closed jobs', () => {
  beforeAll(async () => { await connectDB() })

  it("keeps a dispatched (closed-PO) job's card too, view-only", async () => {
    const org = await makeOrg()
    const openJob = await makeJob(org, { status: 'completed', grainVariety: 'ragi' })
    const shippedJob = await makeJob(org, { status: 'dispatched', grainVariety: 'ragi' })
    const openCard = await donePack(org, openJob._id, new Date())
    const shippedCard = await donePack(org, shippedJob._id, new Date())

    const res = await as(packer(org)).get('/api/tasks/reopenable')
    const body = res.body as any[]
    const ids = body.map(t => String(t._id))
    expect(ids).toContain(String(openCard._id))       // completed → shown
    expect(ids).toContain(String(shippedCard._id))    // dispatched → now shown too
    expect(body.find(t => String(t._id) === String(shippedCard._id))?.canReopen).toBe(false) // but not reopenable
  })

  it('includes last week (within 15 days) but excludes older than 15 days', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { status: 'completed', grainVariety: 'ragi' })
    const lastWeek = await donePack(org, job._id, new Date(Date.now() - 8 * 864e5))  // 8 days ago → within window
    const old = await donePack(org, job._id, new Date(Date.now() - 20 * 864e5))       // 20 days ago → outside
    const fresh = await donePack(org, job._id, new Date())

    const res = await as(packer(org)).get('/api/tasks/reopenable')
    const ids = (res.body as any[]).map(t => String(t._id))
    expect(ids).toContain(String(fresh._id))
    expect(ids).toContain(String(lastWeek._id))   // 8 days ago → now shown (was hidden by weekly reset)
    expect(ids).not.toContain(String(old._id))    // 20 days ago → outside 15-day window
  })
})
