import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import Task from './models/Task'
import { as, makeJob, makeTask } from './test/http'

// WS-6 21b: sealing & cartoning are hard-gated — a packer can only start them WITH the matching skill.
// Non-gated packer tasks are unaffected. (Skills live in Mongo; the start handler looks them up.)
const ORG = 'org-gate'

const mkUser = (uid: string, skills: string[]) =>
  User.create({ orgId: ORG, firebaseUid: uid, email: `${uid}@x.in`, displayName: uid, roles: ['packer'], skills: skills as never })
async function readyTask(taskType: string) {
  const job = await makeJob(ORG)
  return makeTask(ORG, { jobId: job._id, taskType, roleRequired: 'packer', status: 'ready' })
}

beforeAll(async () => { await connectDB() })

describe('skill gate on sealing/cartoning (#21b)', () => {
  it('blocks a packer WITHOUT the sealing skill from starting a seal task', async () => {
    await mkUser('uid-noseal', [])
    const t = await readyTask('packer_seal_pouches')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-noseal' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('skill_required')
    expect((await Task.findById(t._id).lean())!.status).toBe('ready') // untouched
  })

  it('allows a packer WITH the sealing skill to start a seal task', async () => {
    await mkUser('uid-sealer', ['sealing'])
    const t = await readyTask('packer_seal_pouches')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-sealer' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
    expect((await Task.findById(t._id).lean())!.status).toBe('in_progress')
  })

  it('blocks cartoning without the cartoning skill', async () => {
    await mkUser('uid-nocarton', ['sealing']) // has sealing but not cartoning
    const t = await readyTask('packer_box_and_carton')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-nocarton' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('skill_required')
  })

  it('does NOT gate a non-gated packer task (fill) for a skill-less packer', async () => {
    await mkUser('uid-plain', [])
    const t = await readyTask('packer_fill_pouches')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-plain' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
  })
})
