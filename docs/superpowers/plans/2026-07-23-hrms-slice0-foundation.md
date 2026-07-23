# HRMS Slice 0 — Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the HRMS scaffold — a money-trusted `hr` role, employee profile fields, org HR config, shift templates, and the nav shell — with no attendance/leave/payroll behavior yet.

**Architecture:** Mirror the existing `accountant` role wiring (commit `db8650e`) for `hr`. Add HR data as new org-scoped models (`HrConfig`, `ShiftTemplate`) plus fields on `User`. Expose one new `/api/hr` router (HR/PM-gated). Reuse `Organization.settings` for the calendar (weekly-off/holidays/grace) — do NOT duplicate it. Frontend gets a `People` nav section, a `My HR` self-service shell, and Setup config screens.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Firebase Admin v14 (modular imports); Vitest + supertest + mongodb-memory-server (L2 route-contract tests, files named `src/test-*.ts`); React 19 + Vite + Tailwind v4; frontend verified with `npm run build`.

## Global Constraints

- `orgId` always from `res.locals.orgId` (token claim) — NEVER from `req.body`.
- `createdBy`/`uploadedBy` always from `res.locals.uid`.
- Explicit field allowlists on every `create`/update — no `...req.body` spreads.
- Error details logged server-side only; opaque codes to client (e.g. `shift_create_failed`).
- Firebase Admin imports modular: `import { getAuth } from 'firebase-admin/auth'`.
- Backend: `npx tsc --noEmit` clean before each commit. Frontend: `npm run build` (`tsc -b && vite build`) — NOT `tsc --noEmit`.
- HR models are config/master data → `isTest: false`; never touched by "Purge test data". Scope all queries by `orgId`.
- Test files must match glob `src/**/test-*.ts`. Run backend tests from `backend/`: `npm test`.
- Commit messages end with the two trailers used across this repo (Co-Authored-By + Claude-Session).

---

### Task 1: Add the `hr` role end-to-end + seed account

**Files:**
- Modify: `backend/src/services/roles.ts` (ROLES, ROLE_PRIORITY)
- Modify: `backend/src/middleware/auth.ts` (hasMoneyAccess)
- Modify: `backend/src/models/User.ts` (roles enum)
- Modify: `frontend/src/auth/AuthContext.tsx` (Role union)
- Modify: `frontend/src/auth/roles.ts` (ROLE_PRIORITY)
- Modify: `frontend/src/nav/navItems.ts` (ALL_ROLES)
- Modify: `frontend/src/nav/roleLanding.ts` (ROLE_LANDING — exhaustive `Record<Role,string>`, MUST add `hr` or the build fails)
- Create: `backend/src/seed-hr.ts`
- Test: `backend/src/test-hr-role.ts`

**Interfaces:**
- Consumes: `hasRole(res, role)`, `hasMoneyAccess(res)` from `middleware/auth.ts`; `ROLES`, `ROLE_PRIORITY`, `primaryRole` from `services/roles.ts`.
- Produces: `'hr'` as a valid role everywhere; `hasMoneyAccess` returns `true` for an `hr` identity. Later tasks assume `hr` is accepted by `User.roles` and gates.

- [ ] **Step 1: Write the failing test** — `backend/src/test-hr-role.ts`

```ts
import { afterAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { ROLES, ROLE_PRIORITY, primaryRole } from './services/roles'
import User from './models/User'
import { connectDB } from './db'
import { as } from './test/http'

describe('hr role foundation', () => {
  it('hr is a known role, in priority, and resolvable', () => {
    expect(ROLES).toContain('hr')
    expect(ROLE_PRIORITY).toContain('hr')
    expect(primaryRole(['hr'])).toBe('hr')
  })

  it('User model enum accepts hr', () => {
    const enumValues = (User.schema.path('roles') as any).options.enum as string[]
    expect(enumValues).toContain('hr')
  })

  it('hr has money access (reaches an accounts money route, not 403)', async () => {
    await connectDB()
    const res = await as({ roles: ['hr'], orgId: 'org-hr-money' }).get('/api/accounts/cashflow')
    expect(res.status).not.toBe(403)
  })
})

afterAll(async () => { if (mongoose.connection.readyState !== 0) await mongoose.disconnect() })
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd backend && npx vitest run src/test-hr-role.ts`
Expected: FAIL — `ROLES` does not contain `'hr'`; accounts route returns 403.

- [ ] **Step 3: Add `hr` to the backend role lists** — `backend/src/services/roles.ts`

Add `'hr'` right after `'accountant'` in BOTH arrays:

```ts
export const ROLES = [
  'plant_manager', 'ops_manager', 'accountant', 'hr', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
] as const

export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'accountant', 'hr', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
]
```

- [ ] **Step 4: Extend `hasMoneyAccess`** — `backend/src/middleware/auth.ts`

```ts
export const hasMoneyAccess = (res: Response): boolean =>
  hasRole(res, 'plant_manager') || hasRole(res, 'accountant') || hasRole(res, 'hr')
```

- [ ] **Step 5: Add `hr` to the `User` roles enum** — `backend/src/models/User.ts`

```ts
  roles: {
    type: [String],
    enum: ['plant_manager','ops_manager','accountant','hr','analyst','quality_manager','supervisor',
           'inventory_manager','siever','packer','miller','housekeeping'],
    required: true,
    validate: { validator: (v: string[]) => Array.isArray(v) && v.length > 0, message: 'at least one role' },
  },
```
(Order inside the enum is irrelevant; just add `'hr'`.)

- [ ] **Step 6: Run the backend test — expect PASS**

Run: `cd backend && npx vitest run src/test-hr-role.ts src/test-roles.ts`
Expected: PASS — including the self-maintaining `test-roles.ts` (which derives from `ROLES`).

- [ ] **Step 7: Wire `hr` into the frontend role type + priority + nav roster**

`frontend/src/auth/AuthContext.tsx` — add `'hr'` to the union:
```ts
export type Role = 'plant_manager' | 'ops_manager' | 'accountant' | 'hr' | 'analyst' | 'quality_manager' | 'supervisor' |
            'inventory_manager' | 'miller' | 'siever' | 'packer' | 'housekeeping'
```

`frontend/src/auth/roles.ts` — add `'hr'` after `'accountant'`:
```ts
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'accountant', 'hr', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
] as const
```

`frontend/src/nav/navItems.ts` — add `'hr'` to `ALL_ROLES`:
```ts
const ALL_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'accountant', 'hr', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
]
```
(If `ALL_ROLES` in the current file omits `accountant`, add both `accountant` and `hr` so the list is complete.)

`frontend/src/nav/roleLanding.ts` — `ROLE_LANDING` is `Record<Role, string>`, so it MUST gain an `hr` key or `tsc -b` fails. Land `hr` on the money surface for now (Task 6 switches it to `/hr`):
```ts
  // The books role lives in the money surface — land them on the cash-flow overview.
  accountant: '/accounts',
  // HR is money-trusted; land on the cash-flow overview until the HR dashboard route exists (Slice 0 Task 6).
  hr: '/accounts',
```

- [ ] **Step 8: Create the seed script** — `backend/src/seed-hr.ts` (copy of `seed-accountant.ts`)

