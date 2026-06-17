# SP-A — System Flag/Event Primitive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a uniform, bus-ready `SystemFlag` record plus an `emitFlag` service and role-filtered list/acknowledge/resolve routes, so every signal in MFlow (rush-PO, new-SKU, low-stock, declared-empty, …) emits one consistent event shape a future notification bus can consume.

**Architecture:** A new Mongoose model `SystemFlag` captures the uniform event shape from the spec. A thin service `flags.ts` exposes `emitFlag(partial)` (validates `orgId`, defaults `status: 'open'`) and a tiny pure helper `flagVisibleToRole(audience, role)` used for both the route filter and an assertion test. Routes at `/api/flags` let a caller list open flags filtered to their role (managers see all), and acknowledge/resolve a flag. This is the *producer* side only — no push/PA/bus fan-out.

**Tech Stack:** Express 5, TypeScript (strict, commonjs), Mongoose 9, Firebase Auth claims via `requireAuth` middleware. No test framework — pure logic is verified by a committed `ts-node` assertion script wired into the `test` npm script; everything else by `npx tsc --noEmit`.

**Scope:** SP-A only. **Out of scope (note, do not build):** the notification bus, FCM/WhatsApp push, PA/TTS routing, audience fan-out, and retrofitting existing `StockFlag`/low-stock to call `emitFlag` (optional later follow-up).

**Source of truth:** `docs/superpowers/specs/2026-06-17-po-ingestion-design.md` → section "SP-A — System flag/event primitive (bus-ready)".

---

## File Structure

| File | Responsibility |
|------|----------------|
| `backend/src/models/SystemFlag.ts` | **Create.** Mongoose schema for the uniform flag/event shape + index `{ orgId, status, type }`. |
| `backend/src/services/flags.ts` | **Create.** `emitFlag(partial)` writer (orgId required, defaults `status: 'open'`) + pure `flagVisibleToRole(audience, role)` helper. |
| `backend/src/routes/flags.ts` | **Create.** `GET /flags` (open, role-filtered), `POST /flags/:id/acknowledge`, `POST /flags/:id/resolve`. |
| `backend/src/index.ts` | **Modify.** Register the router at `/api/flags`. |
| `backend/src/test-flags.ts` | **Create.** `ts-node` assertion script for the pure `flagVisibleToRole` helper. |
| `backend/package.json` | **Modify.** Chain `test-flags.ts` into the `test` npm script. |

**Conventions matched (studied):** `models/StockFlag.ts` (schema/index style), `routes/stock.ts` + `routes/admin.ts` (Router, `requireAuth`, role checks via `res.locals.role`, orgId from `res.locals.orgId`, uid from `res.locals.uid`, atomic `findOneAndUpdate` with condition filter, opaque error codes, `console.error('[tag]', err)` logging), `services/stock.ts` (pure-helper-beside-IO style), `index.ts` (`app.use('/api/...', router)`), `test-stock.ts` + `package.json` `test` chain (assertion-script testing).

---

## Task 1: `SystemFlag` model

**Files:**
- Create: `backend/src/models/SystemFlag.ts`

- [ ] **Step 1: Write the model**

