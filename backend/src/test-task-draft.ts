import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg, makeJob, makeTask } from './test/http'
import Task from './models/Task'

const siever = (org: string) => ({ roles: ['siever'], orgId: org, uid: 'u-siever' })

describe('PATCH /api/tasks/:id/draft — persist once-per-card entries across reload', () => {
  beforeAll(async () => { await connectDB() })

  it('merges draft completionData on an in-progress task owned by the caller', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { grainVariety: 'ragi' })
    const t = await makeTask(org, {
      jobId: job._id, taskType: 'siever_sieve_run', roleRequired: 'siever',
      status: 'in_progress', assignedTo: 'u-siever',
    })
    const r1 = await as(siever(org)).patch(`/api/tasks/${t._id}/draft`)
      .send({ completionData: { meshGrade: '40', preRunClean: { checks: { a: true } } } })
    expect(r1.status).toBe(200)
    // A second draft merges (doesn't clobber the first key).
    const r2 = await as(siever(org)).patch(`/api/tasks/${t._id}/draft`).send({ completionData: { integrity: 'pass' } })
    expect(r2.status).toBe(200)
    const cd = (await Task.findById(t._id))!.get('completionData')
    expect(cd.meshGrade).toBe('40')
    expect(cd.integrity).toBe('pass')
    expect(cd.preRunClean).toEqual({ checks: { a: true } })
  })

  it('rejects a task not assigned to the caller', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { grainVariety: 'ragi' })
    const t = await makeTask(org, { jobId: job._id, taskType: 'siever_sieve_run', status: 'in_progress', assignedTo: 'someone-else' })
    const r = await as(siever(org)).patch(`/api/tasks/${t._id}/draft`).send({ completionData: { meshGrade: '40' } })
    expect(r.status).toBe(403)
  })

  it('rejects when the task is not in progress', async () => {
    const org = await makeOrg()
    const job = await makeJob(org, { grainVariety: 'ragi' })
    const t = await makeTask(org, { jobId: job._id, taskType: 'siever_sieve_run', status: 'ready', assignedTo: 'u-siever' })
    const r = await as(siever(org)).patch(`/api/tasks/${t._id}/draft`).send({ completionData: { meshGrade: '40' } })
    expect(r.status).toBe(409)
  })
})
