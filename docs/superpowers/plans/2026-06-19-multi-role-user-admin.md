# Multi-Role User Admin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A plant-manager UI to create accounts and assign each one or more of the fixed 9 roles, with every role-gated capability (task/flag visibility AND screen/route access) honoring the full role set.

**Architecture:** Move single-role → many-to-many. `User.roles: [String]` and a Firebase claim `roles[]` replace the single `role`; the backend derives a *primary role* (priority order) for landing/display only. A `hasRole(res, x)` membership helper replaces the 68 `res.locals.role ===/!==` gate comparisons; task/flag queries union across roles. A migration converts the existing 6 users. Users carry no `isTest` and are excluded from purge, so they are production data by construction.

**Tech Stack:** Express 5 + TypeScript + Mongoose + Firebase Admin v14 (modular imports); React 19 + Vite + Tailwind v4 frontend; ts-node assertion tests in `npm test`.

**Spec:** `docs/superpowers/specs/2026-06-19-multi-role-user-admin-design.md`

## Global Constraints

- The 9 roles, verbatim: `plant_manager, ops_manager, quality_manager, supervisor, inventory_manager, miller, siever, packer, dispatcher`.
- Primary-role priority (high→low): `plant_manager > ops_manager > quality_manager > inventory_manager > supervisor > dispatcher > miller > siever > packer`.
- `orgId`/`uid` always from the token (`res.locals`), never `req.body`. Explicit field allowlists on all `User.create`/update. Firebase Admin modular imports only (`firebase-admin/auth`).
- Claim shape after this work: `{ roles: string[], role: <primary>, orgId, displayName }` (`role` kept = primary for transition).
- `res.locals.roles = decoded.roles ?? (decoded.role ? [decoded.role] : [])`; `res.locals.role = primaryRole(res.locals.roles)`.
- Self-lockout guardrails server-side: a caller cannot remove `plant_manager` from their own account, nor deactivate their own account.
- Run `npx tsc --noEmit` in `backend/` (and `frontend/` for FE tasks) before every commit. New backend tests are wired into `npm test` and end `process.exit(0)`/`process.exit(1)` like `test-po-completion.ts`.

---

### Task 1: `roles.ts` shared helper

**Files:**
- Create: `backend/src/services/roles.ts`
- Test: `backend/src/test-user-roles.ts`
- Modify: `backend/package.json` (append the test to the `test` script)

**Interfaces:**
- Produces: `export const ROLES: readonly string[]` (the 9); `export const ROLE_PRIORITY: string[]` (high→low); `export function primaryRole(roles: string[]): string` (highest-priority member; `''` if empty).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-user-roles.ts`:

```ts
import 'dotenv/config'
import assert from 'assert'
import { ROLES, primaryRole } from './services/roles'

function testPrimaryRole() {
  assert.equal(primaryRole(['miller']), 'miller', 'single role')
  assert.equal(primaryRole(['packer', 'supervisor']), 'supervisor', 'supervisor outranks packer')
  assert.equal(primaryRole(['miller', 'plant_manager', 'packer']), 'plant_manager', 'plant_manager wins')
  assert.equal(primaryRole(['siever', 'miller']), 'miller', 'miller outranks siever')
  assert.equal(primaryRole([]), '', 'empty → empty string')
  assert.equal(ROLES.length, 9, 'nine roles')
  console.log('✓ primaryRole + ROLES assertions passed')
}

