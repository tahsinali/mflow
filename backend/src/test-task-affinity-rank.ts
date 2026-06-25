import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { as, makeJob, makeTask } from './test/http'

// /tasks/my ranks a worker's feed by skill affinity first, then urgency. Skill-mapped task types the
// worker lacks the skill for are now FILTERED OUT entirely (visibility gate), so affinity ranking only
// orders the tasks that remain — a machine-fill specialist sees the machine fill on top.
const ORG = 'org-affinity'
const day = (n: number) => new Date(Date.now() + n * 86_400_000)

beforeAll(async () => { await connectDB() })

describe('skill-affinity ranking in /tasks/my (#21b)', () => {
  it('ranks the skill-matched task ahead of an earlier-due non-matching one', async () => {
    await User.create({ orgId: ORG, firebaseUid: 'uid-mf', email: 'mf@x.in', displayName: 'MF', roles: ['packer'], skills: ['machine_fill'] as never })
    const job = await makeJob(ORG)
    // Non-matching task, due SOONER
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(1) })
    // Skill-matched machine fill, due LATER
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(9), fillMethod: 'machine' })

    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-mf' }).get('/api/tasks/my')
    expect(res.status).toBe(200)
    expect(res.body[0].taskType).toBe('packer_fill_pouches') // affinity wins over earlier due
    expect(res.body[0].rank).toBe(0)
  })

  it('a manual-fill specialist sees only the manual fill — machine fill and coding are hidden', async () => {
    const job = await makeJob('org-affinity2')
    await makeTask('org-affinity2', { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(1) })
    await makeTask('org-affinity2', { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(9), fillMethod: 'machine' })
    const mine = await makeTask('org-affinity2', { jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(5), fillMethod: 'manual' })
    await User.create({ orgId: 'org-affinity2', firebaseUid: 'uid-man2', email: 'm2@x.in', displayName: 'M2', roles: ['packer'], skills: ['manual_fill'] as never })

    const res = await as({ roles: ['packer'], orgId: 'org-affinity2', uid: 'uid-man2' }).get('/api/tasks/my')
    expect(res.status).toBe(200)
    // The coding task and the machine fill are filtered out (no matching skill); only the manual fill remains.
    expect(res.body.map((t: any) => t._id)).toEqual([String(mine._id)])
    expect(res.body[0].taskType).toBe('packer_fill_pouches')
  })
})
