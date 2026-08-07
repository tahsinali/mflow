import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import PackTally from './models/PackTally'
import { as, makeJob, makeTask } from './test/http'

// Pack cluster: the Pack card (packer_box_and_carton) is open to ALL packers — sealing/cartoning skills
// are retired. batch_coding still gates the coding step (visibility). The machine/manual fill split is
// now enforced at COMPLETION: ticking Machine needs machine_fill.
const ORG = 'org-gate'

const mkUser = (uid: string, skills: string[]) =>
  User.create({ orgId: ORG, firebaseUid: uid, email: `${uid}@x.in`, displayName: uid, roles: ['packer'], skills: skills as never })
async function readyTask(taskType: string, extra: Record<string, unknown> = {}) {
  const job = await makeJob(ORG)
  return makeTask(ORG, { jobId: job._id, taskType, roleRequired: 'packer', status: 'ready', ...extra })
}
const packer = (uid: string) => as({ roles: ['packer'], orgId: ORG, uid })

beforeAll(async () => { await connectDB() })

describe('Pack card open to all; machine fill gated at completion', () => {
  it('lets any packer start the Pack card (no skill gate)', async () => {
    await mkUser('uid-anypacker', [])
    const t = await readyTask('packer_box_and_carton')
    const res = await packer('uid-anypacker').post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
  })

  it('still gates the coding step on the batch_coding skill', async () => {
    await mkUser('uid-nocode', [])
    const t = await readyTask('packer_code_all_pouches')
    const res = await packer('uid-nocode').post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('skill_required')
  })

  it('blocks completing the Pack card with Machine ticked without machine_fill', async () => {
    await mkUser('uid-nomachine', [])
    const t = await readyTask('packer_box_and_carton')
    await packer('uid-nomachine').post(`/api/tasks/${t._id}/start`)
    const res = await packer('uid-nomachine').post(`/api/tasks/${t._id}/complete`)
      .send({ completionData: { fillMethod: 'machine', cartonCount: 1 } })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('machine_skill_required')
  })

  it('allows a machine_fill packer to complete a machine-filled Pack card', async () => {
    await mkUser('uid-machine', ['machine_fill'])
    const t = await readyTask('packer_box_and_carton')
    // Recorded output (sealed pouches) so the zero-output gate passes — this test is about the skill gate.
    await PackTally.create({ orgId: ORG, jobId: t.jobId, taskType: 'packer_box_and_carton', count: 10, addedBy: 'uid-machine' })
    await packer('uid-machine').post(`/api/tasks/${t._id}/start`)
    const res = await packer('uid-machine').post(`/api/tasks/${t._id}/complete`)
      .send({ completionData: { fillMethod: 'machine', cartonCount: 1 } })
    expect(res.status).toBe(200)
  })

  it('does NOT gate an unmapped task type (dispatch) for a skill-less packer', async () => {
    await mkUser('uid-dispatch', [])
    const t = await readyTask('dispatcher_dispatch')
    const res = await packer('uid-dispatch').post(`/api/tasks/${t._id}/start`)
    expect(res.status).toBe(200)
  })
})
