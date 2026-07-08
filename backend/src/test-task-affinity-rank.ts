import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { as, makeJob, makeTask } from './test/http'

// /tasks/my ranks a worker's feed by skill affinity first, then urgency. Skill-mapped task types the
// worker lacks are FILTERED OUT (visibility gate). Pack-cluster: the Pack card is OPEN to all packers
// (not skill-mapped), so it's always visible but carries no affinity boost.
const ORG = 'org-affinity'
const day = (n: number) => new Date(Date.now() + n * 86_400_000)

beforeAll(async () => { await connectDB() })

describe('skill-affinity ranking + visibility in /tasks/my', () => {
  it('ranks a skill-matched task ahead of an earlier-due open task', async () => {
    await User.create({ orgId: ORG, firebaseUid: 'uid-bc', email: 'bc@x.in', displayName: 'BC', roles: ['packer'], skills: ['batch_coding'] as never })
    const job = await makeJob(ORG)
    // Open task (Pack card), due SOONER — visible to all, no affinity.
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'ready', dueDate: day(1) })
    // Skill-matched coding, due LATER.
    await makeTask(ORG, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(9) })

    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-bc' }).get('/api/tasks/my')
    expect(res.status).toBe(200)
    expect(res.body[0].taskType).toBe('packer_code_all_pouches') // affinity wins over earlier due
    expect(res.body[0].rank).toBe(0)
  })

  it('hides skill-gated tasks the packer lacks, but shows the open Pack card', async () => {
    const O = 'org-affinity2'
    const job = await makeJob(O)
    await makeTask(O, { jobId: job._id, taskType: 'packer_code_all_pouches', roleRequired: 'packer', status: 'ready', dueDate: day(1) }) // needs batch_coding → hidden
    const sticker = await makeTask(O, { jobId: job._id, taskType: 'packer_apply_labels', roleRequired: 'packer', status: 'ready', dueDate: day(5) }) // stickering → visible
    const pack = await makeTask(O, { jobId: job._id, taskType: 'packer_box_and_carton', roleRequired: 'packer', status: 'ready', dueDate: day(9) }) // open → visible
    await User.create({ orgId: O, firebaseUid: 'uid-st', email: 'st@x.in', displayName: 'ST', roles: ['packer'], skills: ['stickering'] as never })

    const res = await as({ roles: ['packer'], orgId: O, uid: 'uid-st' }).get('/api/tasks/my')
    expect(res.status).toBe(200)
    const ids = res.body.map((t: any) => t._id)
    expect(ids).toContain(String(sticker._id))
    expect(ids).toContain(String(pack._id))
    expect(res.body.some((t: any) => t.taskType === 'packer_code_all_pouches')).toBe(false) // coding hidden
  })
})
