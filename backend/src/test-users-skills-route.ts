import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { as } from './test/http'

// WS-6 21a route contract: a plant_manager sets a user's skills (Mongo-only; never touches claims).
const ORG = 'org-skills'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const miller = { roles: ['miller'], orgId: ORG, uid: 'uid-miller' }

const mkUser = (over: Record<string, unknown> = {}) =>
  User.create({ orgId: ORG, firebaseUid: `fb-${Math.round(performance.now() * 1000)}`, email: 'w@x.in', displayName: 'Worker', roles: ['packer'], ...over })

beforeAll(async () => { await connectDB() })

describe('PATCH /users/:id/skills (#21a)', () => {
  it('sets a valid skill set', async () => {
    const u = await mkUser()
    const res = await as(pm).patch(`/api/users/${u._id}/skills`).send({ skills: ['manual_fill', 'machine_fill'] })
    expect(res.status).toBe(200)
    expect((await User.findById(u._id).lean())!.skills).toEqual(['manual_fill', 'machine_fill'])
  })

  it('allows clearing skills to empty', async () => {
    const u = await mkUser({ skills: ['batch_coding'] })
    const res = await as(pm).patch(`/api/users/${u._id}/skills`).send({ skills: [] })
    expect(res.status).toBe(200)
    expect((await User.findById(u._id).lean())!.skills).toEqual([])
  })

  it('rejects an unknown skill', async () => {
    const u = await mkUser()
    expect((await as(pm).patch(`/api/users/${u._id}/skills`).send({ skills: ['flying'] })).body.error).toBe('invalid_skills')
  })

  it('404s an unknown user and 403s a non-plant-manager', async () => {
    const u = await mkUser()
    expect((await as(pm).patch('/api/users/aaaaaaaaaaaaaaaaaaaaaaaa/skills').send({ skills: [] })).status).toBe(404)
    expect((await as(miller).patch(`/api/users/${u._id}/skills`).send({ skills: ['manual_fill'] })).status).toBe(403)
  })

  it('lists skills in GET /users', async () => {
    await mkUser({ skills: ['stickering'] })
    const res = await as(pm).get('/api/users')
    expect(res.status).toBe(200)
    expect(res.body.some((u: { skills: string[] }) => u.skills?.includes('stickering'))).toBe(true)
  })
})