```ts
import 'dotenv/config'
import crypto from 'crypto'
import { connectDB } from './db'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import User from './models/User'

// Create (or refresh) the dedicated HR login hr@millstory.in with the money-capable `hr` role.
// Idempotent: if the Firebase user exists it only refreshes claims + membership (no new password).
// Meant to run against the live project.
// Run: MONGODB_DB=mflow npx ts-node src/seed-hr.ts [orgSlug]   (default org: millstory-bangalore)

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function run() {
  await connectDB()
  const ORG_ID = process.argv[2] || 'millstory-bangalore'
  const email = 'hr@millstory.in'
  const displayName = 'HR'
  const role = 'hr'

  let uid = ''
  let password = ''
  try {
    const existing = await getAuth().getUserByEmail(email)
    uid = existing.uid
    console.log(`Firebase user already exists: ${email} (${uid}) — refreshing claims only`)
  } catch {
    password = crypto.randomBytes(12).toString('base64url')
    const fb = await getAuth().createUser({ email, password, displayName })
    uid = fb.uid
    console.log(`Created Firebase user: ${email}`)
    console.log(`  PASSWORD: ${password}`)
  }

  await getAuth().setCustomUserClaims(uid, { roles: [role], role, orgId: ORG_ID, displayName })
  await User.updateOne(
    { orgId: ORG_ID, firebaseUid: uid },
    { $set: { email, displayName, roles: [role] }, $setOnInsert: { orgId: ORG_ID, firebaseUid: uid } },
    { upsert: true },
  )
  console.log(`hr ready on ${ORG_ID}.` + (password ? '' : ' (existing login — reset password via Firebase console if unknown.)'))
  process.exit(0)
}

run()
```

- [ ] **Step 9: Verify both builds compile**

Run: `cd backend && npx tsc --noEmit` → clean.
Run: `cd frontend && npm run build` → clean.

- [ ] **Step 10: Commit**

```bash
git add backend/src/services/roles.ts backend/src/middleware/auth.ts backend/src/models/User.ts \
        backend/src/seed-hr.ts backend/src/test-hr-role.ts \
        frontend/src/auth/AuthContext.tsx frontend/src/auth/roles.ts \
        frontend/src/nav/navItems.ts frontend/src/nav/roleLanding.ts
git commit -m "feat(hrms): add money-trusted hr role end-to-end + seed-hr

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 2: Employee profile fields on `User`

**Files:**
- Modify: `backend/src/models/User.ts`
- Test: `backend/src/test-hr-employee-profile.ts`

**Interfaces:**
- Produces: `User` documents accept `joiningDate`, `dateOfBirth`, `department`, `designation`, `employmentType`, `shiftTemplateId`, `scheduleOverride`, `weeklyOff`, `bankDetails`, `upiId`, `documents[]`. Task 5 (employee routes) and the frontend consume these exact names. Each `documents[]` subdoc has `_id`, `type`, `url`, `uploadedAt`, `uploadedBy`.

- [ ] **Step 1: Write the failing test** — `backend/src/test-hr-employee-profile.ts`

```ts
import { afterAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'

describe('User employment fields', () => {
  it('stores employment profile + a document subdoc with an _id', async () => {
    await connectDB()
    const shiftId = new mongoose.Types.ObjectId()
    const u = await User.create({
      orgId: 'org-emp', firebaseUid: 'fb-emp-1', email: 'w@x.in', displayName: 'W', roles: ['miller'],
      joiningDate: new Date('2025-01-10'), dateOfBirth: new Date('1990-05-01'),
      department: 'Milling', designation: 'Senior Miller', employmentType: 'permanent',
      shiftTemplateId: shiftId, scheduleOverride: { startTime: '07:00', expectedHours: 10 },
      weeklyOff: [0], bankDetails: { accountName: 'W', accountNumber: '123', ifsc: 'HDFC0001', bankName: 'HDFC' },
      upiId: 'w@upi', documents: [{ type: 'aadhaar', url: 'https://s/a.jpg', uploadedBy: 'hr-1' }],
    })
    expect(u.get('department')).toBe('Milling')
    expect(u.get('employmentType')).toBe('permanent')
    expect(String(u.get('shiftTemplateId'))).toBe(String(shiftId))
    expect(u.get('scheduleOverride').expectedHours).toBe(10)
    const docs = u.get('documents') as any[]
    expect(docs[0]._id).toBeTruthy()
    expect(docs[0].type).toBe('aadhaar')
  })

  it('rejects an invalid employmentType', async () => {
    await connectDB()
    await expect(User.create({
      orgId: 'org-emp', firebaseUid: 'fb-emp-2', email: 'y@x.in', displayName: 'Y', roles: ['packer'],
      employmentType: 'freelance',
    })).rejects.toBeTruthy()
  })
})

afterAll(async () => { if (mongoose.connection.readyState !== 0) await mongoose.disconnect() })
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd backend && npx vitest run src/test-hr-employee-profile.ts`
Expected: FAIL — new fields are stripped (not in schema); `employmentType` enum not enforced.

- [ ] **Step 3: Add the fields** — `backend/src/models/User.ts`, immediately after the `wageRate: Number,` line and before `isActive`:

```ts
  // HRMS employment profile (Slice 0). All optional; wageType/wageRate above are the pay basis.
  joiningDate: Date,
  dateOfBirth: Date,
  department: String,
  designation: String,
  employmentType: { type: String, enum: ['permanent', 'contract', 'probation'], default: 'permanent' },
  shiftTemplateId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShiftTemplate' },
  // Per-worker override of the assigned shift's hours; falls back to the ShiftTemplate when unset.
  scheduleOverride: { startTime: String, endTime: String, expectedHours: Number },
  // Per-worker weekly-off (JS getDay()); falls back to Organization.settings.weeklyOffDays when empty.
  weeklyOff: { type: [Number], default: [] },
  // Sensitive — HR/PM + self only. Never included in supervisor-facing user lists.
  bankDetails: { accountName: String, accountNumber: String, ifsc: String, bankName: String },
  upiId: String,
  documents: [{
    type: { type: String, enum: ['aadhaar', 'pan', 'contract', 'bank_proof', 'other'], required: true },
    url: { type: String, required: true },
    uploadedAt: { type: Date, default: Date.now },
    uploadedBy: String,
  }],
```

- [ ] **Step 4: Run the test — expect PASS**

Run: `cd backend && npx vitest run src/test-hr-employee-profile.ts`
Expected: PASS.

- [ ] **Step 5: Verify compile + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/User.ts backend/src/test-hr-employee-profile.ts
git commit -m "feat(hrms): employee profile fields on User (employment/bank/docs)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 3: `ShiftTemplate` model + `/api/hr` router with shift CRUD

**Files:**
- Create: `backend/src/models/ShiftTemplate.ts`
- Create: `backend/src/routes/hr.ts`
- Modify: `backend/src/app.ts` (import + mount `/api/hr`)
- Test: `backend/src/test-hr-shifts.ts`

**Interfaces:**
- Consumes: `requireAuth`, `hasRole` from `middleware/auth.ts`; `as`, `expectDenied` from `test/http`.
- Produces: `canManageHr(res)` helper (exported from `routes/hr.ts`) = `hasRole(res,'hr') || hasRole(res,'plant_manager')`. Router mounted at `/api/hr`. Endpoints: `GET /hr/shifts`, `POST /hr/shifts`, `PATCH /hr/shifts/:id`, `DELETE /hr/shifts/:id`. Tasks 4 & 5 append more routes to this same file.

- [ ] **Step 1: Write the failing test** — `backend/src/test-hr-shifts.ts`

```ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ShiftTemplate from './models/ShiftTemplate'
import User from './models/User'
import { as, expectDenied } from './test/http'

const ORG = 'org-hr-shifts'
const hr = { roles: ['hr'], orgId: ORG, uid: 'hr-1' }
const miller = { roles: ['miller'], orgId: ORG, uid: 'm-1' }

beforeAll(async () => { await connectDB() })

describe('/api/hr/shifts', () => {
  it('rejects a non-HR role (403)', async () => {
    expectDenied(await as(miller).post('/api/hr/shifts').send({ name: 'X', startTime: '09:00', endTime: '18:00', expectedHours: 8 }))
  })

  it('creates, lists, and patches a shift (HR)', async () => {
    const created = await as(hr).post('/api/hr/shifts')
      .send({ name: '8h General', startTime: '09:00', endTime: '18:00', expectedHours: 8, breakMins: 60 })
    expect(created.status).toBe(200)
    expect(created.body.name).toBe('8h General')

    const list = await as(hr).get('/api/hr/shifts')
    expect(list.status).toBe(200)
    expect(list.body).toHaveLength(1)

    const patched = await as(hr).patch(`/api/hr/shifts/${created.body._id}`).send({ expectedHours: 9 })
    expect(patched.status).toBe(200)
    expect(patched.body.expectedHours).toBe(9)
  })

  it('rejects a stray field not in the allowlist', async () => {
    const res = await as(hr).post('/api/hr/shifts')
      .send({ name: 'Y', startTime: '06:00', endTime: '18:00', expectedHours: 12, orgId: 'EVIL', isTest: true })
    expect(res.status).toBe(200)
    const doc = await ShiftTemplate.findById(res.body._id).lean()
    expect(doc!.orgId).toBe(ORG)     // orgId came from the token, not the body
    expect(doc!.isTest).toBe(false)  // isTest not settable from the body
  })

  it('soft-deletes (isActive:false) a shift referenced by a worker; hard-deletes an unreferenced one', async () => {
    const used = await as(hr).post('/api/hr/shifts').send({ name: 'Used', startTime: '08:00', endTime: '18:00', expectedHours: 10 })
    await User.create({ orgId: ORG, firebaseUid: 'fb-u-shift', email: 'u@x.in', displayName: 'U', roles: ['siever'], shiftTemplateId: used.body._id })
    const softRes = await as(hr).delete(`/api/hr/shifts/${used.body._id}`)
    expect(softRes.status).toBe(200)
    expect(softRes.body.deactivated).toBe(true)
    expect((await ShiftTemplate.findById(used.body._id).lean())!.isActive).toBe(false)

    const free = await as(hr).post('/api/hr/shifts').send({ name: 'Free', startTime: '10:00', endTime: '18:00', expectedHours: 8 })
    const hardRes = await as(hr).delete(`/api/hr/shifts/${free.body._id}`)
    expect(hardRes.body.deleted).toBe(true)
    expect(await ShiftTemplate.findById(free.body._id).lean()).toBeNull()
  })

  it('scopes lists by org (no cross-tenant leak)', async () => {
    await ShiftTemplate.create({ orgId: 'org-other', name: 'Foreign', startTime: '09:00', endTime: '17:00', expectedHours: 8 })
    const list = await as(hr).get('/api/hr/shifts')
    expect(list.body.every((s: any) => s.orgId === ORG)).toBe(true)
  })
})

afterAll(async () => { if (mongoose.connection.readyState !== 0) await mongoose.disconnect() })
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd backend && npx vitest run src/test-hr-shifts.ts`
Expected: FAIL — `models/ShiftTemplate` and `/api/hr` do not exist.

- [ ] **Step 3: Create the model** — `backend/src/models/ShiftTemplate.ts`

```ts
import mongoose from 'mongoose'

// A named work shift assignable per worker (User.shiftTemplateId). Config/master data → isTest:false;
// never purged. startTime/endTime are 'HH:mm' strings; expectedHours drives overtime in later slices.
const ShiftTemplateSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  startTime: { type: String, required: true },
  endTime: { type: String, required: true },
  expectedHours: { type: Number, required: true },
  breakMins: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

export default mongoose.model('ShiftTemplate', ShiftTemplateSchema)
```

- [ ] **Step 4: Create the router** — `backend/src/routes/hr.ts`

```ts
import { Router } from 'express'
import ShiftTemplate from '../models/ShiftTemplate'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()

// HR management surface: the dedicated hr role or the plant_manager. Reused by every route here.
export const canManageHr = (res: any): boolean => hasRole(res, 'hr') || hasRole(res, 'plant_manager')

const isHHmm = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)