async function main() {
  testPrimaryRole()
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run it — expect FAIL (module missing)**

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: FAIL — `Cannot find module './services/roles'`.

- [ ] **Step 3: Implement the helper**

Create `backend/src/services/roles.ts`:

```ts
// The fixed role set the workflow engine, routing, and gates are built on.
export const ROLES = [
  'plant_manager', 'ops_manager', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'dispatcher',
] as const

// Landing/display precedence (high → low). A multi-role user lands on the
// highest-priority role's screen; this never affects gating (membership does).
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager',
  'supervisor', 'dispatcher', 'miller', 'siever', 'packer',
]

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
```

- [ ] **Step 4: Run it — expect PASS**

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: PASS — `✓ primaryRole + ROLES assertions passed`.

- [ ] **Step 5: Wire into the suite**

In `backend/package.json`, append to the end of the `test` script:

```
 && ts-node src/test-user-roles.ts
```

- [ ] **Step 6: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/roles.ts backend/src/test-user-roles.ts backend/package.json
git commit -m "feat(roles): primaryRole + ROLES helper"
```

---

### Task 2: Auth middleware — `res.locals.roles` + `hasRole`

**Files:**
- Modify: `backend/src/middleware/auth.ts`
- Test: `backend/src/test-user-roles.ts` (extend)

**Interfaces:**
- Consumes: `primaryRole` from `./services/roles` (Task 1).
- Produces: `export function hasRole(res: Response, role: string): boolean`; `requireAuth` sets `res.locals.roles: string[]` and `res.locals.role: string` (= primary).

- [ ] **Step 1: Write the failing test (extend `test-user-roles.ts`)**

Add this function and call it from `main` before `process.exit`:

```ts
import { makeLocals, hasRole } from './middleware/auth'

function testHasRole() {
  // Simulate what requireAuth derives from a decoded token's claims.
  const single = makeLocals({ roles: undefined, role: 'miller' } as any)
  assert.deepEqual(single.roles, ['miller'], 'single-role claim → [role]')
  assert.equal(single.role, 'miller', 'primary = miller')

  const multi = makeLocals({ roles: ['supervisor', 'inventory_manager'], role: 'supervisor' } as any)
  assert.deepEqual(multi.roles, ['supervisor', 'inventory_manager'], 'roles claim passes through')
  assert.equal(multi.role, 'supervisor', 'primary by priority')

  const res: any = { locals: { roles: ['supervisor', 'inventory_manager'] } }
  assert.equal(hasRole(res, 'supervisor'), true, 'member 1')
  assert.equal(hasRole(res, 'inventory_manager'), true, 'member 2')
  assert.equal(hasRole(res, 'plant_manager'), false, 'non-member')
  console.log('✓ hasRole + makeLocals assertions passed')
}
```

Add `testHasRole()` to `main()` (before `process.exit(0)`).

- [ ] **Step 2: Run it — expect FAIL**

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: FAIL — `makeLocals`/`hasRole` not exported from `./middleware/auth`.

- [ ] **Step 3: Implement in `backend/src/middleware/auth.ts`**

Add the `Response` import, a `makeLocals` helper (pure, testable), `hasRole`, and use `makeLocals` inside `requireAuth`. Replace the body-setting block:

```ts
import { Request, Response, NextFunction } from 'express'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { primaryRole } from '../services/roles'

if (!getApps().length) {
  initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })
}

// Derive locals from a decoded token's claims. Old single-role tokens (only `role`)
// still work until they refresh; new tokens carry `roles[]`.
export function makeLocals(claims: { roles?: string[]; role?: string; orgId?: string; displayName?: string }) {
  const roles = claims.roles ?? (claims.role ? [claims.role] : [])
  return { roles, role: primaryRole(roles), orgId: claims.orgId, displayName: claims.displayName || '' }
}

// Membership gate: passes if `role` is any of the caller's roles.
export const hasRole = (res: Response, role: string): boolean =>
  (res.locals.roles as string[]).includes(role)

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split('Bearer ')[1]
  if (!token) {
    res.status(401).json({ error: 'No token' })
    return
  }
  try {
    const decoded = await getAuth().verifyIdToken(token)
    const locals = makeLocals(decoded as any)
    res.locals.uid = decoded.uid
    res.locals.roles = locals.roles
    res.locals.role = locals.role
    res.locals.orgId = locals.orgId
    res.locals.displayName = locals.displayName
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}
```

- [ ] **Step 4: Run it — expect PASS**

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: PASS — both `✓` lines print.

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/middleware/auth.ts backend/src/test-user-roles.ts
git commit -m "feat(auth): res.locals.roles + hasRole membership helper"
```

---

### Task 3: Gating migration — convert the 68 comparisons to `hasRole`

**Files (modify):** `backend/src/routes/` — `admin.ts`, `drivers.ts`, `jobs.ts`, `materials.ts`, `millRuns.ts`, `org.ts`, `packTally.ts`, `po.ts`, `productConfig.ts`, `skuCatalog.ts`, `stock.ts`, `sublots.ts`, `trucks.ts`. (NOT `tasks.ts` → Task 4; NOT `users.ts` → Task 5; NOT `flags.ts` → Task 4.)
- Test: `backend/src/test-user-roles.ts` (extend — integration gate proof)

**Interfaces:**
- Consumes: `hasRole(res, role)` from `../middleware/auth` (Task 2).

**The transformation (apply to every gating comparison; import `hasRole` once per file):**

| Before | After |
|---|---|
| `res.locals.role !== 'X'` | `!hasRole(res, 'X')` |
| `res.locals.role === 'X'` | `hasRole(res, 'X')` |
| `['a','b'].includes(res.locals.role)` | `['a','b'].some(r => hasRole(res, r))` |
| `![...].includes(res.locals.role)` | `!['a','b'].some(r => hasRole(res, r))` |

Leave non-gating uses untouched (e.g. `createdBy: res.locals.role`, `reopenTask(..., res.locals.role)`, attribution). Add `import { requireAuth, hasRole } from '../middleware/auth'` (merge with the existing `requireAuth` import) to each modified file.

- [ ] **Step 1: Write the failing integration test (extend `test-user-roles.ts`)**

Add a real route-level proof using one representative gated route. Add this and call from `main`:

