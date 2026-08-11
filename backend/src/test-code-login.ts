import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// This file needs createCustomToken (the global setup.ts mock doesn't stub it). A file-level vi.mock
// is hoisted and overrides the global mock for this file only. verifyIdToken keeps the base64 shape
// so any authed helper still works; createCustomToken returns a deterministic fake we can assert on.
vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    verifyIdToken: async (t: string) => JSON.parse(Buffer.from(t, 'base64').toString('utf8')),
    createCustomToken: async (uid: string, claims?: unknown) => `custom:${uid}:${JSON.stringify(claims ?? {})}`,
  }),
}))

import { connectDB } from './db'
import User from './models/User'
import { hashPin } from './services/pinHash'
import { anon } from './test/http'

const ORG = 'org-code-login'

const seedUser = (over: Record<string, unknown> = {}) =>
  User.create({
    orgId: ORG, firebaseUid: `uid-${Math.floor(Math.random() * 1e9)}`,
    email: `w${Math.floor(Math.random() * 1e9)}@test.local`, displayName: 'Floor Worker',
    roles: ['packer'], loginCode: '3421', pinHash: hashPin('1234'), ...over,
  })

beforeAll(async () => { await connectDB() })

describe('POST /api/auth/code-login', () => {
  beforeEach(async () => { await User.deleteMany({}) })

  it('mints a token for a correct code + PIN', async () => {
    await seedUser()
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(res.status).toBe(200)
    expect(typeof res.body.token).toBe('string')
    expect(res.body.token).toContain('custom:')
  })

  it('embeds roles/orgId claims in the custom token', async () => {
    await seedUser({ roles: ['miller'] })
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(res.status).toBe(200)
    expect(res.body.token).toContain('"orgId":"org-code-login"')
    expect(res.body.token).toContain('"role":"miller"')
  })

  it('rejects a wrong PIN with an opaque 401', async () => {
    await seedUser()
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '9999' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_credentials')
  })

  it('rejects an unknown code with the SAME opaque 401 (no user enumeration)', async () => {
    await seedUser()
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '0000', pin: '1234' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_credentials')
  })

  it('refuses a user with a code but no PIN set', async () => {
    await seedUser({ pinHash: undefined })
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_credentials')
  })

  it('refuses a deactivated user even with the right credentials', async () => {
    await seedUser({ isActive: false })
    const res = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_credentials')
  })

  it('rejects malformed input (short PIN, non-4-digit code) as invalid_credentials', async () => {
    await seedUser()
    const a = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '12' })
    const b = await anon().post('/api/auth/code-login').send({ loginCode: '34', pin: '1234' })
    expect(a.status).toBe(401)
    expect(b.status).toBe(401)
  })

  it('locks the code path after 5 wrong PINs, then blocks even the correct PIN', async () => {
    await seedUser()
    for (let i = 0; i < 4; i++) {
      const r = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '0000' })
      expect(r.status).toBe(401)
    }
    // 5th miss arms the lock and returns 429
    const fifth = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '0000' })
    expect(fifth.status).toBe(429)
    expect(fifth.body.error).toBe('too_many_attempts')
    // now even the correct PIN is blocked while locked
    const correct = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(correct.status).toBe(429)
  })

  it('a successful login clears the failed-attempt counter', async () => {
    await seedUser()
    await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '0000' })
    await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '0000' })
    const ok = await anon().post('/api/auth/code-login').send({ loginCode: '3421', pin: '1234' })
    expect(ok.status).toBe(200)
    const u = await User.findOne({ loginCode: '3421' }).select('+pinHash')
    expect(u?.get('pinFailedAttempts')).toBe(0)
  })
})