// ---- Shift templates ----

router.get('/shifts', requireAuth, async (_req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const shifts = await ShiftTemplate.find({ orgId: res.locals.orgId }).sort({ name: 1 })
  res.json(shifts)
})

router.post('/shifts', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  const expectedHours = typeof b.expectedHours === 'number' ? b.expectedHours : NaN
  if (!name || !isHHmm(b.startTime) || !isHHmm(b.endTime) || !(expectedHours > 0)) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  const breakMins = typeof b.breakMins === 'number' ? b.breakMins : 0
  try {
    const shift = await ShiftTemplate.create({
      orgId: res.locals.orgId, name, startTime: b.startTime, endTime: b.endTime, expectedHours, breakMins,
    })
    res.json(shift)
  } catch (err) {
    console.error('[hr shift create]', err)
    res.status(400).json({ error: 'shift_create_failed' })
  }
})

router.patch('/shifts/:id', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const set: Record<string, unknown> = {}
  if (typeof b.name === 'string' && b.name.trim()) set.name = b.name.trim()
  if (isHHmm(b.startTime)) set.startTime = b.startTime
  if (isHHmm(b.endTime)) set.endTime = b.endTime
  if (typeof b.expectedHours === 'number' && b.expectedHours > 0) set.expectedHours = b.expectedHours
  if (typeof b.breakMins === 'number') set.breakMins = b.breakMins
  if (typeof b.isActive === 'boolean') set.isActive = b.isActive
  const shift = await ShiftTemplate.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true },
  )
  if (!shift) return res.status(404).json({ error: 'not_found' })
  res.json(shift)
})

router.delete('/shifts/:id', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const shift = await ShiftTemplate.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!shift) return res.status(404).json({ error: 'not_found' })
  const referenced = await User.exists({ orgId: res.locals.orgId, shiftTemplateId: shift._id })
  if (referenced) {
    shift.set('isActive', false); await shift.save()
    return res.json({ deleted: false, deactivated: true })
  }
  await ShiftTemplate.deleteOne({ _id: shift._id })
  res.json({ deleted: true })
})

export default router
```

- [ ] **Step 5: Mount the router** — `backend/src/app.ts`

Add an import beside the other route imports (near the `remindersRouter` import):
```ts
import hrRouter from './routes/hr'
```
Add the mount beside the other `app.use('/api/...')` lines:
```ts
  app.use('/api/hr', hrRouter)