```ts
import express from 'express'
import http from 'http'

// Minimal fake-auth gate matching the production idiom, to prove membership semantics.
function gateProof() {
  const app = express()
  // emulate requireAuth populating locals, then a plant_manager-gated handler
  const mwFor = (roles: string[]) => (req: any, res: any, next: any) => { res.locals.roles = roles; next() }
  const { hasRole } = require('./middleware/auth')
  const handler = (_req: any, res: any) => {
    if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
    res.json({ ok: true })
  }
  app.get('/pm-single', mwFor(['supervisor']), handler)
  app.get('/pm-multi', mwFor(['supervisor', 'plant_manager']), handler)
  return app
}

async function testGate() {
  const server = http.createServer(gateProof()).listen(0)
  const port = (server.address() as any).port
  const get = (p: string) => new Promise<number>((resolve) =>
    http.get(`http://127.0.0.1:${port}${p}`, r => { r.resume(); resolve(r.statusCode!) }))
  assert.equal(await get('/pm-single'), 403, 'supervisor-only → forbidden')
  assert.equal(await get('/pm-multi'), 200, 'supervisor+plant_manager → allowed')
  server.close()
  console.log('✓ membership gate (403 vs 200) assertions passed')
}
```

Add `await testGate()` to `main()`.

- [ ] **Step 2: Run it — expect PASS already** (this test exercises `hasRole`, which exists from Task 2)

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: PASS. (This test guards the *semantics* the sweep relies on; the sweep itself is verified by grep + tsc in Steps 4–5.)

- [ ] **Step 3: Apply the transformation to each file**

For each of the 13 files, open it, add `hasRole` to its `../middleware/auth` import, and convert every gating comparison per the table. Counts to expect (from `grep -cE "res\.locals\.role *(===|!==)|includes\(res\.locals\.role\)"`): `materials.ts` 22, `po.ts` 11, `stock.ts` 8, `millRuns.ts` 7, `jobs.ts` 3, `productConfig.ts` 3, `skuCatalog.ts` 3, `sublots.ts` 3, `org.ts` 2, `packTally.ts` 2, `admin.ts` 1, `drivers.ts` 1, `trucks.ts` 1. Example (`admin.ts` `requirePlantManager`): `const requirePlantManager = (res: any) => res.locals.role === 'plant_manager'` → `const requirePlantManager = (res: any) => hasRole(res, 'plant_manager')`.

- [ ] **Step 4: Verify the sweep is complete**

Run: `cd backend && grep -rnE "res\.locals\.role *(===|!==)|includes\(res\.locals\.role\)|\[res\.locals\.role\]" src/routes | grep -vE "tasks\.ts|users\.ts|flags\.ts"`
Expected: **no output** (every gating comparison in these 13 files is converted).

- [ ] **Step 5: Typecheck + run the suite**

Run: `cd backend && npx tsc --noEmit && npx ts-node src/test-user-roles.ts`
Expected: tsc clean; test prints all `✓` lines.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/admin.ts backend/src/routes/drivers.ts backend/src/routes/jobs.ts backend/src/routes/materials.ts backend/src/routes/millRuns.ts backend/src/routes/org.ts backend/src/routes/packTally.ts backend/src/routes/po.ts backend/src/routes/productConfig.ts backend/src/routes/skuCatalog.ts backend/src/routes/stock.ts backend/src/routes/sublots.ts backend/src/routes/trucks.ts backend/src/test-user-roles.ts
git commit -m "refactor(auth): membership gating via hasRole across route files"
```

---

### Task 4: Task + flag visibility union

**Files:**
- Modify: `backend/src/routes/tasks.ts`, `backend/src/services/taskEngine.ts`, `backend/src/routes/flags.ts`
- Test: `backend/src/test-user-roles.ts` (extend)

**Interfaces:**
- Consumes: `res.locals.roles` (Task 2).
- Produces: `canDoTask(roles: string[], task)`; `reopenTask(taskId, uid, roles: string[])`; `reopenMergedRun(leadTaskId, uid, roles: string[])`.

- [ ] **Step 1: Write the failing test (extend `test-user-roles.ts`)**

Add and call from `main`:

```ts
function testCanDoTask() {
  // canDoTask now takes the caller's role set; dispatch is claimable by packer OR dispatcher.
  const { canDoTask } = require('./routes/tasks')
  assert.equal(canDoTask(['miller'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), false, 'miller can\'t pack')
  assert.equal(canDoTask(['miller', 'packer'], { roleRequired: 'packer', taskType: 'packer_fill_pouches' }), true, 'miller+packer can pack')
  assert.equal(canDoTask(['packer'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), true, 'packer can dispatch')
  assert.equal(canDoTask(['siever'], { roleRequired: 'dispatcher', taskType: 'dispatcher_dispatch' }), false, 'siever can\'t dispatch')
  console.log('✓ canDoTask membership assertions passed')
}
```

`canDoTask` must be exported from `routes/tasks.ts` for this. Add `await`-free `testCanDoTask()` to `main()`.

