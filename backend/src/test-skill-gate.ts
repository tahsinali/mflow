import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import Task from './models/Task'
import { as, makeJob, makeTask } from './test/http'

// Skill gate: EVERY skill-mapped packer task type is hard-gated — a packer can only start one WITH
// the matching skill (the server mirror of the /my visibility filter). Task types with no skill
// mapping (dispatch etc.) are unaffected. (Skills live in Mongo; the start handler looks them up.)
const ORG = 'org-gate'

const mkUser = (uid: string, skills: string[]) =>
  User.create({ orgId: ORG, firebaseUid: uid, email: `${uid}@x.in`, displayName: uid, roles: ['packer'], skills: skills as never })
async function readyTask(taskType: string, extra: Record<string, unknown> = {}) {
  const job = await makeJob(ORG)
  return makeTask(ORG, { jobId: job._id, taskType, roleRequired: 'packer', status: 'ready', ...extra })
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

  it('blocks a skill-less packer from starting a batch-coding task (now gated)', async () => {
    await mkUser('uid-nocode', [])
    const t = await readyTask('packer_code_all_pouches')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-nocode' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('skill_required')
    expect((await Task.findById(t._id).lean())!.status).toBe('ready') // untouched
  })

  it('allows a manual-fill packer to start a manual fill, but blocks a machine fill', async () => {
    await mkUser('uid-manualfill', ['manual_fill'])
    const ok = await readyTask('packer_fill_pouches', { fillMethod: 'manual' })
    const okRes = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-manualfill' }).post(`/api/tasks/${ok._id}/start`)
    expect(okRes.status).toBe(200)
    const blocked = await readyTask('packer_fill_pouches', { fillMethod: 'machine' })
    const blockedRes = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-manualfill' }).post(`/api/tasks/${blocked._id}/start`)
    expect(blockedRes.status).toBe(403)
    expect(blockedRes.body.error).toBe('skill_required')
  })

  it('does NOT gate an unmapped task type (dispatch) for a skill-less packer', async () => {
    await mkUser('uid-dispatch', [])
    const t = await readyTask('dispatcher_dispatch')
    const res = await as({ roles: ['packer'], orgId: ORG, uid: 'uid-dispatch' }).post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
  })
})