Create `backend/src/models/SystemFlag.ts` with exactly this content (mirrors the field list in the spec's SP-A block and the `StockFlag.ts` schema style):

```ts
import mongoose from 'mongoose'

// The uniform shape every MFlow signal emits (rush-PO, new-SKU, needs-config, untrusted-date,
// quality-approval, low-stock, declared-empty, …). Bus-ready: a future notification layer just
// subscribes to these. SP-A produces them; routing/PA/push is a separate later project.
const SystemFlagSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, required: true },        // 'rush_po' | 'new_sku' | 'low_stock' | …
  severity: { type: String, enum: ['info', 'warning', 'critical'], default: 'info' },
  audience: { type: [String], default: ['common'] }, // roles that should see/hear it, or 'common'
  message: { type: String, required: true },     // human + PA ready
  source: { type: String, required: true },      // 'po_ingestion' | 'stock' | 'scheduling' | …
  payload: { type: mongoose.Schema.Types.Mixed, default: {} }, // refs: { jobId?, poId?, … }
  status: { type: String, enum: ['open', 'acknowledged', 'resolved'], default: 'open' },
  createdBy: { type: String },
  acknowledgedBy: { type: String },
  acknowledgedAt: { type: Date },
  resolvedBy: { type: String },
  resolvedAt: { type: Date },
}, { timestamps: true })

SystemFlagSchema.index({ orgId: 1, status: 1, type: 1 })

export default mongoose.model('SystemFlag', SystemFlagSchema)
```

- [ ] **Step 2: Verify it compiles**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: no output (exit 0). No type errors.

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow
git add backend/src/models/SystemFlag.ts
git commit -m "feat(flags): add SystemFlag model (bus-ready event shape)"
```

---

## Task 2: `flags` service — pure helper (TDD)

The visibility rule is the one piece of branching logic worth a real assertion test, so write it first, beside the IO writer. Rule (from the spec: "open flags, filtered to the caller's role via the audience array or 'common'; managers see all"):

- A manager role (`plant_manager`, `ops_manager`) sees every flag → `flagVisibleToRole` returns `true`.
- Otherwise visible iff the flag's `audience` contains the caller's role **or** contains `'common'`.

**Files:**
- Create: `backend/src/services/flags.ts`
- Create: `backend/src/test-flags.ts`

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-flags.ts` with exactly this content:

```ts
import assert from 'assert'
import { flagVisibleToRole } from './services/flags'

// Managers see everything regardless of audience.
assert.equal(flagVisibleToRole(['packer'], 'plant_manager'), true)
assert.equal(flagVisibleToRole(['packer'], 'ops_manager'), true)

// Non-managers see a flag only if their role is in the audience…
assert.equal(flagVisibleToRole(['packer', 'siever'], 'packer'), true)
assert.equal(flagVisibleToRole(['packer'], 'siever'), false)

// …or if the flag is broadcast to 'common' (the floor PA).
assert.equal(flagVisibleToRole(['common'], 'dispatcher'), true)
assert.equal(flagVisibleToRole(['common'], 'miller'), true)

// Empty audience → only managers see it.
assert.equal(flagVisibleToRole([], 'packer'), false)
assert.equal(flagVisibleToRole([], 'ops_manager'), true)

console.log('✓ flags pure-function assertions passed')
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/mflow/backend && npx ts-node src/test-flags.ts`
Expected: FAIL — TypeScript/module error because `./services/flags` does not exist yet (e.g. `Cannot find module './services/flags'`).

- [ ] **Step 3: Write the service (helper + writer)**

Create `backend/src/services/flags.ts` with exactly this content:

```ts
import SystemFlag from '../models/SystemFlag'

// Roles that see every flag (the spec: "managers see all").
export const MANAGER_ROLES = ['plant_manager', 'ops_manager']

// Pure: is a flag with this audience visible to this role?
// Managers see all; others see it if their role is targeted, or it's broadcast to 'common'.
export function flagVisibleToRole(audience: string[], role: string): boolean {
  if (MANAGER_ROLES.includes(role)) return true
  return audience.includes(role) || audience.includes('common')
}

export interface EmitFlagInput {
  orgId: string
  type: string
  message: string
  source: string
  severity?: 'info' | 'warning' | 'critical'
  audience?: string[]
  payload?: Record<string, unknown>
  createdBy?: string
}

// Write a SystemFlag (the uniform event every signal emits). orgId is required; status defaults
// to 'open'. This is the single producer entry point a future notification bus subscribes behind.
export async function emitFlag(partial: EmitFlagInput) {
  if (!partial.orgId) throw new Error('emitFlag: orgId required')
  if (!partial.type) throw new Error('emitFlag: type required')
  if (!partial.message) throw new Error('emitFlag: message required')
  if (!partial.source) throw new Error('emitFlag: source required')
  return SystemFlag.create({
    orgId: partial.orgId,
    type: partial.type,
    message: partial.message,
    source: partial.source,
    severity: partial.severity ?? 'info',
    audience: partial.audience ?? ['common'],
    payload: partial.payload ?? {},
    createdBy: partial.createdBy,
    status: 'open',
  })
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/code/mflow/backend && npx ts-node src/test-flags.ts`
Expected: `✓ flags pure-function assertions passed`

- [ ] **Step 5: Verify it compiles**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: no output (exit 0).

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow
git add backend/src/services/flags.ts backend/src/test-flags.ts
git commit -m "feat(flags): emitFlag service + flagVisibleToRole helper with assertions"
```

---

## Task 3: Wire `test-flags.ts` into the `test` npm script

**Files:**
- Modify: `backend/package.json:11`

- [ ] **Step 1: Append the assertion script to the test chain**

In `backend/package.json`, change the `test` script line. Find:

```json
    "test": "ts-node src/test-scheduling.ts && ts-node src/test-purge-cleanup.ts && ts-node src/test-stock.ts",
```

Replace with:

```json
    "test": "ts-node src/test-scheduling.ts && ts-node src/test-purge-cleanup.ts && ts-node src/test-stock.ts && ts-node src/test-flags.ts",
```

- [ ] **Step 2: Run the full test suite**

Run: `cd ~/code/mflow/backend && npm test`
Expected: the existing assertion lines print, then `✓ flags pure-function assertions passed`, exit 0.

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow
git add backend/package.json
git commit -m "test(flags): chain test-flags.ts into npm test"
```

---

## Task 4: `flags` routes (list / acknowledge / resolve)

Match `routes/stock.ts` exactly: `Router`, `requireAuth`, role-check returning `403 { error: 'forbidden' }`, `orgId`/`uid` from `res.locals`, atomic `findOneAndUpdate` with a condition filter, opaque error codes, `console.error('[tag]', err)`.

- `GET /flags` → all open flags for the org, then filtered in-app to the caller's role via `flagVisibleToRole`, newest first.
- `POST /flags/:id/acknowledge` → open → acknowledged (records `acknowledgedBy`/`acknowledgedAt`).
- `POST /flags/:id/resolve` → open or acknowledged → resolved (records `resolvedBy`/`resolvedAt`).

Any authenticated role may view (they only ever see flags addressed to them or `common`); any authenticated role may acknowledge/resolve a flag visible to them. No extra role gate beyond `requireAuth` for these three — the visibility filter is the access control.

**Files:**
- Create: `backend/src/routes/flags.ts`

- [ ] **Step 1: Write the routes**

Create `backend/src/routes/flags.ts` with exactly this content:

```ts
import { Router } from 'express'
import SystemFlag from '../models/SystemFlag'
import { requireAuth } from '../middleware/auth'
import { flagVisibleToRole } from '../services/flags'

const router = Router()

// Open flags for this org, filtered to what the caller's role should see (managers see all).
router.get('/', requireAuth, async (_req, res) => {
  try {
    const flags = await SystemFlag.find({ orgId: res.locals.orgId, status: 'open' }).sort({ createdAt: -1 })
    const visible = flags.filter(f => flagVisibleToRole((f.get('audience') as string[]) ?? [], res.locals.role))
    res.json(visible)
  } catch (err) {
    console.error('[flags get]', err)
    res.status(400).json({ error: 'flags_failed' })
  }
})

// Acknowledge an open flag (someone is on it). open -> acknowledged.
router.post('/:id/acknowledge', requireAuth, async (req, res) => {
  try {
    const flag = await SystemFlag.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'open' },
      { $set: { status: 'acknowledged', acknowledgedBy: res.locals.uid, acknowledgedAt: new Date() } },
    )
    if (!flag) return res.status(404).json({ error: 'flag_not_open' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[flags acknowledge]', err)
    res.status(400).json({ error: 'flag_acknowledge_failed' })
  }
})

// Resolve a flag (the underlying condition is handled). open|acknowledged -> resolved.
router.post('/:id/resolve', requireAuth, async (req, res) => {
  try {
    const flag = await SystemFlag.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['open', 'acknowledged'] } },
      { $set: { status: 'resolved', resolvedBy: res.locals.uid, resolvedAt: new Date() } },
    )
    if (!flag) return res.status(404).json({ error: 'flag_not_resolvable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[flags resolve]', err)
    res.status(400).json({ error: 'flag_resolve_failed' })
  }
})

export default router
```

- [ ] **Step 2: Verify it compiles**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: no output (exit 0). (`SystemFlag` and `flagVisibleToRole` already exist from Tasks 1–2.)

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow
git add backend/src/routes/flags.ts
git commit -m "feat(flags): GET /flags + acknowledge/resolve routes"
```

---

## Task 5: Register the router at `/api/flags`

**Files:**
- Modify: `backend/src/index.ts:15` (import) and `backend/src/index.ts:42` (mount)

- [ ] **Step 1: Add the import**

In `backend/src/index.ts`, after the existing `import stockRouter from './routes/stock'` line, add a new import line. Find:

```ts
import stockRouter from './routes/stock'
```

Replace with:

```ts
import stockRouter from './routes/stock'
import flagsRouter from './routes/flags'
```

- [ ] **Step 2: Mount the router**

In `backend/src/index.ts`, after the existing `app.use('/api/stock', stockRouter)` line, add the mount. Find:

```ts
app.use('/api/stock', stockRouter)
```

Replace with:

```ts
app.use('/api/stock', stockRouter)
app.use('/api/flags', flagsRouter)
```

- [ ] **Step 3: Verify it compiles**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: no output (exit 0).

- [ ] **Step 4: Run the full test suite once more**

Run: `cd ~/code/mflow/backend && npm test`
Expected: all assertion scripts pass, ending with `✓ flags pure-function assertions passed`.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow
git add backend/src/index.ts
git commit -m "feat(flags): register flags router at /api/flags"
```

---

## Done — what SP-A delivers

- `SystemFlag` collection with the spec's uniform shape and index `{ orgId, status, type }`.
- `emitFlag(partial)` producer (orgId required, defaults `status: 'open'`, `severity: 'info'`, `audience: ['common']`) — the single entry point a future bus subscribes behind.
- `GET /api/flags` (open, role-filtered: managers see all, others see their-role or `'common'`), `POST /api/flags/:id/acknowledge`, `POST /api/flags/:id/resolve`.
- Pure `flagVisibleToRole` covered by a committed assertion script in `npm test`.

**Deliberately not done (later projects / optional follow-up):** notification bus, FCM/WhatsApp push, PA/TTS, audience fan-out, and retrofitting existing `StockFlag`/low-stock alerts to call `emitFlag`.

---

## Self-Review (run against the spec)

**1. Spec coverage** — every SP-A requirement maps to a task:
- Model `SystemFlag` with fields `orgId, type, severity['info'|'warning'|'critical'], audience[string[]], message, source, payload[Mixed], status['open'|'acknowledged'|'resolved'], createdBy?, timestamps` → Task 1. (Also added `acknowledgedBy/At` + `resolvedBy/At` to record the spec's `resolvedBy?, resolvedAt?` and the acknowledge transition — additive, within shape.)
- Index `{ orgId, status, type }` → Task 1, Step 1 (`SystemFlagSchema.index({ orgId: 1, status: 1, type: 1 })`).
- Service `emitFlag(partial)`, orgId required, defaults status 'open' → Task 2. ✓
- Tiny pure helper for an assertion test → `flagVisibleToRole` (Task 2). ✓
- `GET /flags` open + role-filtered (audience or 'common'; managers see all) → Task 4 + helper. ✓
- `POST /flags/:id/acknowledge` and `/resolve` → Task 4. ✓ (Note: spec prose abbreviates as `ack`; route path uses the explicit `/acknowledge` per the task instructions.)
- Register at `/api/flags` in `index.ts` → Task 5. ✓
- Out-of-scope (bus, FCM/WhatsApp, PA/TTS, fan-out, StockFlag retrofit) → stated in header + "Done" section; no tasks. ✓

**2. Placeholder scan** — no "TBD/TODO/handle edge cases/add validation/similar to Task N". Every code step shows complete file content. ✓

**3. Type consistency** — `flagVisibleToRole(audience: string[], role: string)` is defined in Task 2 and called identically in Task 2's test and Task 4's route. `emitFlag`/`EmitFlagInput` defined once (Task 2), not re-declared. `SystemFlag` default export imported the same way in service and route. Schema field names (`audience`, `status`, `acknowledgedBy/At`, `resolvedBy/At`) used consistently across model and routes. Error codes are opaque and unique per handler. ✓

No gaps found.
