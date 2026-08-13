import { afterAll, afterEach, beforeAll, inject, vi } from 'vitest'
import mongoose from 'mongoose'

// L2 route-contract seam (global). `requireAuth` is attached per-route across every router, so the
// single place to inject identity without real Firebase is `firebase-admin/auth`'s `verifyIdToken`.
// A test "token" is just base64(JSON of claims); the REAL `requireAuth` + `makeLocals` then run on it,
// so the claims→res.locals.orgId derivation (where tenant identity originates) stays under test.
// Write-side admin/user methods are stubbed to throw — no contract test should hit them unmocked.
vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    verifyIdToken: async (token: string) => {
      try {
        return JSON.parse(Buffer.from(token, 'base64').toString('utf8'))
      } catch {
        throw new Error('invalid test token')
      }
    },
    createUser: async () => { throw new Error('firebase-admin/auth mocked: createUser not stubbed') },
    updateUser: async () => { throw new Error('firebase-admin/auth mocked: updateUser not stubbed') },
    getUserByEmail: async () => { throw new Error('firebase-admin/auth mocked: getUserByEmail not stubbed') },
    setCustomUserClaims: async () => { throw new Error('firebase-admin/auth mocked: setCustomUserClaims not stubbed') },
    revokeRefreshTokens: async () => { throw new Error('firebase-admin/auth mocked: revokeRefreshTokens not stubbed') },
  }),
}))

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  // Point mongoose at the ONE shared mongod started in globalSetup (URI passed via provide/inject).
  // No per-file server boot here — that per-file boot was the suite's dominant cost.
  process.env.MONGODB_URI = inject('mongoUri') // mongodb://127.0.0.1:.../...
})

afterEach(async () => {
  // Only wipe collections when mongoose is actually connected (DB-integration tests).
  // Pure-function tests never call connectDB(), so readyState is 0 — skip cleanup.
  if (mongoose.connection.readyState !== 1) return
  const { collections } = mongoose.connection
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({})
  }
})

afterAll(async () => {
  // Disconnect this file's mongoose client; the shared mongod is stopped once in globalSetup teardown.
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect()
  }
})