```

- [ ] **Step 6: Run the test — expect PASS**

Run: `cd backend && npx vitest run src/test-hr-shifts.ts`
Expected: PASS (all cases).

- [ ] **Step 7: Verify compile + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/ShiftTemplate.ts backend/src/routes/hr.ts backend/src/app.ts backend/src/test-hr-shifts.ts
git commit -m "feat(hrms): ShiftTemplate model + /api/hr shift CRUD

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 4: `HrConfig` org singleton + `/hr/config`

**Files:**
- Create: `backend/src/models/HrConfig.ts`
- Modify: `backend/src/routes/hr.ts` (append config routes)
- Test: `backend/src/test-hr-config.ts`

**Interfaces:**
- Consumes: `canManageHr(res)` from `routes/hr.ts` (Task 3).
- Produces: `GET /hr/config` (auto-creates a default doc on first read), `PUT /hr/config` (allowlisted partial update). Calendar (weekly-off/holidays/grace) is NOT here — it stays on `Organization.settings`.

- [ ] **Step 1: Write the failing test** — `backend/src/test-hr-config.ts`

```ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import HrConfig from './models/HrConfig'
import { as, expectDenied } from './test/http'

const ORG = 'org-hr-config'
const hr = { roles: ['hr'], orgId: ORG, uid: 'hr-1' }
const packer = { roles: ['packer'], orgId: ORG, uid: 'p-1' }

beforeAll(async () => { await connectDB() })

describe('/api/hr/config', () => {
  it('rejects a non-HR role (403)', async () => {
    expectDenied(await as(packer).get('/api/hr/config'))
  })

  it('auto-creates a default config on first GET', async () => {
    const res = await as(hr).get('/api/hr/config')
    expect(res.status).toBe(200)
    expect(res.body.otMultiplier).toBe(2)
    expect(res.body.leaveQuotas.casual).toBe(12)
    expect(res.body.checkoutGate.workflow).toBe(true)
    expect(await HrConfig.countDocuments({ orgId: ORG })).toBe(1)
  })

  it('PUT updates allowlisted fields only; ignores stray/org fields', async () => {
    await as(hr).get('/api/hr/config') // ensure exists
    const res = await as(hr).put('/api/hr/config').send({
      otMultiplier: 1.5, geoFence: { centerLat: 12.9, centerLng: 77.6, radiusM: 200 },
      cheerfulMessages: { checkIn: ['Good morning!'], checkOut: [], birthday: [], anniversary: [] },
      orgId: 'EVIL', isTest: true,
    })
    expect(res.status).toBe(200)
    expect(res.body.otMultiplier).toBe(1.5)
    expect(res.body.geoFence.radiusM).toBe(200)
    expect(res.body.cheerfulMessages.checkIn[0]).toBe('Good morning!')
    const doc = await HrConfig.findOne({ orgId: ORG }).lean()
    expect(doc!.orgId).toBe(ORG)      // not overwritten from body
    expect(doc!.isTest).toBe(false)   // not settable from body
  })
})

afterAll(async () => { if (mongoose.connection.readyState !== 0) await mongoose.disconnect() })
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd backend && npx vitest run src/test-hr-config.ts`
Expected: FAIL — `models/HrConfig` and the config routes do not exist.

- [ ] **Step 3: Create the model** — `backend/src/models/HrConfig.ts`

```ts
import mongoose from 'mongoose'

// One HR config document per org. Holds ONLY HR-specific policy. The work calendar (weeklyOffDays,
// holidays, absenteeismGracePeriodMinutes, timezone, currency) stays on Organization.settings — do
// NOT duplicate it here. Config data → isTest:false; never purged.
const HrConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, unique: true, index: true },
  leaveQuotas: { casual: { type: Number, default: 12 }, sick: { type: Number, default: 12 } },
  elAccrual: { daysEarned: { type: Number, default: 1 }, perDaysWorked: { type: Number, default: 20 } },
  carryForward: {
    earned: { enabled: { type: Boolean, default: true }, maxDays: { type: Number, default: 30 } },
    casual: { enabled: { type: Boolean, default: false }, maxDays: { type: Number, default: 0 } },
    sick:   { enabled: { type: Boolean, default: false }, maxDays: { type: Number, default: 0 } },
  },
  otMultiplier: { type: Number, default: 2 },
  otThresholdPolicy: { type: String, enum: ['beyond_expected_hours'], default: 'beyond_expected_hours' },
  lateGraceMins: { type: Number, default: 15 },
  halfDayThresholdMins: { type: Number, default: 240 },
  geoFence: { centerLat: Number, centerLng: Number, radiusM: { type: Number, default: 150 } },
  cheerfulMessages: {
    checkIn: { type: [String], default: [] },
    checkOut: { type: [String], default: [] },
    birthday: { type: [String], default: [] },
    anniversary: { type: [String], default: [] },
  },
  checkoutGate: { workflow: { type: Boolean, default: true }, compliance: { type: Boolean, default: true } },
  payDayOfMonth: { type: Number, default: 7 },
  departments: { type: [String], default: [] },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

export default mongoose.model('HrConfig', HrConfigSchema)
```

- [ ] **Step 4: Append config routes to `backend/src/routes/hr.ts`**

Add the import at the top (beside the `ShiftTemplate` import):
```ts
import HrConfig from '../models/HrConfig'
```
Add these routes above `export default router`:
```ts
// ---- Org HR config (singleton) ----

router.get('/config', requireAuth, async (_req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  let cfg = await HrConfig.findOne({ orgId: res.locals.orgId })
  if (!cfg) cfg = await HrConfig.create({ orgId: res.locals.orgId })
  res.json(cfg)
})

// Allowlisted partial update. orgId/isTest/timestamps are never accepted from the body.
const CONFIG_FIELDS = [
  'leaveQuotas', 'elAccrual', 'carryForward', 'otMultiplier', 'otThresholdPolicy',
  'lateGraceMins', 'halfDayThresholdMins', 'geoFence', 'cheerfulMessages',
  'checkoutGate', 'payDayOfMonth', 'departments',
] as const

router.put('/config', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const set: Record<string, unknown> = {}
  for (const f of CONFIG_FIELDS) if (b[f] !== undefined) set[f] = b[f]
  try {
    const cfg = await HrConfig.findOneAndUpdate(
      { orgId: res.locals.orgId }, { $set: set }, { new: true, upsert: true, setDefaultsOnInsert: true },
    )
    res.json(cfg)
  } catch (err) {
    console.error('[hr config put]', err)
    res.status(400).json({ error: 'hr_config_update_failed' })
  }
})
```

- [ ] **Step 5: Run the test — expect PASS**

Run: `cd backend && npx vitest run src/test-hr-config.ts`
Expected: PASS.

- [ ] **Step 6: Verify compile + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/HrConfig.ts backend/src/routes/hr.ts backend/src/test-hr-config.ts
git commit -m "feat(hrms): HrConfig org singleton + /api/hr/config (reuses org calendar)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 5: Employee management endpoints (`/hr/employees`)

**Files:**
- Modify: `backend/src/routes/hr.ts` (append employee routes)
- Test: `backend/src/test-hr-employees.ts`

**Interfaces:**
- Consumes: `canManageHr(res)` (Task 3); `User` employment fields (Task 2); `hasMoneyAccess` from `middleware/auth.ts`.
- Produces: `GET /hr/employees` (HR list, includes employment + sensitive fields), `PATCH /hr/employees/:id` (employment allowlist; wage + bank + upi gated to `hasMoneyAccess`), `POST /hr/employees/:id/documents`, `DELETE /hr/employees/:id/documents/:docId`.

- [ ] **Step 1: Write the failing test** — `backend/src/test-hr-employees.ts`

```ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'
import { as, expectDenied } from './test/http'