- [ ] **Step 2: Run it — expect FAIL** (`canDoTask` not exported / wrong arity)

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: FAIL — `canDoTask is not a function` (or arity mismatch).

- [ ] **Step 3: Update `routes/tasks.ts`**

Export `canDoTask` taking a role set, and union the queries + guards:

```ts
const DISPATCH_ROLES = ['packer', 'dispatcher']
export function canDoTask(roles: string[], task: { roleRequired: string; taskType: string }): boolean {
  if (roles.includes(task.roleRequired)) return true
  if (task.taskType === 'dispatcher_dispatch' && roles.some(r => DISPATCH_ROLES.includes(r))) return true
  return false
}
```

In `GET /my`, replace the single-role filter:

```ts
  const roles = res.locals.roles as string[]
  const canDispatch = roles.some(r => DISPATCH_ROLES.includes(r))
  const roleFilter = canDispatch
    ? { $or: [{ roleRequired: { $in: roles } }, { taskType: 'dispatcher_dispatch' }] }
    : { roleRequired: { $in: roles } }
```

In `GET /waiting`, replace `roleRequired: role` with `roleRequired: { $in: res.locals.roles }` (and drop the `role` destructure, using `res.locals.roles`).

In the three guards (`/start`, `/complete`, `/merged-complete`): `if (!canDoTask(res.locals.role, task))` → `if (!canDoTask(res.locals.roles, task))`.

In the two reopen routes: `reopenTask(req.params.id as string, res.locals.uid, res.locals.role)` → `... res.locals.roles)`; same for `reopenMergedRun`.

- [ ] **Step 4: Update `services/taskEngine.ts` reopen signatures**

`reopenTask(taskId: string, uid: string, role: string)` → `(taskId: string, uid: string, roles: string[])`, and the guard `if (task.roleRequired !== role)` → `if (!roles.includes(task.roleRequired))`. Same for `reopenMergedRun(leadTaskId, uid, roles: string[])`: guard `if (lead.roleRequired !== role)` → `if (!roles.includes(lead.roleRequired))`, and its internal `await reopenTask(leadTaskId, uid, role)` → `... roles)`.

- [ ] **Step 5: Update `routes/flags.ts` visibility**

`const visible = flags.filter(f => flagVisibleToRole((f.get('audience') as string[]) ?? [], res.locals.role))` →

```ts
    const roles = res.locals.roles as string[]
    const visible = flags.filter(f => roles.some(r => flagVisibleToRole((f.get('audience') as string[]) ?? [], r)))
```

- [ ] **Step 6: Run it — expect PASS**

Run: `cd backend && npx tsc --noEmit && npx ts-node src/test-user-roles.ts`
Expected: tsc clean; all `✓` lines including canDoTask print.

- [ ] **Step 7: Commit**

```bash
git add backend/src/routes/tasks.ts backend/src/services/taskEngine.ts backend/src/routes/flags.ts backend/src/test-user-roles.ts
git commit -m "feat(tasks): union task + flag visibility across roles"
```

---

### Task 5: `User.roles[]` model + user-management endpoints

**Files:**
- Modify: `backend/src/models/User.ts`, `backend/src/routes/users.ts`, `backend/src/seed-users.ts`, `backend/src/seed-more-users.ts`
- Test: `backend/src/test-user-roles.ts` (extend — guardrails)

**Interfaces:**
- Consumes: `ROLES`, `primaryRole` (Task 1); `hasRole` (Task 2).
- Produces: `GET /users`, `POST /users` (`{email,password,displayName,roles[]}`), `PATCH /users/:id/roles` (`{roles[]}`), `PATCH /users/:id/active` (`{isActive}`); model field `roles: [String]`.

- [ ] **Step 1: Write the failing test (extend `test-user-roles.ts`)**

Add pure guardrail helpers and test them (the endpoints call these):

```ts
import { canEditOwnRoles, canDeactivate } from './routes/users'

function testGuardrails() {
  // Removing plant_manager from your OWN account is blocked; from someone else is fine.
  assert.equal(canEditOwnRoles(true, ['supervisor']), false, 'self losing PM → blocked')
  assert.equal(canEditOwnRoles(true, ['plant_manager', 'miller']), true, 'self keeping PM → ok')
  assert.equal(canEditOwnRoles(false, ['supervisor']), true, 'editing another user → ok')
  // Deactivating your own account is blocked.
  assert.equal(canDeactivate(true), false, 'self deactivate → blocked')
  assert.equal(canDeactivate(false), true, 'deactivate another → ok')
  console.log('✓ user guardrail assertions passed')
}
```

Add `testGuardrails()` to `main()`.

- [ ] **Step 2: Run it — expect FAIL** (`canEditOwnRoles`/`canDeactivate` not exported)

Run: `cd backend && npx ts-node src/test-user-roles.ts`
Expected: FAIL — not exported from `./routes/users`.

