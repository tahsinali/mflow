import request from 'supertest'
import mongoose from 'mongoose'
import { expect } from 'vitest'
import { createApp } from '../app'
import RawMaterial from '../models/RawMaterial'
import MaterialPO from '../models/MaterialPO'
import PoDraft from '../models/PoDraft'
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import Challan from '../models/Challan'
import User from '../models/User'

// L2 route-contract harness. Drives the real Express app via supertest; identity is injected through
// the global `firebase-admin/auth` mock in setup.ts, so the genuine `requireAuth` + `makeLocals`
// derivation runs. Use this to encode the CLAUDE.md security invariants at the HTTP boundary:
// role gating, multi-tenant isolation, and body field allowlists.

const app = createApp()

export type Identity = { uid?: string; roles: string[]; orgId: string; displayName?: string }

/** A test "token" is just base64(JSON of claims) — decoded by the mocked verifyIdToken. */
export function tokenFor(identity: Identity): string {
  const claims = { uid: identity.uid ?? `u-${identity.roles[0]}`, displayName: '', ...identity }
  return Buffer.from(JSON.stringify(claims)).toString('base64')
}

/** Authenticated request builder: `await as({ roles:['ops_manager'], orgId:'A' }).get('/api/po/list')`. */
export function as(identity: Identity) {
  const header = `Bearer ${tokenFor(identity)}`
  const withAuth = (t: request.Test) => t.set('Authorization', header)
  return {
    get: (url: string) => withAuth(request(app).get(url)),
    post: (url: string) => withAuth(request(app).post(url)),
    put: (url: string) => withAuth(request(app).put(url)),
    patch: (url: string) => withAuth(request(app).patch(url)),
    delete: (url: string) => withAuth(request(app).delete(url)),
  }
}

/** Unauthenticated request (no Authorization header) — for 401 cases. */
export const anon = () => request(app)

/** Assert a response is a denial (never a 2xx), with a body-aware message on failure. */
export function expectDenied(res: request.Response, codes: number[] = [401, 403, 404, 409]) {
  expect(codes, `expected denial ${JSON.stringify(codes)}, got ${res.status}: ${JSON.stringify(res.body)}`)
    .toContain(res.status)
}

// ---- factories: seed cross-org data straight through Mongoose (bypassing routes) ----

let poSeq = 0
const uniquePoNumber = () => `RM-TEST-${Date.now()}-${poSeq++}`

export function makeRawMaterial(orgId: string, overrides: Record<string, unknown> = {}) {
  return RawMaterial.create({
    orgId, name: 'Test Wheat', varietyKey: 'wheat', createdBy: 'seed', ...overrides,
  })
}

export function makeMaterialPo(orgId: string, overrides: Record<string, unknown> = {}) {
  return MaterialPO.create({
    orgId,
    vendorId: new mongoose.Types.ObjectId(),
    kind: 'raw',
    status: 'draft',
    poNumber: uniquePoNumber(),
    createdBy: 'seed',
    lines: [],
    ...overrides,
  })
}

export function makePoDraft(orgId: string, overrides: Record<string, unknown> = {}) {
  return PoDraft.create({
    orgId, clientName: 'Acme', status: 'review', lines: [], createdBy: 'seed', ...overrides,
  })
}

/** Creates the Organization row (slug == orgId per app convention) and resolves to the slug string,
 *  so callers can do `const org = await makeOrg()` and use `org` directly as an orgId. Existing
 *  callers that pass an explicit slug and ignore the return value are unaffected. */
export function makeOrg(slug?: string, overrides: Record<string, unknown> = {}) {
  const s = slug ?? `org-${new mongoose.Types.ObjectId().toString()}`
  return Organization.create({ name: s, slug: s, ...overrides }).then(doc => doc.slug as string)
}

let userSeq = 0
/** A worker in the org. `firebaseUid` is what WorkerWage and AttendanceDay key on, and it is what
 *  the routes return as `userId` — callers almost always want that, not the Mongo _id. */
export function makeUser(orgId: string, overrides: Record<string, unknown> = {}) {
  const n = userSeq++
  return User.create({
    orgId,
    firebaseUid: `uid-${new mongoose.Types.ObjectId().toString()}`,
    email: `worker${n}@test.local`,
    displayName: `Worker ${n}`,
    roles: ['packer'],
    ...overrides,
  })
}

export function makeChallan(orgId: string, overrides: Record<string, unknown> = {}) {
  return Challan.create({
    orgId, clientGstin: '29AAAAA0000A1Z5', createdBy: 'seed', status: 'draft', lines: [], ...overrides,
  })
}

export function makeJob(orgId: string, overrides: Record<string, unknown> = {}) {
  return ProductionJob.create({
    orgId,
    product: 'Ragi Flour',
    productCategory: 'flour',
    qty: 100,
    deliveryDeadline: new Date('2026-07-01'),
    createdBy: 'seed',
    ...overrides,
  })
}

let taskSeq = 0
export function makeTask(orgId: string, overrides: Record<string, unknown> = {}) {
  return Task.create({
    orgId,
    jobId: new mongoose.Types.ObjectId(), // overridden by ...overrides when a caller passes jobId
    taskType: 'generic_step',
    roleRequired: 'miller',
    status: 'ready',
    sequence: taskSeq++,
    ...overrides,
  })
}
