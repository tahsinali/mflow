import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import User from './models/User'
import ConfigAuditLog from './models/ConfigAuditLog'
import { as } from './test/http'

// Self-service password change. The contract worth pinning: no role gate (every role may change
// their own), the target is always the caller's own uid regardless of what the body claims, the
// current password must be proven, and refresh tokens are revoked so another device holding the
// account loses it. See docs/superpowers/specs/2026-08-03-self-service-password-change.md.

// The global setup.ts mock stubs updateUser/revokeRefreshTokens to throw. Override it here with
// recording stubs so the calls themselves are assertable.
const authCalls = { updateUser: [] as Array<[string, { password?: string }]>, revoked: [] as string[] }
vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    verifyIdToken: async (token: string) => JSON.parse(Buffer.from(token, 'base64').toString('utf8')),
    updateUser: async (uid: string, props: { password?: string }) => { authCalls.updateUser.push([uid, props]) },
    revokeRefreshTokens: async (uid: string) => { authCalls.revoked.push(uid) },
    setCustomUserClaims: async () => {},
    createUser: async () => { throw new Error('createUser not stubbed') },
    getUserByEmail: async () => { throw new Error('getUserByEmail not stubbed') },
  }),
}))

// The real verifyPassword talks to Identity Toolkit over the network. Stub the seam, not fetch.
const passwordCheck = vi.hoisted(() => ({ result: true as boolean | Error }))
vi.mock('./services/passwordCheck', () => ({
  PasswordCheckUnavailable: class extends Error {},
  verifyPassword: async () => {
    if (passwordCheck.result instanceof Error) throw passwordCheck.result
    return passwordCheck.result
  },
}))

const ORG = 'org-pwd'
const packer = { roles: ['packer'], orgId: ORG, uid: 'uid-packer' }
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

const mkUser = (over: Record<string, unknown> = {}) =>
  User.create({ orgId: ORG, firebaseUid: 'uid-packer', email: 'packer@millstory.in', displayName: 'Packer', roles: ['packer'], ...over })

beforeAll(async () => { await connectDB() })
beforeEach(() => {
  authCalls.updateUser = []; authCalls.revoked = []
  passwordCheck.result = true
})

describe('PATCH /users/me/password', () => {
  it('changes the password and revokes refresh tokens', async () => {
    await mkUser()
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    expect(res.status).toBe(200)
    expect(authCalls.updateUser).toEqual([['uid-packer', { password: 'brand-new' }]])
    expect(authCalls.revoked).toEqual(['uid-packer'])
  })

  it('has no role gate — a packer may change their own password', async () => {
    await mkUser()
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    expect(res.status).toBe(200)
  })

  it('rejects a wrong current password without touching the account', async () => {
    await mkUser()
    passwordCheck.result = false
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'not-it', newPassword: 'brand-new' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('wrong_password')
    expect(authCalls.updateUser).toEqual([])
    expect(authCalls.revoked).toEqual([])
  })

  it('503s (not wrong_password) when the check itself is unavailable', async () => {
    await mkUser()
    passwordCheck.result = new Error('FIREBASE_WEB_API_KEY is not set')
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('password_check_unavailable')
    expect(authCalls.updateUser).toEqual([])
  })

  it('rejects a new password under 6 characters', async () => {
    await mkUser()
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'short' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('weak_password')
    expect(authCalls.updateUser).toEqual([])
  })

  it('rejects reusing the current password', async () => {
    await mkUser()
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'same-one', newPassword: 'same-one' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('password_unchanged')
    expect(authCalls.updateUser).toEqual([])
  })

  it('rejects a missing or non-string body', async () => {
    await mkUser()
    expect((await as(packer).patch('/api/users/me/password').send({})).body.error).toBe('invalid_input')
    expect((await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 1, newPassword: 'brand-new' })).body.error).toBe('invalid_input')
  })

  it('404s when the caller has no User row', async () => {
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    expect(res.status).toBe(404)
  })

  it('always targets the caller — a body naming another account changes nothing', async () => {
    await mkUser()
    const victim = await User.create({ orgId: ORG, firebaseUid: 'uid-victim', email: 'v@millstory.in', displayName: 'Victim', roles: ['miller'] })
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new', uid: 'uid-victim', id: String(victim._id) })
    expect(res.status).toBe(200)
    expect(authCalls.updateUser).toEqual([['uid-packer', { password: 'brand-new' }]])
    expect(authCalls.revoked).not.toContain('uid-victim')
  })

  it('audits the change without recording any password', async () => {
    const u = await mkUser()
    await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    const log = await ConfigAuditLog.findOne({ scope: 'account_security' }).lean()
    expect(log).toMatchObject({
      orgId: ORG, scope: 'account_security', param: 'password',
      key: String(u._id), changedBy: 'uid-packer', newValue: 'self',
    })
    expect(JSON.stringify(log)).not.toContain('brand-new')
    expect(JSON.stringify(log)).not.toContain('old-one')
  })
})

describe('PATCH /users/:id/password (admin reset)', () => {
  it('still works for a plant_manager and is now audited as admin_reset', async () => {
    const u = await mkUser({ firebaseUid: 'uid-target', email: 't@millstory.in' })
    const res = await as(pm).patch(`/api/users/${u._id}/password`).send({ password: 'reset-pass' })
    expect(res.status).toBe(200)
    expect(authCalls.updateUser).toEqual([['uid-target', { password: 'reset-pass' }]])
    const log = await ConfigAuditLog.findOne({ scope: 'account_security' }).lean()
    expect(log).toMatchObject({ key: String(u._id), changedBy: 'uid-pm', newValue: 'admin_reset' })
    expect(JSON.stringify(log)).not.toContain('reset-pass')
  })

  it('still refuses a non-plant-manager', async () => {
    const u = await mkUser({ firebaseUid: 'uid-target', email: 't@millstory.in' })
    const res = await as(packer).patch(`/api/users/${u._id}/password`).send({ password: 'reset-pass' })
    expect(res.status).toBe(403)
    expect(authCalls.updateUser).toEqual([])
  })

  it("does not resolve '/me/password' as an :id — self-change is not the admin route", async () => {
    await mkUser()
    // A packer hitting /me/password succeeds; if Express matched '/:id/password' with id='me'
    // the plant_manager gate would 403 it instead.
    const res = await as(packer).patch('/api/users/me/password')
      .send({ currentPassword: 'old-one', newPassword: 'brand-new' })
    expect(res.status).toBe(200)
  })
})