- [ ] **Step 3: Update the `User` model (`backend/src/models/User.ts`)**

Replace the `role` + `secondaryRoles` fields with:

```ts
  roles: {
    type: [String],
    enum: ['plant_manager','ops_manager','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','dispatcher'],
    required: true,
    validate: { validator: (v: string[]) => Array.isArray(v) && v.length > 0, message: 'at least one role' },
  },
```

- [ ] **Step 4: Rewrite `backend/src/routes/users.ts`**

```ts
import { Router } from 'express'
import { getAuth } from 'firebase-admin/auth'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'
import { ROLES, primaryRole } from '../services/roles'

const router = Router()

const validRoles = (roles: unknown): roles is string[] =>
  Array.isArray(roles) && roles.length > 0 && roles.every(r => typeof r === 'string' && ROLES.includes(r as any))

// Guardrails (pure, exported for tests): a caller may not strip plant_manager
// from their OWN account, nor deactivate themselves.
export const canEditOwnRoles = (isSelf: boolean, nextRoles: string[]): boolean =>
  !isSelf || nextRoles.includes('plant_manager')
export const canDeactivate = (isSelf: boolean): boolean => !isSelf

const claimsFor = (roles: string[], orgId: string, displayName: string) =>
  ({ roles, role: primaryRole(roles), orgId, displayName })

router.get('/', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const users = await User.find({ orgId: res.locals.orgId }).sort({ displayName: 1 })
  res.json(users.map(u => ({
    id: String(u._id), email: u.get('email'), displayName: u.get('displayName'),
    roles: u.get('roles') ?? [], isActive: u.get('isActive') !== false,
  })))
})

router.post('/', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { email, password, displayName, roles } = req.body
  const orgId = res.locals.orgId
  if (typeof email !== 'string' || typeof displayName !== 'string') return res.status(400).json({ error: 'invalid_input' })
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'weak_password' })
  if (!validRoles(roles)) return res.status(400).json({ error: 'invalid_roles' })
  try {
    const fb = await getAuth().createUser({ email, password, displayName })
    await getAuth().setCustomUserClaims(fb.uid, claimsFor(roles, orgId, displayName))
    const user = await User.create({ orgId, firebaseUid: fb.uid, email, displayName, roles })
    res.json({ id: String(user._id), email, displayName, roles, isActive: true })
  } catch (err: any) {
    console.error('[users POST]', err)
    res.status(400).json({ error: 'user_create_failed' })
  }
})

router.patch('/:id/roles', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { roles } = req.body
  if (!validRoles(roles)) return res.status(400).json({ error: 'invalid_roles' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  const isSelf = user.get('firebaseUid') === res.locals.uid
  if (!canEditOwnRoles(isSelf, roles)) return res.status(400).json({ error: 'cannot_remove_own_plant_manager' })
  try {
    await getAuth().setCustomUserClaims(user.get('firebaseUid'), claimsFor(roles, res.locals.orgId, user.get('displayName')))
    user.set('roles', roles); await user.save()
    res.json({ id: String(user._id), roles })
  } catch (err) {
    console.error('[users PATCH roles]', err)
    res.status(400).json({ error: 'roles_update_failed' })
  }
})

router.patch('/:id/active', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const isActive = req.body?.isActive
  if (typeof isActive !== 'boolean') return res.status(400).json({ error: 'invalid_input' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  const isSelf = user.get('firebaseUid') === res.locals.uid
  if (!isActive && !canDeactivate(isSelf)) return res.status(400).json({ error: 'cannot_deactivate_self' })
  try {
    await getAuth().updateUser(user.get('firebaseUid'), { disabled: !isActive })
    if (!isActive) await getAuth().revokeRefreshTokens(user.get('firebaseUid'))
    user.set('isActive', isActive); await user.save()
    res.json({ id: String(user._id), isActive })
  } catch (err) {
    console.error('[users PATCH active]', err)
    res.status(400).json({ error: 'active_update_failed' })
  }
})

router.get('/me', requireAuth, async (_req, res) => {
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  res.json(user)
})

// Roster for per-entry name attribution: active users holding `role` (default packer).
router.get('/roster', requireAuth, async (req, res) => {
  const role = typeof req.query.role === 'string' ? req.query.role : 'packer'
  const users = await User.find({ orgId: res.locals.orgId, roles: role, isActive: { $ne: false } } as any)
    .select('displayName').sort({ displayName: 1 })
  res.json(users.map(u => u.get('displayName')).filter(Boolean))
})

export default router
```

- [ ] **Step 5: Fix the seed scripts**

In `seed-users.ts` and `seed-more-users.ts`, the `users` arrays keep `role`, but the writes change: `setCustomUserClaims(fb.uid, { role: u.role, orgId: ORG_ID, displayName: u.displayName })` → `{ roles: [u.role], role: u.role, orgId: ORG_ID, displayName: u.displayName }`, and `User.create({ ..., role: u.role })` → `User.create({ ..., roles: [u.role] })`.