const ORG = 'org-hr-emp'
const hr = { roles: ['hr'], orgId: ORG, uid: 'hr-1' }
const supervisor = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }

async function seedWorker() {
  return User.create({ orgId: ORG, firebaseUid: `fb-${new mongoose.Types.ObjectId()}`, email: 'w@x.in', displayName: 'W', roles: ['miller'] })
}

beforeAll(async () => { await connectDB() })

describe('/api/hr/employees', () => {
  it('rejects a non-HR role (403) on list and patch', async () => {
    const w = await seedWorker()
    expectDenied(await as(supervisor).get('/api/hr/employees'))
    expectDenied(await as(supervisor).patch(`/api/hr/employees/${w._id}`).send({ department: 'X' }))
  })

  it('HR patches employment fields; orgId/roles from body are ignored', async () => {
    const w = await seedWorker()
    const res = await as(hr).patch(`/api/hr/employees/${w._id}`).send({
      department: 'Milling', designation: 'Miller', employmentType: 'contract',
      weeklyOff: [0], orgId: 'EVIL', roles: ['plant_manager'],
    })
    expect(res.status).toBe(200)
    const doc = await User.findById(w._id).lean()
    expect(doc!.department).toBe('Milling')
    expect(doc!.employmentType).toBe('contract')
    expect(doc!.orgId).toBe(ORG)
    expect(doc!.roles).toEqual(['miller']) // roles never editable here
  })

  it('adds and removes a document', async () => {
    const w = await seedWorker()
    const add = await as(hr).post(`/api/hr/employees/${w._id}/documents`).send({ type: 'pan', url: 'https://s/p.jpg' })
    expect(add.status).toBe(200)
    const docId = add.body.documents[0]._id
    expect(add.body.documents[0].uploadedBy).toBe('hr-1')

    const del = await as(hr).delete(`/api/hr/employees/${w._id}/documents/${docId}`)
    expect(del.status).toBe(200)
    expect(del.body.documents).toHaveLength(0)
  })

  it('rejects an invalid document type', async () => {
    const w = await seedWorker()
    const res = await as(hr).post(`/api/hr/employees/${w._id}/documents`).send({ type: 'passport', url: 'https://s/x.jpg' })
    expect(res.status).toBe(400)
  })
})

afterAll(async () => { if (mongoose.connection.readyState !== 0) await mongoose.disconnect() })
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd backend && npx vitest run src/test-hr-employees.ts`
Expected: FAIL — employee routes do not exist.

- [ ] **Step 3: Append employee routes to `backend/src/routes/hr.ts`**

Add `hasMoneyAccess` to the auth import at the top:
```ts
import { requireAuth, hasRole, hasMoneyAccess } from '../middleware/auth'
```
Add these routes above `export default router`:
```ts
// ---- Employee employment profiles ----

const DOC_TYPES = ['aadhaar', 'pan', 'contract', 'bank_proof', 'other']
// Non-money employment fields (any HR/PM). Wage + bank + upi are money-gated separately below.
const EMP_FIELDS = ['joiningDate', 'dateOfBirth', 'department', 'designation', 'employmentType',
  'shiftTemplateId', 'scheduleOverride', 'weeklyOff'] as const
const MONEY_FIELDS = ['wageType', 'wageRate', 'bankDetails', 'upiId'] as const

router.get('/employees', requireAuth, async (_req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const users = await User.find({ orgId: res.locals.orgId }).sort({ displayName: 1 })
  res.json(users) // HR/PM: full docs incl. employment + sensitive fields
})

router.patch('/employees/:id', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const set: Record<string, unknown> = {}
  for (const f of EMP_FIELDS) if (b[f] !== undefined) set[f] = b[f]
  // Wage/bank/UPI require money access (hr has it; a future non-money HR assistant would not).
  if (MONEY_FIELDS.some(f => b[f] !== undefined)) {
    if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden_money' })
    for (const f of MONEY_FIELDS) if (b[f] !== undefined) set[f] = b[f]
  }
  try {
    const user = await User.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId }, { $set: set }, { new: true, runValidators: true },
    )
    if (!user) return res.status(404).json({ error: 'not_found' })
    res.json(user)
  } catch (err) {
    console.error('[hr employee patch]', err)
    res.status(400).json({ error: 'employee_update_failed' })
  }
})

router.post('/employees/:id/documents', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const b = (req.body ?? {}) as Record<string, unknown>
  const type = typeof b.type === 'string' ? b.type : ''
  const url = typeof b.url === 'string' ? b.url.trim() : ''
  if (!DOC_TYPES.includes(type) || !url) return res.status(400).json({ error: 'invalid_value' })
  const user = await User.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId },
    { $push: { documents: { type, url, uploadedBy: res.locals.uid } } },
    { new: true },
  )
  if (!user) return res.status(404).json({ error: 'not_found' })
  res.json(user)
})

router.delete('/employees/:id/documents/:docId', requireAuth, async (req, res) => {
  if (!canManageHr(res)) return res.status(403).json({ error: 'forbidden' })
  const user = await User.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId },
    { $pull: { documents: { _id: req.params.docId } } },
    { new: true },
  )
  if (!user) return res.status(404).json({ error: 'not_found' })
  res.json(user)
})
```

- [ ] **Step 4: Run the test — expect PASS**

Run: `cd backend && npx vitest run src/test-hr-employees.ts`
Expected: PASS.

- [ ] **Step 5: Verify compile + run the whole HR test set + commit**

```bash
cd backend && npx tsc --noEmit
npx vitest run src/test-hr-role.ts src/test-hr-employee-profile.ts src/test-hr-shifts.ts src/test-hr-config.ts src/test-hr-employees.ts
git add backend/src/routes/hr.ts backend/src/test-hr-employees.ts
git commit -m "feat(hrms): /api/hr employee employment + documents endpoints

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 6: Frontend nav shell + routes + placeholder pages

No frontend unit-test harness exists — these tasks are verified by `npm run build` (which runs `tsc -b`, stricter than `--noEmit`) plus a manual login check.

**Files:**
- Modify: `frontend/src/nav/navItems.ts` (add `'People'` to `Section`, `HR_MGR` const, People section, My HR entry, Setup entries)
- Modify: `frontend/src/nav/roleLanding.ts` (flip `hr` landing to `/hr`)
- Modify: `frontend/src/App.tsx` (routes)
- Create: `frontend/src/hr/HrDashboardPage.tsx`
- Create: `frontend/src/hr/MyHrPage.tsx`

**Interfaces:**
- Consumes: `NavSectionDef`, `NavItem`, `Section`, `Role`, `ALL_ROLES` from `navItems.ts`.
- Produces: routes `/hr`, `/my-hr`, `/hr/employees`, `/hr/config`, `/hr/shifts` (last three get real pages in Tasks 7–8; here they can point at a shared placeholder or be added in those tasks). `HR_MGR: Role[] = ['hr', 'plant_manager']`.

- [ ] **Step 1: Add the `People` section + entries** — `frontend/src/nav/navItems.ts`

