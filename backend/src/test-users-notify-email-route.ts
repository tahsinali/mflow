import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import { resolveRoleRecipients } from './services/email'
import { as } from './test/http'

// Per-user notification email: plant_manager sets the real reachable inbox (Mongo-only; never touches
// the Firebase login identity), and role-based escalations resolve to it with a fallback to the login.
const ORG = 'org-notify'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }
const miller = { roles: ['miller'], orgId: ORG, uid: 'uid-miller' }

const mkUser = (over: Record<string, unknown> = {}) =>
  User.create({ orgId: ORG, firebaseUid: `fb-${Math.round(performance.now() * 1000)}`, email: 'w@x.in', displayName: 'Worker', roles: ['packer'], ...over })

beforeAll(async () => { await connectDB() })

describe('PATCH /users/:id/notify-email', () => {
  it('sets a valid notification email (lower-cased, trimmed)', async () => {
    const u = await mkUser()
    const res = await as(pm).patch(`/api/users/${u._id}/notify-email`).send({ notifyEmail: '  Real.Person@Mill.IN ' })
    expect(res.status).toBe(200)
    expect((await User.findById(u._id).lean())!.notifyEmail).toBe('real.person@mill.in')
  })

  it('clears with an empty string (falls back to login email)', async () => {
    const u = await mkUser({ notifyEmail: 'x@y.in' })
    const res = await as(pm).patch(`/api/users/${u._id}/notify-email`).send({ notifyEmail: '' })
    expect(res.status).toBe(200)
    expect((await User.findById(u._id).lean())!.notifyEmail).toBe('')
  })

  it('rejects a malformed email', async () => {
    const u = await mkUser()
    const res = await as(pm).patch(`/api/users/${u._id}/notify-email`).send({ notifyEmail: 'not-an-email' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_email')
  })

  it('404s an unknown user and 403s a non-plant-manager', async () => {
    const u = await mkUser()
    expect((await as(pm).patch('/api/users/aaaaaaaaaaaaaaaaaaaaaaaa/notify-email').send({ notifyEmail: 'a@b.in' })).status).toBe(404)
    expect((await as(miller).patch(`/api/users/${u._id}/notify-email`).send({ notifyEmail: 'a@b.in' })).status).toBe(403)
  })

  it('exposes notifyEmail in GET /users', async () => {
    await mkUser({ notifyEmail: 'listed@mill.in' })
    const res = await as(pm).get('/api/users')
    expect(res.status).toBe(200)
    expect(res.body.some((u: { notifyEmail: string }) => u.notifyEmail === 'listed@mill.in')).toBe(true)
  })
})

describe('resolveRoleRecipients', () => {
  const RORG = 'org-recip'
  const mk = (over: Record<string, unknown>) =>
    User.create({ orgId: RORG, firebaseUid: `fbr-${Math.round(performance.now() * 1000)}-${Math.random()}`, email: 'login@x.in', displayName: 'P', roles: ['packer'], ...over })

  it('prefers notifyEmail, falls back to login email, filters by role + active', async () => {
    await mk({ roles: ['plant_manager'], email: 'pm-login@x.in', notifyEmail: 'pm-real@x.in' })
    await mk({ roles: ['ops_manager'], email: 'ops-login@x.in' })                       // no notifyEmail → login
    await mk({ roles: ['ops_manager'], email: 'inactive@x.in', isActive: false })       // excluded
    await mk({ roles: ['miller'], email: 'miller@x.in', notifyEmail: 'miller-real@x.in' }) // wrong role → excluded

    const to = await resolveRoleRecipients(RORG, ['plant_manager', 'ops_manager'])
    expect(to.sort()).toEqual(['ops-login@x.in', 'pm-real@x.in'])
  })

  it('returns nothing for an empty role list', async () => {
    expect(await resolveRoleRecipients(RORG, [])).toEqual([])
  })
})