- [ ] **Step 6: Run it — expect PASS**

Run: `cd backend && npx tsc --noEmit && npx ts-node src/test-user-roles.ts`
Expected: tsc clean; all `✓` lines including guardrails print.

- [ ] **Step 7: Commit**

```bash
git add backend/src/models/User.ts backend/src/routes/users.ts backend/src/seed-users.ts backend/src/seed-more-users.ts backend/src/test-user-roles.ts
git commit -m "feat(users): roles[] model + create/list/edit-roles/activate endpoints"
```

---

### Task 6: One-time migration of existing users

**Files:**
- Create (temporary): `backend/src/migrate-user-roles.ts`

**Interfaces:** none (operational).

- [ ] **Step 1: Write the migration script**

Create `backend/src/migrate-user-roles.ts`:

```ts
import 'dotenv/config'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { connectDB } from './db'
import User from './models/User'
import { ROLES, primaryRole } from './services/roles'

// ONE-TIME: convert pre-multi-role users {role, secondaryRoles} -> {roles[]} and refresh
// their Firebase claims to { roles, role: primary, orgId, displayName }. Run once, then delete.
const ORG = 'millstory-bangalore'
if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })

async function main() {
  await connectDB()
  const users = await User.find({ orgId: ORG })
  let migrated = 0
  for (const u of users) {
    const existing = (u.get('roles') as string[] | undefined) ?? []
    const legacy = [u.get('role'), ...((u.get('secondaryRoles') as string[]) ?? [])].filter(Boolean)
    const roles = [...new Set(existing.length ? existing : legacy)].filter(r => ROLES.includes(r as any))
    if (!roles.length) { console.log('SKIP (no role):', u.get('email')); continue }
    u.set('roles', roles); u.set('role', undefined); u.set('secondaryRoles', undefined)
    await u.save()
    await getAuth().setCustomUserClaims(u.get('firebaseUid'), {
      roles, role: primaryRole(roles), orgId: ORG, displayName: u.get('displayName'),
    })
    migrated++
    console.log('migrated', u.get('email'), '->', roles.join(','))
  }
  console.log('done; migrated', migrated, 'of', users.length)
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 3: Run it once (needs Firebase ADC + live DB)**

Run: `cd backend && npx ts-node src/migrate-user-roles.ts`
Expected: a `migrated <email> -> <roles>` line per existing user, then `done; migrated N of N`. (If ADC is stale: `gcloud auth application-default login`, then retry.)

- [ ] **Step 4: Delete the throwaway script**

```bash
rm -f backend/src/migrate-user-roles.ts
```
(Never committed; `rm` suffices.)

- [ ] **Step 5: No commit** (operational task — nothing to commit).

---

### Task 7: Frontend auth, routing, and `user.role` sweep

**Files:**
- Create: `frontend/src/auth/roles.ts`
- Modify: `frontend/src/auth/AuthContext.tsx`, `frontend/src/App.tsx`, `frontend/src/tasks/TaskQueue.tsx`, `frontend/src/materials/MaterialPoPage.tsx`, `frontend/src/materials/MaterialsView.tsx`, `frontend/src/miller/MillCheckWatcher.tsx`, `frontend/src/miller/MillStatusBar.tsx`, `frontend/src/po/ExpiredPosPage.tsx`

**Interfaces:**
- Produces: `user.roles: Role[]`, `user.primaryRole: Role` on `AuthUser`.

- [ ] **Step 1: Frontend roles helper**

Create `frontend/src/auth/roles.ts`:

```ts
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager',
  'supervisor', 'dispatcher', 'miller', 'siever', 'packer',
] as const

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
```

- [ ] **Step 2: `AuthContext.tsx` — expose `roles` + `primaryRole`**

Add to `AuthUser`: `roles: Role[]` and `primaryRole: Role`. In the `setUser` block, replace `role: token.claims.role as Role,` with:

```ts
          roles: ((token.claims.roles as Role[] | undefined) ?? (token.claims.role ? [token.claims.role as Role] : [])),
          primaryRole: (primaryRole((token.claims.roles as string[] | undefined) ?? (token.claims.role ? [token.claims.role as string] : [])) as Role),