Extend the `Section` union:
```ts
export type Section = 'Alarms' | 'My Work' | 'People' | 'Dashboards' | 'Tools' | 'Quality' | 'Inventory' | 'Setup'
```
Add the gate const beside the other role consts (e.g. after `MGRS`):
```ts
const HR_MGR: Role[] = ['hr', 'plant_manager']
```
Add a `My HR` entry to the `My Work` section entries (all staff):
```ts
      { label: 'My HR', path: '/my-hr', icon: Contact, roles: ALL_ROLES },
```
Insert a new `People` section object into the `NAV` array, right after the `My Work` section block:
```ts
  {
    section: 'People',
    entries: [
      { label: 'HR Dashboard', path: '/hr', icon: LayoutDashboard, roles: HR_MGR },
      { label: 'Employees', path: '/hr/employees', icon: Users, roles: HR_MGR },
    ],
  },
```
Add HR config entries to the existing `Setup` section entries:
```ts
      { label: 'HR Config', path: '/hr/config', icon: SlidersHorizontal, roles: HR_MGR },
      { label: 'Shifts', path: '/hr/shifts', icon: CalendarClock, roles: HR_MGR },
```
(`Contact`, `LayoutDashboard`, `Users`, `SlidersHorizontal`, `CalendarClock` are already imported in this file.)

- [ ] **Step 2: Flip the HR landing** — `frontend/src/nav/roleLanding.ts`

```ts
  hr: '/hr',
```

- [ ] **Step 3: Create the HR dashboard placeholder** — `frontend/src/hr/HrDashboardPage.tsx`

```tsx
export default function HrDashboardPage() {
  return (
    <div className="p-6 max-w-3xl">
      <h1 className="text-xl font-semibold text-gray-900">HR Dashboard</h1>
      <p className="mt-2 text-sm text-gray-500">
        Headcount, today's attendance, pending approvals and advances will appear here (Slice 4).
        For now, manage employees, shifts, and HR config from the People and Setup menus.
      </p>
    </div>
  )
}
```

- [ ] **Step 4: Create the My HR self-service shell** — `frontend/src/hr/MyHrPage.tsx`

```tsx
export default function MyHrPage() {
  const tabs = ['Attendance', 'Leave', 'Payslips', 'Advances']
  return (
    <div className="p-6 max-w-3xl">
      <h1 className="text-xl font-semibold text-gray-900">My HR</h1>
      <div className="mt-4 flex gap-2">
        {tabs.map(t => (
          <span key={t} className="rounded-full bg-gray-100 px-3 py-1 text-sm text-gray-400">{t}</span>
        ))}
      </div>
      <p className="mt-4 text-sm text-gray-500">
        Your attendance, leave balances, payslips and advances will live here as each HRMS slice ships.
      </p>
    </div>
  )
}
```

- [ ] **Step 5: Register the routes** — `frontend/src/App.tsx`

Add imports beside the other page imports:
```tsx
import HrDashboardPage from './hr/HrDashboardPage'
import MyHrPage from './hr/MyHrPage'
```
Add routes inside the protected `<Route element={<ProtectedRoute><AppShell /></ProtectedRoute>}>` block, beside the other page routes:
```tsx
            <Route path="/hr" element={<HrDashboardPage />} />
            <Route path="/my-hr" element={<MyHrPage />} />
```

- [ ] **Step 6: Verify build**

Run: `cd frontend && npm run build`
Expected: clean (`tsc -b && vite build` both succeed).

- [ ] **Step 7: Manual smoke + commit**

Manual: `cd frontend && npm run dev`, log in (seed `hr@millstory.in` via `MONGODB_DB=mflow npx ts-node src/seed-hr.ts` if needed, or assign `hr` to yourself in User & Roles), confirm: lands on `/hr`; a `People` section shows *HR Dashboard* + *Employees*; *My HR* shows under My Work; *HR Config* + *Shifts* show under Setup; a non-HR worker sees only *My HR*.

