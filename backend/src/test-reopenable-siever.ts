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