```

Add `import { primaryRole } from './roles'` at the top. Remove the old `role: Role` field from `AuthUser` and the interface.

- [ ] **Step 3: `App.tsx` — route + display by `primaryRole`/`roles`**

- Line 34: `roleRoutes[user.role]` → `roleRoutes[user.primaryRole]`.
- Line 45: `({user?.role})` → `({user?.roles.join(', ')})`.

- [ ] **Step 4: Sweep the remaining `user.role` usages to membership**

Apply these exact conversions:

- `TaskQueue.tsx:132`: `['plant_manager', 'quality_manager'].includes(user?.role ?? '')` → `['plant_manager', 'quality_manager'].some(r => user?.roles.includes(r as any))`
- `TaskQueue.tsx:135`: `['supervisor', 'inventory_manager'].includes(user?.role ?? '')` → `['supervisor', 'inventory_manager'].some(r => user?.roles.includes(r as any))`
- `TaskQueue.tsx:143,156,206`: `user?.role === 'miller' || user?.role === 'siever'` → `user?.roles.includes('miller') || user?.roles.includes('siever')`
- `TaskQueue.tsx:165`: `role={user.role}` (miller/siever section) → pass the concrete section role. The surrounding branch renders the miller-or-siever card; set `role={user.roles.includes('miller') ? 'miller' : 'siever'}`.
- `TaskQueue.tsx:211`: same as 165 → `role={user.roles.includes('miller') ? 'miller' : 'siever'}`.
- `MaterialPoPage.tsx:362`: `['plant_manager', 'inventory_manager'].includes(user?.role ?? '')` → `['plant_manager', 'inventory_manager'].some(r => user?.roles.includes(r as any))`
- `MaterialsView.tsx:64`: `user?.role === 'inventory_manager' || user?.role === 'plant_manager'` → `!!user?.roles.includes('inventory_manager') || !!user?.roles.includes('plant_manager')`
- `MillCheckWatcher.tsx:10`: `user?.role === 'miller'` → `user?.roles.includes('miller')`
- `MillStatusBar.tsx:28`: `MILL_ROLES.includes(user.role)` → `MILL_ROLES.some(r => user.roles.includes(r))`
- `MillStatusBar.tsx:48`: `user?.role === 'miller'` → `user?.roles.includes('miller')`
- `ExpiredPosPage.tsx:18`: `user?.role === 'plant_manager' || user?.role === 'ops_manager'` → `user?.roles.includes('plant_manager') || user?.roles.includes('ops_manager')`

- [ ] **Step 5: Verify the sweep + typecheck**

Run: `cd frontend && grep -rn "user\.role\b\|user?\.role\b" src | grep -v "roles"` — expect **no output**. Then `npx tsc --noEmit` — expect clean.

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add frontend/src/auth/roles.ts frontend/src/auth/AuthContext.tsx frontend/src/App.tsx frontend/src/tasks/TaskQueue.tsx frontend/src/materials/MaterialPoPage.tsx frontend/src/materials/MaterialsView.tsx frontend/src/miller/MillCheckWatcher.tsx frontend/src/miller/MillStatusBar.tsx frontend/src/po/ExpiredPosPage.tsx
git commit -m "feat(fe): multi-role auth context, primaryRole routing, membership branches"
```

---

### Task 8: Users admin page

**Files:**
- Create: `frontend/src/admin/UsersAdminPage.tsx`
- Modify: `frontend/src/App.tsx` (register route + import), `frontend/src/admin/SystemAdminPage.tsx` (nav link)

**Interfaces:**
- Consumes: `GET /users`, `POST /users`, `PATCH /users/:id/roles`, `PATCH /users/:id/active` (Task 5); `apiGet/apiPost/apiPatch` from `../api/client`.

- [ ] **Step 1: Create the page**