```bash
git add frontend/src/nav/navItems.ts frontend/src/nav/roleLanding.ts frontend/src/App.tsx \
        frontend/src/hr/HrDashboardPage.tsx frontend/src/hr/MyHrPage.tsx
git commit -m "feat(hrms): HR nav shell (People section, My HR, Setup config) + placeholder pages

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 7: Frontend Employees page (list + employment editor)

**Files:**
- Create: `frontend/src/hr/EmployeesPage.tsx`
- Create: `frontend/src/hr/hrApi.ts` (typed client wrappers for `/api/hr/*`)
- Modify: `frontend/src/App.tsx` (route `/hr/employees`)

**Interfaces:**
- Consumes: `apiGet`, `apiPost`, `apiPatch`, `apiDelete` from `frontend/src/api/client.ts`; endpoints from Tasks 3–5.
- Produces: `hrApi` with `listEmployees()`, `patchEmployee(id, body)`, `addDocument(id, {type,url})`, `deleteDocument(id, docId)`, `listShifts()`, `getConfig()`, `putConfig(body)`, `listShifts` reused by Task 8. Types `Employee`, `ShiftTemplate`, `HrConfig`.

- [ ] **Step 1: Create the typed API client** — `frontend/src/hr/hrApi.ts`

```ts
import { apiGet, apiPost, apiPatch, apiDelete, apiPut } from '../api/client'

export interface ShiftTemplate {
  _id: string; name: string; startTime: string; endTime: string
  expectedHours: number; breakMins: number; isActive: boolean
}
export interface EmployeeDoc { _id: string; type: string; url: string; uploadedAt?: string }
export interface Employee {
  _id: string; email: string; displayName: string; roles: string[]
  department?: string; designation?: string; employmentType?: string
  joiningDate?: string; dateOfBirth?: string; shiftTemplateId?: string
  scheduleOverride?: { startTime?: string; endTime?: string; expectedHours?: number }
  weeklyOff?: number[]; wageType?: string; wageRate?: number
  bankDetails?: { accountName?: string; accountNumber?: string; ifsc?: string; bankName?: string }
  upiId?: string; documents?: EmployeeDoc[]
}
export interface HrConfig {
  _id: string; leaveQuotas: { casual: number; sick: number }
  elAccrual: { daysEarned: number; perDaysWorked: number }
  otMultiplier: number; lateGraceMins: number; halfDayThresholdMins: number
  geoFence: { centerLat?: number; centerLng?: number; radiusM: number }
  cheerfulMessages: { checkIn: string[]; checkOut: string[]; birthday: string[]; anniversary: string[] }
  checkoutGate: { workflow: boolean; compliance: boolean }
  payDayOfMonth: number; departments: string[]
}

export const hrApi = {
  listEmployees: () => apiGet<Employee[]>('/hr/employees'),
  patchEmployee: (id: string, body: Partial<Employee>) => apiPatch<Employee>(`/hr/employees/${id}`, body),
  addDocument: (id: string, body: { type: string; url: string }) => apiPost<Employee>(`/hr/employees/${id}/documents`, body),
  deleteDocument: (id: string, docId: string) => apiDelete<Employee>(`/hr/employees/${id}/documents/${docId}`),
  listShifts: () => apiGet<ShiftTemplate[]>('/hr/shifts'),
  createShift: (body: Partial<ShiftTemplate>) => apiPost<ShiftTemplate>('/hr/shifts', body),
  patchShift: (id: string, body: Partial<ShiftTemplate>) => apiPatch<ShiftTemplate>(`/hr/shifts/${id}`, body),
  deleteShift: (id: string) => apiDelete<{ deleted?: boolean; deactivated?: boolean }>(`/hr/shifts/${id}`),
  getConfig: () => apiGet<HrConfig>('/hr/config'),
  putConfig: (body: Partial<HrConfig>) => apiPut<HrConfig>('/hr/config', body),
}
```
If `apiPut`/`apiPatch`/`apiDelete` are not already exported from `api/client.ts`, add thin wrappers mirroring `apiPost` (same auth header + JSON body; `DELETE` sends no body). Verify their presence first: `grep -n "export async function api" frontend/src/api/client.ts`.

- [ ] **Step 2: Create the Employees page** — `frontend/src/hr/EmployeesPage.tsx`

A list of employees with an inline editor for employment fields. Minimum viable, styled to match existing admin pages (Tailwind):

```tsx
import { useEffect, useState } from 'react'
import { hrApi, type Employee, type ShiftTemplate } from './hrApi'

export default function EmployeesPage() {
  const [employees, setEmployees] = useState<Employee[]>([])
  const [shifts, setShifts] = useState<ShiftTemplate[]>([])
  const [selected, setSelected] = useState<Employee | null>(null)
  const [err, setErr] = useState('')

  const reload = () => hrApi.listEmployees().then(setEmployees).catch(e => setErr(String(e)))
  useEffect(() => { reload(); hrApi.listShifts().then(setShifts).catch(() => {}) }, [])

  async function save(patch: Partial<Employee>) {
    if (!selected) return
    try {
      const updated = await hrApi.patchEmployee(selected._id, patch)
      setSelected(updated); reload()
    } catch (e) { setErr(String(e)) }
  }

  return (
    <div className="p-6">
      <h1 className="text-xl font-semibold text-gray-900">Employees</h1>
      {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
      <div className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-[280px_1fr]">
        <ul className="divide-y rounded border bg-white">
          {employees.map(e => (
            <li key={e._id}>
              <button
                className={`w-full px-4 py-2 text-left text-sm hover:bg-gray-50 ${selected?._id === e._id ? 'bg-blue-50' : ''}`}
                onClick={() => setSelected(e)}
              >
                <span className="font-medium">{e.displayName}</span>
                <span className="ml-2 text-gray-400">{e.roles.join(', ')}</span>
              </button>
            </li>
          ))}
        </ul>
        {selected && (
          <EmployeeEditor key={selected._id} emp={selected} shifts={shifts} onSave={save} />
        )}
      </div>
    </div>
  )
}

function EmployeeEditor({ emp, shifts, onSave }: {
  emp: Employee; shifts: ShiftTemplate[]; onSave: (p: Partial<Employee>) => void
}) {
  const [form, setForm] = useState<Partial<Employee>>({
    department: emp.department ?? '', designation: emp.designation ?? '',
    employmentType: emp.employmentType ?? 'permanent', shiftTemplateId: emp.shiftTemplateId ?? '',
    joiningDate: emp.joiningDate?.slice(0, 10) ?? '', dateOfBirth: emp.dateOfBirth?.slice(0, 10) ?? '',
    wageType: emp.wageType ?? '', wageRate: emp.wageRate,
  })
  const set = (k: keyof Employee, v: unknown) => setForm(f => ({ ...f, [k]: v }))
  return (
    <form
      className="max-w-md space-y-3 rounded border bg-white p-4"
      onSubmit={ev => { ev.preventDefault(); onSave(form) }}
    >
      <div className="text-sm font-medium text-gray-700">{emp.displayName}</div>
      <Field label="Department"><input className="input" value={form.department as string} onChange={e => set('department', e.target.value)} /></Field>
      <Field label="Designation"><input className="input" value={form.designation as string} onChange={e => set('designation', e.target.value)} /></Field>
      <Field label="Employment type">
        <select className="input" value={form.employmentType as string} onChange={e => set('employmentType', e.target.value)}>
          <option value="permanent">Permanent</option>
          <option value="contract">Contract</option>
          <option value="probation">Probation</option>
        </select>
      </Field>
      <Field label="Shift">
        <select className="input" value={(form.shiftTemplateId as string) || ''} onChange={e => set('shiftTemplateId', e.target.value)}>
          <option value="">— none —</option>
          {shifts.filter(s => s.isActive).map(s => <option key={s._id} value={s._id}>{s.name}</option>)}
        </select>
      </Field>
      <Field label="Joining date"><input type="date" className="input" value={form.joiningDate as string} onChange={e => set('joiningDate', e.target.value)} /></Field>
      <Field label="Date of birth"><input type="date" className="input" value={form.dateOfBirth as string} onChange={e => set('dateOfBirth', e.target.value)} /></Field>
      <Field label="Wage type">
        <select className="input" value={(form.wageType as string) || ''} onChange={e => set('wageType', e.target.value)}>
          <option value="">— unset —</option>
          <option value="daily">Daily</option>
          <option value="hourly">Hourly</option>
          <option value="monthly">Monthly</option>
        </select>
      </Field>
      <Field label="Wage rate (₹)"><input type="number" className="input" value={form.wageRate ?? ''} onChange={e => set('wageRate', e.target.value === '' ? undefined : Number(e.target.value))} /></Field>
      <button className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white" type="submit">Save</button>
    </form>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-gray-500">{label}</span>
      {children}
    </label>
  )
}
```
If the repo has no global `.input` utility class, replace `className="input"` with the input classes used on an existing form page (e.g. `VendorsPage.tsx` / `UsersAdminPage.tsx`) — check with `grep -rn "className=\"input\"" frontend/src | head`. Keep styling consistent with those pages.

- [ ] **Step 3: Register the route** — `frontend/src/App.tsx`

```tsx
import EmployeesPage from './hr/EmployeesPage'
// ...
            <Route path="/hr/employees" element={<EmployeesPage />} />
```

- [ ] **Step 4: Verify build + manual + commit**

Run: `cd frontend && npm run build` → clean.
Manual: as `hr`, open Employees, select a worker, set department/designation/shift/wage, Save, reload — values persist.
```bash
git add frontend/src/hr/hrApi.ts frontend/src/hr/EmployeesPage.tsx frontend/src/App.tsx frontend/src/api/client.ts
git commit -m "feat(hrms): Employees page (list + employment editor) wired to /api/hr

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

### Task 8: Frontend HR Config + Shifts admin pages

**Files:**
- Create: `frontend/src/hr/HrConfigPage.tsx`
- Create: `frontend/src/hr/ShiftsPage.tsx`
- Modify: `frontend/src/App.tsx` (routes `/hr/config`, `/hr/shifts`)

**Interfaces:**
- Consumes: `hrApi` (Task 7) — `getConfig`, `putConfig`, `listShifts`, `createShift`, `patchShift`, `deleteShift`; types `HrConfig`, `ShiftTemplate`.

- [ ] **Step 1: Create the Shifts admin page** — `frontend/src/hr/ShiftsPage.tsx`

```tsx
import { useEffect, useState } from 'react'
import { hrApi, type ShiftTemplate } from './hrApi'

const blank = { name: '', startTime: '09:00', endTime: '18:00', expectedHours: 8, breakMins: 0 }

export default function ShiftsPage() {
  const [shifts, setShifts] = useState<ShiftTemplate[]>([])
  const [form, setForm] = useState({ ...blank })
  const [err, setErr] = useState('')
  const reload = () => hrApi.listShifts().then(setShifts).catch(e => setErr(String(e)))
  useEffect(() => { reload() }, [])

  async function create(ev: React.FormEvent) {
    ev.preventDefault(); setErr('')
    try { await hrApi.createShift(form); setForm({ ...blank }); reload() } catch (e) { setErr(String(e)) }
  }
  async function remove(id: string) {
    try { await hrApi.deleteShift(id); reload() } catch (e) { setErr(String(e)) }
  }

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-xl font-semibold text-gray-900">Shifts</h1>
      {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
      <ul className="mt-4 divide-y rounded border bg-white">
        {shifts.map(s => (
          <li key={s._id} className="flex items-center justify-between px-4 py-2 text-sm">
            <span className={s.isActive ? '' : 'text-gray-400 line-through'}>
              {s.name} · {s.startTime}–{s.endTime} · {s.expectedHours}h
            </span>
            <button className="text-red-600 hover:underline" onClick={() => remove(s._id)}>Delete</button>
          </li>
        ))}
      </ul>
      <form className="mt-6 grid grid-cols-2 gap-3 rounded border bg-white p-4" onSubmit={create}>
        <input className="input col-span-2" placeholder="Name (e.g. 12h Day)" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} required />
        <input type="time" className="input" value={form.startTime} onChange={e => setForm({ ...form, startTime: e.target.value })} required />
        <input type="time" className="input" value={form.endTime} onChange={e => setForm({ ...form, endTime: e.target.value })} required />
        <input type="number" className="input" placeholder="Expected hours" value={form.expectedHours} onChange={e => setForm({ ...form, expectedHours: Number(e.target.value) })} required />
        <input type="number" className="input" placeholder="Break mins" value={form.breakMins} onChange={e => setForm({ ...form, breakMins: Number(e.target.value) })} />
        <button className="col-span-2 rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white" type="submit">Add shift</button>
      </form>
    </div>
  )
}
```

- [ ] **Step 2: Create the HR Config page** — `frontend/src/hr/HrConfigPage.tsx`

```tsx
import { useEffect, useState } from 'react'
import { hrApi, type HrConfig } from './hrApi'

export default function HrConfigPage() {
  const [cfg, setCfg] = useState<HrConfig | null>(null)
  const [err, setErr] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => { hrApi.getConfig().then(setCfg).catch(e => setErr(String(e))) }, [])

  if (!cfg) return <div className="p-6 text-sm text-gray-500">{err || 'Loading…'}</div>

  async function save() {
    setErr(''); setSaved(false)
    try { setCfg(await hrApi.putConfig(cfg!)); setSaved(true) } catch (e) { setErr(String(e)) }
  }
  const patch = (p: Partial<HrConfig>) => setCfg(c => ({ ...(c as HrConfig), ...p }))

  return (
    <div className="p-6 max-w-2xl space-y-5">
      <h1 className="text-xl font-semibold text-gray-900">HR Config</h1>
      {err && <p className="text-sm text-red-600">{err}</p>}
      {saved && <p className="text-sm text-green-600">Saved.</p>}

      <section className="rounded border bg-white p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-700">Leave quotas (annual)</h2>
        <NumberRow label="Casual" value={cfg.leaveQuotas.casual} onChange={v => patch({ leaveQuotas: { ...cfg.leaveQuotas, casual: v } })} />
        <NumberRow label="Sick" value={cfg.leaveQuotas.sick} onChange={v => patch({ leaveQuotas: { ...cfg.leaveQuotas, sick: v } })} />
      </section>

      <section className="rounded border bg-white p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-700">Overtime & attendance</h2>
        <NumberRow label="OT multiplier" value={cfg.otMultiplier} onChange={v => patch({ otMultiplier: v })} step={0.25} />
        <NumberRow label="Late grace (mins)" value={cfg.lateGraceMins} onChange={v => patch({ lateGraceMins: v })} />
        <NumberRow label="Half-day threshold (mins)" value={cfg.halfDayThresholdMins} onChange={v => patch({ halfDayThresholdMins: v })} />
      </section>

      <section className="rounded border bg-white p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-700">Geo-fence</h2>
        <NumberRow label="Center latitude" value={cfg.geoFence.centerLat ?? 0} onChange={v => patch({ geoFence: { ...cfg.geoFence, centerLat: v } })} step={0.0001} />
        <NumberRow label="Center longitude" value={cfg.geoFence.centerLng ?? 0} onChange={v => patch({ geoFence: { ...cfg.geoFence, centerLng: v } })} step={0.0001} />
        <NumberRow label="Radius (m)" value={cfg.geoFence.radiusM} onChange={v => patch({ geoFence: { ...cfg.geoFence, radiusM: v } })} />
      </section>

      <button className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white" onClick={save}>Save config</button>
    </div>
  )
}

function NumberRow({ label, value, onChange, step }: { label: string; value: number; onChange: (v: number) => void; step?: number }) {
  return (
    <label className="flex items-center justify-between text-sm">
      <span className="text-gray-600">{label}</span>
      <input type="number" step={step ?? 1} className="input w-32" value={value} onChange={e => onChange(Number(e.target.value))} />
    </label>
  )
}
```
(Cheerful-message editors + carry-forward are consumed by later slices; Slice 0 exposes the numeric/geo config that Slices 1–3 depend on. Add the message-array editors when Slice 1 needs them, to avoid unused UI now — YAGNI.)

- [ ] **Step 3: Register the routes** — `frontend/src/App.tsx`

```tsx
import HrConfigPage from './hr/HrConfigPage'
import ShiftsPage from './hr/ShiftsPage'
// ...
            <Route path="/hr/config" element={<HrConfigPage />} />
            <Route path="/hr/shifts" element={<ShiftsPage />} />
```

- [ ] **Step 4: Verify build + manual + commit**

Run: `cd frontend && npm run build` → clean.
Manual: as `hr`, Setup → Shifts: add "12h Day 06:00–18:00", it lists; Setup → HR Config: change OT multiplier + geo-fence radius, Save, reload — persists. Then in Employees, the new shift appears in the Shift dropdown.
```bash
git add frontend/src/hr/HrConfigPage.tsx frontend/src/hr/ShiftsPage.tsx frontend/src/App.tsx
git commit -m "feat(hrms): HR Config + Shifts admin pages

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01BwGg9arFdoQH317TaRXaAT"
```

---

## Slice 0 Definition of Done

- `hr` role exists everywhere (backend lists, User enum, Firebase claims via `claimsFor`, frontend union, nav); `hasMoneyAccess` includes `hr`; `test-roles.ts` + `test-hr-role.ts` green.
- `seed-hr.ts` creates/refreshes `hr@millstory.in` idempotently.
- `User` carries employment/bank/document fields; HR can edit them via `/api/hr/employees/:id`; wage/bank/UPI gated to money access; sensitive fields never in supervisor-facing lists.
- `HrConfig` (org singleton, auto-created) + `ShiftTemplate` CRUD live under `/api/hr`, HR/PM-gated, org-scoped, allowlisted, `isTest:false`.
- Calendar stays single-sourced on `Organization.settings` (no duplicate holiday/weekly-off store).
- Frontend: `hr` lands on `/hr`; People section + My HR + Setup config render with correct role gating; Employees / Shifts / HR Config pages work end-to-end.
- `cd backend && npm test` green; `cd frontend && npm run build` clean.
- No attendance/leave/payroll behavior shipped (that is Slices 1–4).