Create `frontend/src/admin/UsersAdminPage.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

const ROLES = ['plant_manager','ops_manager','quality_manager','supervisor',
  'inventory_manager','miller','siever','packer','dispatcher'] as const
type U = { id: string; email: string; displayName: string; roles: string[]; isActive: boolean }

export default function UsersAdminPage() {
  const { user } = useAuth()
  const [users, setUsers] = useState<U[]>([])
  const [err, setErr] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<string[]>([])
  const [form, setForm] = useState({ email: '', displayName: '', password: '', roles: [] as string[] })

  const load = async () => setUsers(await apiGet<U[]>('/users'))
  useEffect(() => { load() }, [])

  const toggle = (list: string[], r: string) => list.includes(r) ? list.filter(x => x !== r) : [...list, r]

  const create = async () => {
    setErr('')
    try {
      if (form.password.length < 6) return setErr('Password must be ≥6 characters')
      if (!form.roles.length) return setErr('Pick at least one role')
      await apiPost('/users', form)
      setForm({ email: '', displayName: '', password: '', roles: [] }); load()
    } catch { setErr('Create failed (email taken or invalid input)') }
  }

  const saveRoles = async (u: U) => {
    setErr('')
    try { await apiPatch(`/users/${u.id}/roles`, { roles: draft }); setEditing(null); load() }
    catch { setErr('Could not update roles (you can’t remove your own Plant Manager role)') }
  }

  const toggleActive = async (u: U) => {
    setErr('')
    try { await apiPatch(`/users/${u.id}/active`, { isActive: !u.isActive }); load() }
    catch { setErr('Could not change status (you can’t deactivate yourself)') }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Users &amp; Roles</h1>
      <a href="/admin" className="text-sm text-blue-600">← Admin</a>
      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Create account</p>
        <input className="w-full border rounded p-2 text-sm" placeholder="email"
          value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" placeholder="name"
          value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" type="text" placeholder="initial password (≥6)"
          value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
        <div className="flex flex-wrap gap-1">
          {ROLES.map(r => (
            <button key={r} type="button" onClick={() => setForm({ ...form, roles: toggle(form.roles, r) })}
              className={`text-xs rounded-full px-2 py-1 border ${form.roles.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
          ))}
        </div>
        <button onClick={create} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">Create</button>
      </div>

      <div className="space-y-2">
        {users.map(u => {
          const isSelf = u.email === user?.email
          return (
            <div key={u.id} className={`bg-white rounded-lg p-3 shadow-sm ${u.isActive ? '' : 'opacity-50'}`}>
              <div className="flex justify-between items-start">
                <div><p className="font-medium text-sm">{u.displayName}</p><p className="text-xs text-gray-500">{u.email}</p></div>
                <button onClick={() => toggleActive(u)} disabled={isSelf}
                  className={`text-xs rounded px-2 py-1 border ${isSelf ? 'opacity-40' : ''}`}
                  title={isSelf ? 'You can’t deactivate yourself' : ''}>{u.isActive ? 'Deactivate' : 'Activate'}</button>
              </div>
              {editing === u.id ? (
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap gap-1">
                    {ROLES.map(r => (
                      <button key={r} type="button" onClick={() => setDraft(toggle(draft, r))}
                        className={`text-xs rounded-full px-2 py-1 border ${draft.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => saveRoles(u)} className="text-xs bg-blue-600 text-white rounded px-3 py-1">Save</button>
                    <button onClick={() => setEditing(null)} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1 items-center">
                  {u.roles.map(r => <span key={r} className="text-xs rounded-full px-2 py-0.5 bg-gray-100 text-gray-700">{r}</span>)}
                  <button onClick={() => { setEditing(u.id); setDraft(u.roles) }} className="text-xs text-blue-600 ml-1">edit</button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Register the route in `App.tsx`**

Add the import near the other admin import: `import UsersAdminPage from './admin/UsersAdminPage'`. Add a route beside `/admin`:

```tsx
          <Route path="/admin/users" element={<ProtectedRoute><UsersAdminPage /></ProtectedRoute>} />
```

- [ ] **Step 3: Add the nav link in `SystemAdminPage.tsx`**

After the `→ Company Profile` link, add:

```tsx
        <a href="/admin/users" className="text-sm text-blue-600 ml-3">→ Users &amp; Roles</a>
```

- [ ] **Step 4: Typecheck and commit**

```bash
cd frontend && npx tsc --noEmit
cd ~/code/mflow && git add frontend/src/admin/UsersAdminPage.tsx frontend/src/App.tsx frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(fe): Users & Roles admin page (create / edit roles / activate)"
```

---

### Task 9: Full-suite verification

**Files:** `docs/superpowers/BACKLOG.md` (modify).

- [ ] **Step 1: Backend typecheck + suite**

Run: `cd backend && npx tsc --noEmit && npm test 2>&1 | tail -25`
Expected: tsc clean; every test prints PASS, ending with `test-user-roles` `✓` lines.

- [ ] **Step 2: Frontend typecheck**

Run: `cd frontend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 3: Update BACKLOG.md**

Add a shipped line dated 2026-06-19 under the existing shipped section, matching the file's format, noting the multi-role user admin (assign 1+ of 9, membership gating, Users page, migration run).

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add docs/superpowers/BACKLOG.md
git commit -m "chore(users): mark multi-role user admin shipped"
```

---

## Self-Review

**Spec coverage:** §1 model → T5; §1 primary helper → T1; §2 claims/middleware → T2; §3 gating migration → T3 (+ tasks/flags in T4); task union → T4; §4 endpoints + guardrails → T5; §5 frontend (auth/routing/sweep) → T7, Users page → T8; §6 migration → T6; testing → T1–T5 (`test-user-roles.ts`) + T9; production guarantee → no isTest on User (model T5 adds none), purge already excludes User. ✅

**Placeholder scan:** every code step shows full code or exact before→after; mechanical sweeps (T3, T7 step 4) enumerate counts/lines + a grep completeness check. No TBD/TODO. ✅

**Type consistency:** `primaryRole(roles: string[]): string`, `hasRole(res, role)`, `canDoTask(roles: string[], task)`, `reopenTask(taskId, uid, roles: string[])`, claim `{ roles, role, orgId, displayName }`, `user.roles`/`user.primaryRole`, endpoints `GET/POST /users`, `PATCH /users/:id/roles`, `PATCH /users/:id/active` — consistent across T1–T8. `canEditOwnRoles(isSelf, nextRoles)`, `canDeactivate(isSelf)` defined and tested in T5, used in T5 endpoints. ✅
