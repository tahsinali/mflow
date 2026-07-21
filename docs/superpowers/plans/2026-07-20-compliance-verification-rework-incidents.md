# Compliance Verification, Rework & Incidents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate doing compliance work from judging it — the worker records what they did, a senior person passes or fails it, a failure sends the work back, and managers see the whole picture on a dashboard and in Daily Review.

**Architecture:** Verification becomes a state machine on `ComplianceLog` (`verifyState: not_required | awaiting | passed | failed`) rather than a boolean flag. The verifying role is computed from the *performer's* role via a fixed ladder, so the same rule serves both scheduled work and incidents. A rework item is **derived**, not stored: it is a failed log with no successor. Redoing the work creates a new log linked by `reworkOfLogId`, so the failure stays in the register permanently — that is the audit trail.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), React 19 + Vite + Tailwind v4 (frontend), vitest + supertest (tests), Firebase Storage (photos), Cloud Scheduler (nightly sweep).

## Global Constraints

- `orgId` always from `res.locals.orgId`, never `req.body`. `createdBy`/`performedBy` always from `res.locals.uid`.
- Explicit field allowlists on every `Model.create()` — no `...req.body` spreads.
- Backend: `npx tsc --noEmit` must pass before every commit. Frontend: verify with `npm run build` (NOT `tsc --noEmit`).
- Firebase Admin v14 modular imports only.
- ₹ amounts are plant_manager-only and stripped server-side (`stripCost`).
- Dates display Indian DD/MM/YYYY via `fmtDate`.
- Run targeted tests scaled to change size, not the full suite. Known pre-existing failures (NOT caused by this work): `test-throughput` ×2, `ws2` ×1, `production-helpers` ×1.
- Worker task cards must not jump position except on completion — urgency is shown by colour, never by reordering.

## Design Decisions (locked — do not re-litigate during implementation)

| # | Decision |
|---|----------|
| 1 | Verification is **opt-in per schedule** via the existing `requiresVerify` checkbox. Unchecked → `verifyState: 'not_required'`, entry is complete on record. |
| 2 | The verify queue **fans out** to every holder of the verifying role. First to act wins, via a conditional update. |
| 3 | A **fail does not rewind** the schedule's `nextDueAt`. Recurrence is untouched; the rework is tracked separately. |
| 4 | Rework is **re-verified**, looping until pass. `attempt` increments each cycle. |
| 5 | **Fail requires a reason note.** Enforced server-side (400 without it), not just in the UI. |
| 6 | Ladder, keyed off the performer's **primary role**: worker roles → `supervisor`; `supervisor` → `ops_manager`; `ops_manager` → `plant_manager`; `plant_manager` → terminates (`not_required`). `quality_manager` → `ops_manager`. |
| 7 | **Self-verification is blocked** at the route: `verifiedBy !== performedBy`. |
| 8 | Incidents are **reports, not work requests** — no assignee, no due date. Same three types, incident-specific fields. |
| 9 | Incidents verify via the **same ladder off the reporter's role** (no schedule to read one from). |
| 10 | `compliance_fail` per person+schedule **replaces** the consolidated `compliance_overdue` warning. One condition, one alarm. |
| 11 | The nav badge counts **rework only** — never "you have work today", which would light permanently and stop meaning anything. |
| 12 | ₹ maintenance cost is **excluded** from the compliance dashboard for now (it would need per-view gating). |

## Data Model Contract

`ComplianceLog` gains (all optional/defaulted, so existing records stay valid):

```ts
requiresVerify: { type: Boolean, default: false }        // snapshot from schedule at creation
verifyState: { type: String, enum: ['not_required','awaiting','passed','failed'], default: 'not_required' }
verifyRole:  { type: String, default: '' }               // role that must act; '' when not required
failReason:  { type: String, default: '' }               // required when verifyState==='failed'
reworkOfLogId: { type: mongoose.Schema.Types.ObjectId, ref: 'ComplianceLog' }
attempt:     { type: Number, default: 1 }                // 1 = original, 2+ = rework
isIncident:  { type: Boolean, default: false }
incident:    { urgency: String, location: String }       // incident-only; enum note|attention|stop_work
```

Existing `verifiedBy` / `verifiedByName` / `verifiedAt` are reused for both pass and fail.

**`result` is deprecated for new writes.** The worker no longer sends it. The verifier's decision lives in `verifyState`. `result` is left on historical records untouched; the register reads `verifyState` when present and falls back to `result` otherwise.

## File Structure

**Backend — create:**
- `backend/src/services/complianceVerify.ts` — the ladder, rework derivation, and pure state helpers. All logic here is unit-testable without a DB.
- `backend/src/services/complianceDashboard.ts` — windowed aggregation for the dashboard + the Daily Review tile.
- `backend/src/test-compliance-verify.ts` — pure-function tests for the ladder and state transitions.
- `backend/src/test-compliance-verify-routes.ts` — route-contract tests for verify/rework/incident.
- `backend/src/test-compliance-dashboard.ts` — aggregation tests.

**Backend — modify:**
- `backend/src/models/ComplianceLog.ts` — the fields above.
- `backend/src/routes/compliance.ts` — log creation, verify route, `/mine` buckets, badge, incident create, dashboard.
- `backend/src/services/complianceSweep.ts` — replace the consolidated flag with per-person `compliance_fail`; add unverified + repeat-fail detection.
- `backend/src/services/dailyReview.ts` — add `compliance` tile to the payload.

**Frontend — create:**
- `frontend/src/compliance/VerifyQueuePage.tsx` — the supervisor's queue.
- `frontend/src/compliance/IncidentPage.tsx` — the report form.
- `frontend/src/compliance/ComplianceDashboardPage.tsx` — manager dashboard.
- `frontend/src/compliance/useComplianceBadge.ts` — nav badge count hook.
- `frontend/src/dailyreview/sections/ComplianceSummary.tsx` — Daily Review tile.

**Frontend — modify:**
- `frontend/src/compliance/types.ts`, `MyCompliancePage.tsx`, `LogEntryModal.tsx`, `ComplianceRegisterPage.tsx`
- `frontend/src/nav/navItems.ts`, `frontend/src/components/NavDrawer.tsx`, `frontend/src/App.tsx`

---

## Phase 1 — Verification core (backend)

### Task 1: The verification ladder

**Files:**
- Create: `backend/src/services/complianceVerify.ts`
- Test: `backend/src/test-compliance-verify.ts`

**Interfaces:**
- Consumes: `ROLE_PRIORITY`, `primaryRole` from `services/roles.ts`
- Produces: `verifierRoleFor(performerRoles: string[]): string` — returns `''` when verification terminates (plant_manager, or unknown role).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-compliance-verify.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { verifierRoleFor } from './services/complianceVerify'

// The ladder is keyed off the performer's PRIMARY role so one rule serves scheduled work and
// incidents alike. It must terminate: plant_manager has nobody above them.
describe('verifierRoleFor', () => {
  it('sends floor work to a supervisor', () => {
    expect(verifierRoleFor(['packer'])).toBe('supervisor')
    expect(verifierRoleFor(['housekeeping'])).toBe('supervisor')
    expect(verifierRoleFor(['miller'])).toBe('supervisor')
    expect(verifierRoleFor(['siever'])).toBe('supervisor')
    expect(verifierRoleFor(['inventory_manager'])).toBe('supervisor')
  })

  it('escalates a supervisor to the ops manager', () => {
    expect(verifierRoleFor(['supervisor'])).toBe('ops_manager')
  })

  it('escalates the ops manager to the plant manager', () => {
    expect(verifierRoleFor(['ops_manager'])).toBe('plant_manager')
  })

  it('terminates at plant manager — nobody is above them', () => {
    expect(verifierRoleFor(['plant_manager'])).toBe('')
  })

  it('sends the quality manager to the ops manager', () => {
    expect(verifierRoleFor(['quality_manager'])).toBe('ops_manager')
  })

  it('uses the HIGHEST role held, so a packer who is also a supervisor escalates', () => {
    expect(verifierRoleFor(['packer', 'supervisor'])).toBe('ops_manager')
  })

  it('terminates on an empty or unknown role rather than guessing', () => {
    expect(verifierRoleFor([])).toBe('')
    expect(verifierRoleFor(['not_a_role'])).toBe('')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify.ts`
Expected: FAIL — `Cannot find module './services/complianceVerify'`

- [ ] **Step 3: Write the implementation**

Create `backend/src/services/complianceVerify.ts`:

```ts
import { primaryRole } from './roles'

// Who signs off on whose work. Keyed off the performer's PRIMARY role (highest held), so a packer
// who is also a supervisor is treated as a supervisor. A role absent from this map terminates the
// chain — we never guess a verifier, because guessing wrong routes food-safety sign-off to the
// wrong person silently.
const LADDER: Record<string, string> = {
  packer: 'supervisor',
  siever: 'supervisor',
  miller: 'supervisor',
  housekeeping: 'supervisor',
  inventory_manager: 'supervisor',
  analyst: 'supervisor',
  quality_manager: 'ops_manager',
  supervisor: 'ops_manager',
  ops_manager: 'plant_manager',
  plant_manager: '',        // terminates: nobody above
}

// The role that must verify work performed by someone holding `performerRoles`.
// Returns '' when verification terminates (plant manager, or an unrecognised role).
export function verifierRoleFor(performerRoles: string[]): string {
  const primary = primaryRole(performerRoles ?? [])
  if (!primary) return ''
  return LADDER[primary] ?? ''
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify.ts`
Expected: PASS — 7 tests

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/complianceVerify.ts backend/src/test-compliance-verify.ts
git commit -m "feat(compliance): verification ladder keyed off performer role"
```

---

### Task 2: Log model fields + snapshot on create

**Files:**
- Modify: `backend/src/models/ComplianceLog.ts`
- Modify: `backend/src/routes/compliance.ts` (the `POST /logs` handler, ~line 231-290)
- Test: `backend/src/test-compliance-verify-routes.ts` (create)

**Interfaces:**
- Consumes: `verifierRoleFor` from Task 1
- Produces: a `ComplianceLog` carrying `requiresVerify`, `verifyState`, `verifyRole`, `attempt`, `reworkOfLogId`. Later tasks query on `verifyState` and `verifyRole`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-compliance-verify-routes.ts`:

```ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import { istStartOfToday } from './services/compliance'
import { as, expectDenied, makeOrg } from './test/http'

async function makeSchedule(orgId: string, overrides: Record<string, unknown> = {}) {
  return ComplianceSchedule.create({
    orgId, type: 'hygiene', title: 'Daily clean', frequency: 'daily',
    nextDueAt: istStartOfToday(), createdBy: 'seed', ...overrides,
  })
}

let ORG = ''
let packer: any, sup: any, sup2: any, ops: any

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  packer = { roles: ['packer'], orgId: ORG, uid: 'packer-1' }
  sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }
  sup2 = { roles: ['supervisor'], orgId: ORG, uid: 'sup-2' }
  ops = { roles: ['ops_manager'], orgId: ORG, uid: 'ops-1' }
})

describe('log creation snapshots the verification requirement', () => {
  it('a schedule requiring verification parks the log awaiting the supervisor', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.requiresVerify).toBe(true)
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('supervisor')
    expect(log.attempt).toBe(1)
  })

  it('a schedule NOT requiring verification is complete on record', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: false })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('not_required')
    expect(log.verifyRole).toBe('')
  })

  it('a supervisor completing their own schedule escalates to the ops manager', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyRole).toBe('ops_manager')
  })

  it('the worker cannot set the verification state from the request', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: sch._id, verifyState: 'passed', verifyRole: '', attempt: 99 })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('awaiting')   // NOT 'passed'
    expect(log.attempt).toBe(1)                // NOT 99
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: FAIL — `expected undefined to be 'awaiting'`

- [ ] **Step 3: Add the model fields**

In `backend/src/models/ComplianceLog.ts`, add immediately after the `photos` field:

```ts
  // ── verification ────────────────────────────────────────────────────────────
  // Snapshotted from the schedule at creation so later edits to the schedule never change whether a
  // past entry needed sign-off. `verifyRole` is resolved from the PERFORMER's role via the ladder,
  // which is why incidents (no schedule) route the same way.
  requiresVerify: { type: Boolean, default: false },
  verifyState: {
    type: String,
    enum: ['not_required', 'awaiting', 'passed', 'failed'],
    default: 'not_required',
  },
  verifyRole: { type: String, default: '' },
  failReason: { type: String, default: '' },
  // A rework entry points back at the log it is redoing. The failed log is never edited or deleted —
  // it stays in the register as the audit trail. `attempt` is 1 for an original, 2+ for rework.
  reworkOfLogId: { type: mongoose.Schema.Types.ObjectId, ref: 'ComplianceLog' },
  attempt: { type: Number, default: 1 },
```

Then add these indexes below the existing one:

```ts
ComplianceLogSchema.index({ orgId: 1, verifyState: 1, verifyRole: 1 })
ComplianceLogSchema.index({ orgId: 1, performedBy: 1, verifyState: 1 })
```

- [ ] **Step 4: Snapshot on create**

In `backend/src/routes/compliance.ts`, import the ladder at the top:

```ts
import { verifierRoleFor } from '../services/complianceVerify'
```

In the `POST /logs` handler, replace the `result:` line in the `doc` object with the verification block. The `doc` object's `result`/`notes` lines become:

```ts
      // `result` is deprecated — the worker no longer grades their own work. The verifier's decision
      // lives in verifyState. Kept at 'ok' so historical readers of this field don't see a regression.
      result: 'ok',
      notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 1000) : '',
```

Then immediately BEFORE `const log = await ComplianceLog.create(doc)`, insert:

```ts
    // Verification is opt-in per schedule. The verifying role comes from the PERFORMER's roles via
    // the ladder — never from the request. If the ladder terminates (plant manager), the entry is
    // simply complete: there is nobody to escalate to.
    const performerRoles = (res.locals.roles as string[]) ?? []
    const requiresVerify = !!schedule?.get('requiresVerify')
    const verifyRole = requiresVerify ? verifierRoleFor(performerRoles) : ''
    doc.requiresVerify = requiresVerify
    doc.verifyRole = verifyRole
    doc.verifyState = verifyRole ? 'awaiting' : 'not_required'
    doc.attempt = 1
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: PASS — 4 tests

- [ ] **Step 6: Confirm nothing regressed, typecheck, commit**

```bash
cd backend && npx vitest run src/test-compliance-routes-contract.ts && npx tsc --noEmit
git add backend/src/models/ComplianceLog.ts backend/src/routes/compliance.ts backend/src/test-compliance-verify-routes.ts
git commit -m "feat(compliance): snapshot verification requirement onto each log"
```

---

### Task 3: The verify route — pass, fail, and the self-verification block

**Files:**
- Modify: `backend/src/routes/compliance.ts` (replace the existing `POST /logs/:id/verify`, ~line 305-318)
- Test: `backend/src/test-compliance-verify-routes.ts` (append)

**Interfaces:**
- Consumes: the `verifyState` / `verifyRole` fields from Task 2
- Produces: `POST /compliance/logs/:id/verify` accepting `{ decision: 'pass' | 'fail', failReason?: string }`. Sets `verifyState` to `passed`/`failed`, stamps `verifiedBy`/`verifiedByName`/`verifiedAt`.

- [ ] **Step 1: Write the failing test**

Append to `backend/src/test-compliance-verify-routes.ts`:

```ts
async function loggedByPacker(orgId: string) {
  const sch = await makeSchedule(orgId, { assignedTo: 'packer-1', requiresVerify: true, title: `V-${Date.now()}` })
  await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
  return ComplianceLog.findOne({ scheduleId: sch._id })
}

describe('verification decisions', () => {
  it('a supervisor passes an entry and it is stamped with who and when', async () => {
    const log: any = await loggedByPacker(ORG)
    const res = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(res.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe('sup-1')
    expect(after.verifiedAt).toBeTruthy()
  })

  it('a fail REQUIRES a reason — it is the worker rework instruction', async () => {
    const log: any = await loggedByPacker(ORG)
    const bad = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'fail' })
    expect(bad.status).toBe(400)
    const still: any = await ComplianceLog.findById(log._id).lean()
    expect(still.verifyState).toBe('awaiting')   // unchanged

    const ok = await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Under the conveyor still had spillage.' })
    expect(ok.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('failed')
    expect(after.failReason).toBe('Under the conveyor still had spillage.')
  })

  it('NOBODY verifies their own work, however senior', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true, title: 'own work' })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id })
    expectDenied(await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('only the role the ladder named may verify', async () => {
    const log: any = await loggedByPacker(ORG)
    // ops_manager is senior, but this entry was routed to a supervisor.
    expectDenied(await as(ops).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('fans out — any supervisor may act, and the first one wins', async () => {
    const log: any = await loggedByPacker(ORG)
    const first = await as(sup2).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(first.status).toBe(200)
    const second = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(second.status).toBe(409)   // already decided
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifiedBy).toBe('sup-2')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts -t 'verification decisions'`
Expected: FAIL — the old route ignores `decision` and verifies unconditionally

- [ ] **Step 3: Replace the verify route**

In `backend/src/routes/compliance.ts`, replace the whole existing `router.post('/logs/:id/verify', ...)` handler with:

```ts
// Second-person sign-off. The entry names the role that must act (resolved from the performer via
// the ladder at creation), so authority is checked against THAT role — not a generic manager tier.
// Self-verification is refused no matter how senior the caller: it defeats the entire control.
router.post('/logs/:id/verify', requireAuth, async (req, res) => {
  try {
    const decision = req.body?.decision
    if (decision !== 'pass' && decision !== 'fail') return res.status(400).json({ error: 'invalid_value' })
    // A failure is an instruction to redo work. Without a reason the worker cannot act on it.
    const failReason = typeof req.body?.failReason === 'string' ? req.body.failReason.trim().slice(0, 1000) : ''
    if (decision === 'fail' && !failReason) return res.status(400).json({ error: 'fail_reason_required' })

    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid_value' })
    const log = await ComplianceLog.findOne({ _id: req.params.id, orgId: res.locals.orgId })
      .select('performedBy verifyState verifyRole').lean()
    if (!log) return res.status(404).json({ error: 'not_found' })
    if ((log as any).verifyState !== 'awaiting') return res.status(409).json({ error: 'already_decided' })
    if ((log as any).performedBy === res.locals.uid) return res.status(403).json({ error: 'cannot_verify_own_work' })
    if (!hasRole(res, (log as any).verifyRole)) return res.status(403).json({ error: 'forbidden' })

    // Conditional update = the fan-out race is decided by the database, not by read-then-write.
    const updated = await ComplianceLog.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, verifyState: 'awaiting' },
      {
        verifyState: decision === 'pass' ? 'passed' : 'failed',
        failReason: decision === 'fail' ? failReason : '',
        verifiedBy: res.locals.uid,
        verifiedByName: res.locals.displayName || '',
        verifiedAt: new Date(),
      },
      { new: true },
    )
    if (!updated) return res.status(409).json({ error: 'already_decided' })

    // A failure is a live quality signal, not a nightly digest item.
    if (decision === 'fail') {
      await emitFlag({
        orgId: res.locals.orgId, type: 'compliance_fail', source: 'compliance', severity: 'warning',
        audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'],
        message: `${updated.get('target') || 'Compliance work'} failed verification — ${failReason}`,
        payload: { logId: String(updated._id), performedBy: updated.get('performedBy'), attempt: updated.get('attempt') },
        createdBy: res.locals.uid,
      })
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[compliance verify]', err)
    res.status(400).json({ error: 'compliance_verify_failed' })
  }
})
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: PASS — 9 tests

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/routes/compliance.ts backend/src/test-compliance-verify-routes.ts
git commit -m "feat(compliance): pass/fail verification with self-verify block and fan-out race"
```

---

### Task 4: Rework derivation + `/mine` buckets + badge

**Files:**
- Modify: `backend/src/services/complianceVerify.ts` (add the rework query)
- Modify: `backend/src/routes/compliance.ts` (`GET /mine`, ~line 36-85; new `GET /badge`)
- Modify: `backend/src/routes/compliance.ts` (`POST /logs` — accept `reworkOfLogId`)
- Test: `backend/src/test-compliance-verify-routes.ts` (append)

**Interfaces:**
- Consumes: `verifyState`, `reworkOfLogId`, `attempt`
- Produces:
  - `myReworkItems(orgId: string, uid: string): Promise<any[]>` — failed logs by this user with no successor.
  - `GET /compliance/mine` → `{ overdue, today, rework, awaiting, upcoming: [] }`
  - `GET /compliance/badge` → `{ rework: number, toVerify: number }`

- [ ] **Step 1: Write the failing test**

Append to `backend/src/test-compliance-verify-routes.ts`:

```ts
describe('rework is derived, not stored', () => {
  it('a failed entry appears as rework for the worker who performed it', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Missed the drain.' })

    const mine = await as(packer).get('/api/compliance/mine')
    expect(mine.status).toBe(200)
    const rework = mine.body.rework.map((r: any) => String(r._id))
    expect(rework).toContain(String(log._id))
    expect(mine.body.rework[0].failReason).toBe('Missed the drain.')
  })

  it('redoing the work clears the rework and starts a NEW attempt awaiting verification', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Missed the drain.' })

    const redo = await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: log.scheduleId, reworkOfLogId: String(log._id) })
    expect(redo.status).toBe(200)

    const child: any = await ComplianceLog.findOne({ reworkOfLogId: log._id }).lean()
    expect(child.attempt).toBe(2)
    expect(child.verifyState).toBe('awaiting')

    // The failed log stays in the register forever, but is no longer actionable.
    const mine = await as(packer).get('/api/compliance/mine')
    expect(mine.body.rework.map((r: any) => String(r._id))).not.toContain(String(log._id))
    const original: any = await ComplianceLog.findById(log._id).lean()
    expect(original.verifyState).toBe('failed')
  })

  it('another worker does not see my rework', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })
    const other = await as(sup2).get('/api/compliance/mine')
    expect(other.body.rework.map((r: any) => String(r._id))).not.toContain(String(log._id))
  })

  it('the badge counts my rework and the queue waiting on my role', async () => {
    const log: any = await loggedByPacker(ORG)
    await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Redo it.' })

    const workerBadge = await as(packer).get('/api/compliance/badge')
    expect(workerBadge.status).toBe(200)
    expect(workerBadge.body.rework).toBeGreaterThanOrEqual(1)

    await loggedByPacker(ORG)   // a fresh entry now awaiting a supervisor
    const supBadge = await as(sup).get('/api/compliance/badge')
    expect(supBadge.body.toVerify).toBeGreaterThanOrEqual(1)
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts -t 'rework is derived'`
Expected: FAIL — `Cannot read properties of undefined (reading 'map')` (no `rework` key)

- [ ] **Step 3: Add the rework query**

Append to `backend/src/services/complianceVerify.ts`:

```ts
import ComplianceLog from '../models/ComplianceLog'

// A rework item is DERIVED, never stored: a log I performed that failed verification and which I
// have not yet redone. Deriving it means there is no second record to keep in sync — redoing the
// work creates the successor, and the item disappears because the query no longer matches.
export async function myReworkItems(orgId: string, uid: string): Promise<any[]> {
  const failed = await ComplianceLog.find({ orgId, performedBy: uid, verifyState: 'failed' })
    .sort({ verifiedAt: 1 }).lean()
  if (!failed.length) return []
  const redone = await ComplianceLog.find({
    orgId, reworkOfLogId: { $in: failed.map((f: any) => f._id) },
  }).select('reworkOfLogId').lean()
  const done = new Set(redone.map((r: any) => String(r.reworkOfLogId)))
  return failed.filter((f: any) => !done.has(String(f._id)))
}

// Count for the nav badge. Rework only — badging routine daily work would light the badge
// permanently and train people to ignore it.
export async function reworkCount(orgId: string, uid: string): Promise<number> {
  return (await myReworkItems(orgId, uid)).length
}
```

- [ ] **Step 4: Wire `/mine`, `/badge`, and rework creation**

In `backend/src/routes/compliance.ts`, import:

```ts
import { verifierRoleFor, myReworkItems } from '../services/complianceVerify'
```

In `GET /mine`, replace the final `res.json(...)` line with:

```ts
    // Rework and awaiting are per-person, derived from my own logs — not from schedule due dates.
    const rework = await myReworkItems(orgId, uid)
    const awaiting = await ComplianceLog.find({ orgId, performedBy: uid, verifyState: 'awaiting' })
      .select('type target performedAt verifyRole attempt').sort({ performedAt: -1 }).limit(20).lean()

    // Tell the worker WHO will check their work before they record it. Resolved here rather than in
    // the browser because the ladder is server-side truth and must not be duplicated client-side.
    const myVerifier = verifierRoleFor(roles)
    const withHint = (arr: any[]) => arr.map(s => ({ ...s, verifyRoleHint: s.requiresVerify ? myVerifier : '' }))

    res.json({ overdue: withHint(overdue), today: withHint(today), rework, awaiting, upcoming: [] })
```

Add a new route immediately after `GET /mine`:

```ts
// Nav badge counts. Deliberately cheap and deliberately narrow: rework I owe, and work waiting on
// my role to verify. Routine due-today work is NOT counted — a permanently-lit badge means nothing.
router.get('/badge', requireAuth, async (_req, res) => {
  try {
    const orgId = res.locals.orgId
    const roles = (res.locals.roles as string[]) ?? []
    const rework = (await myReworkItems(orgId, res.locals.uid)).length
    const toVerify = roles.length
      ? await ComplianceLog.countDocuments({
          orgId, verifyState: 'awaiting', verifyRole: { $in: roles },
          performedBy: { $ne: res.locals.uid },   // never count my own work
        })
      : 0
    res.json({ rework, toVerify })
  } catch (err) {
    console.error('[compliance badge]', err)
    res.status(400).json({ error: 'compliance_badge_failed' })
  }
})
```

In the `POST /logs` handler, inside the verification block added in Task 2, extend it to handle rework. Replace `doc.attempt = 1` with:

```ts
    // Rework: a new attempt at work that failed. The parent must be MY failed log — a worker cannot
    // attach their entry to someone else's failure, or re-open something already redone.
    let attempt = 1
    if (b.reworkOfLogId) {
      if (!mongoose.isValidObjectId(b.reworkOfLogId)) return res.status(400).json({ error: 'invalid_value' })
      const parent = await ComplianceLog.findOne({
        _id: b.reworkOfLogId, orgId, performedBy: res.locals.uid, verifyState: 'failed',
      }).select('attempt').lean()
      if (!parent) return res.status(404).json({ error: 'not_found' })
      doc.reworkOfLogId = b.reworkOfLogId
      attempt = (Number((parent as any).attempt) || 1) + 1
    }
    doc.attempt = attempt
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: PASS — 13 tests

- [ ] **Step 6: Typecheck and commit**

```bash
cd backend && npx vitest run src/test-compliance-routes-contract.ts && npx tsc --noEmit
git add backend/src/services/complianceVerify.ts backend/src/routes/compliance.ts backend/src/test-compliance-verify-routes.ts
git commit -m "feat(compliance): derived rework items, awaiting bucket, nav badge counts"
```

---

### Task 5: Verify queue endpoint

**Files:**
- Modify: `backend/src/routes/compliance.ts` (new `GET /to-verify`)
- Test: `backend/src/test-compliance-verify-routes.ts` (append)

**Interfaces:**
- Produces: `GET /compliance/to-verify` → `{ items: ComplianceLog[] }` — entries awaiting a role the caller holds, excluding their own work, oldest first.

- [ ] **Step 1: Write the failing test**

Append to `backend/src/test-compliance-verify-routes.ts`:

```ts
describe('verify queue', () => {
  it('shows a supervisor the work waiting on them, oldest first, never their own', async () => {
    const mine: any = await loggedByPacker(ORG)
    const ownSch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true, title: 'sup own' })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: ownSch._id })

    const res = await as(sup).get('/api/compliance/to-verify')
    expect(res.status).toBe(200)
    const ids = res.body.items.map((i: any) => String(i._id))
    expect(ids).toContain(String(mine._id))

    const ownLog: any = await ComplianceLog.findOne({ scheduleId: ownSch._id }).lean()
    expect(ids).not.toContain(String(ownLog._id))   // own work escalated to ops_manager
  })

  it('a packer has nothing to verify', async () => {
    const res = await as(packer).get('/api/compliance/to-verify')
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([])
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts -t 'verify queue'`
Expected: FAIL — 404, route does not exist

- [ ] **Step 3: Add the route**

In `backend/src/routes/compliance.ts`, add after `GET /badge`:

```ts
// The verify queue. Open to any authenticated user — what you see is scoped by the roles you hold,
// so a packer legitimately gets an empty list rather than a 403.
router.get('/to-verify', requireAuth, async (_req, res) => {
  try {
    const roles = (res.locals.roles as string[]) ?? []
    if (!roles.length) return res.json({ items: [] })
    const items = await ComplianceLog.find({
      orgId: res.locals.orgId,
      verifyState: 'awaiting',
      verifyRole: { $in: roles },
      performedBy: { $ne: res.locals.uid },
    }).sort({ performedAt: 1 }).limit(100).lean()
    res.json({ items: items.map(i => serializeLog(i, isPlantManager(res))) })
  } catch (err) {
    console.error('[compliance to-verify]', err)
    res.status(400).json({ error: 'compliance_to_verify_failed' })
  }
})
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: PASS — 15 tests

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/routes/compliance.ts backend/src/test-compliance-verify-routes.ts
git commit -m "feat(compliance): verify queue endpoint scoped by role"
```

---

## Phase 2 — Verification & rework UI

### Task 6: Types + remove Pass/Fail from the worker form

**Files:**
- Modify: `frontend/src/compliance/types.ts`
- Modify: `frontend/src/compliance/LogEntryModal.tsx`

**Interfaces:**
- Produces: `LogEntry` carrying `verifyState`, `verifyRole`, `failReason`, `attempt`, `requiresVerify`; `VerifyState` type exported for the queue and dashboard.

- [ ] **Step 1: Extend the shared types**

In `frontend/src/compliance/types.ts`, add after the `AnswerItem` line:

```ts
export type VerifyState = 'not_required' | 'awaiting' | 'passed' | 'failed'
export const VERIFY_LABEL: Record<VerifyState, string> = {
  not_required: 'Recorded', awaiting: 'Awaiting verification', passed: 'Verified', failed: 'Failed',
}
export const ROLE_SHORT = (r?: string) => ({
  supervisor: 'supervisor', ops_manager: 'ops manager', plant_manager: 'plant manager',
}[r ?? ''] ?? r ?? 'a verifier')
```

In the `Schedule` interface, no change. In the `LogEntry` interface, add after `answers`:

```ts
  requiresVerify?: boolean
  verifyState?: VerifyState
  verifyRole?: string
  failReason?: string
  attempt?: number
  reworkOfLogId?: string
  performedBy?: string
```

- [ ] **Step 2: Remove the worker's Pass/Fail control**

In `frontend/src/compliance/LogEntryModal.tsx`:

Delete the `result` state line:

```ts
  const [result, setResult] = useState<'ok' | 'fail'>('ok')
```

Delete the entire `{/* result */}` block (the `<div>` containing the "Pass / OK" and "Fail" buttons).

In `submit`, remove `result` from the posted body so the line reads:

```ts
        type, scheduleId: schedule?._id, notes,
```

- [ ] **Step 3: Add the handoff banner**

In `LogEntryModal.tsx`, add a `reworkOf` prop. Change the `Props` interface:

```ts
interface Props {
  type: ComplianceType
  schedule?: Schedule | null   // set when completing a scheduled item; null/undefined = ad-hoc
  reworkOf?: string | null     // set when redoing work that failed verification
  title?: string
  onClose: () => void
  onSaved: () => void
}
```

Update the signature to `({ type, schedule, reworkOf, title, onClose, onSaved }: Props)` and include it in the post body:

```ts
        type, scheduleId: schedule?._id, notes, reworkOfLogId: reworkOf ?? undefined,
```

Add this immediately above the submit button block (after the photos `<div>`, before `{err && ...}`):

```tsx
          {/* Losing the Pass button would otherwise read as a bug — name who picks it up. */}
          {schedule?.requiresVerify && (
            <div className="rounded-lg bg-indigo-50 text-indigo-700 px-3 py-2.5 text-[13px]">
              A {ROLE_SHORT(schedule.verifyRoleHint)} will check this and mark it pass or fail.
              It comes back here if it needs redoing.
            </div>
          )}
```

Import `ROLE_SHORT` from `./types`. Add both fields to the `Schedule` interface in `types.ts`:

```ts
  requiresVerify?: boolean     // already on the model; returned by GET /compliance/mine
  verifyRoleHint?: string      // resolved server-side in Task 4's /mine — the ladder is not duplicated client-side
```

**Note on task order:** this banner renders only once Task 4 is merged, since `verifyRoleHint` comes from that endpoint. If Task 6 is implemented first the banner is simply absent — it degrades quietly rather than breaking.

- [ ] **Step 4: Verify the build**

Run: `cd frontend && npm run build`
Expected: `✓ built` with no TypeScript errors

- [ ] **Step 5: Commit**

```bash
git add frontend/src/compliance/types.ts frontend/src/compliance/LogEntryModal.tsx
git commit -m "feat(compliance): workers no longer grade their own work"
```

---

### Task 7: Rework + awaiting sections on My Compliance

**Files:**
- Modify: `frontend/src/compliance/MyCompliancePage.tsx`

**Interfaces:**
- Consumes: `GET /compliance/mine` → `{ overdue, today, rework, awaiting }` from Task 4

- [ ] **Step 1: Extend the page state**

In `MyCompliancePage.tsx`, replace the `data` state declaration with:

```tsx
  const [data, setData] = useState<{
    overdue: Schedule[]; today: Schedule[]; rework: LogEntry[]; awaiting: LogEntry[]
  }>({ overdue: [], today: [], rework: [], awaiting: [] })
  const [rework, setRework] = useState<LogEntry | null>(null)
```

Import `LogEntry` and `VERIFY_LABEL` from `./types`.

- [ ] **Step 2: Add the rework card**

Add above the existing `Card` component:

```tsx
  // Rework leads the page: it is the only thing here that is already late AND already judged.
  // Amber, with the reason inline — the worker must not have to open anything to learn what failed.
  const ReworkCard = ({ l }: { l: LogEntry }) => (
    <div className="bg-amber-50 border border-amber-500 rounded-lg p-3 flex items-center gap-3">
      <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500 text-white font-semibold shrink-0">
        Rework{(l.attempt ?? 1) > 2 ? ` ×${(l.attempt ?? 1) - 1}` : ''}
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
        <div className="text-xs text-gray-400">Failed {fmtDate(l.verifiedAt)} by {l.verifiedByName || 'a verifier'}</div>
        <div className="text-[13px] text-amber-700 mt-1 font-medium">“{l.failReason}”</div>
      </div>
      <button onClick={() => setRework(l)}
        className="bg-emerald-600 text-white rounded-lg px-3 py-2 text-sm hover:bg-emerald-700 shrink-0">
        Redo
      </button>
    </div>
  )
```

- [ ] **Step 3: Render the new sections**

Replace the two `<Section .../>` lines with:

```tsx
      {data.rework.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-600">
            Needs rework · {data.rework.length}
          </div>
          <div className="space-y-2">{data.rework.map(l => <ReworkCard key={l._id} l={l} />)}</div>
        </div>
      )}

      <Section label="Overdue" items={data.overdue} tone="text-red-600" />
      <Section label="Due today" items={data.today} tone="text-gray-400" />

      {data.awaiting.length > 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
            Awaiting verification · {data.awaiting.length}
          </div>
          <div className="space-y-2">
            {data.awaiting.map(l => (
              <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 shrink-0">Sent</span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                  <div className="text-xs text-gray-400">
                    Recorded {fmtDate(l.performedAt)} · with the {ROLE_SHORT(l.verifyRole)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
```

Update the `empty` calculation:

```tsx
  const empty = !loading && data.overdue.length === 0 && data.today.length === 0
    && data.rework.length === 0 && data.awaiting.length === 0
```

- [ ] **Step 4: Wire the rework modal**

Add below the existing `{active && ...}` modal block:

```tsx
      {rework && (
        <LogEntryModal type={rework.type} reworkOf={rework._id}
          title={`Redo — ${rework.target || TYPE_LABEL[rework.type]}`}
          onClose={() => setRework(null)}
          onSaved={() => { setRework(null); load() }} />
      )}
```

Import `ROLE_SHORT` and `TYPE_LABEL` from `./types`.

- [ ] **Step 5: Verify the build and commit**

Run: `cd frontend && npm run build`
Expected: `✓ built`

```bash
git add frontend/src/compliance/MyCompliancePage.tsx
git commit -m "feat(compliance): rework and awaiting-verification sections on My Compliance"
```

---

### Task 8: The verify queue screen

**Files:**
- Create: `frontend/src/compliance/VerifyQueuePage.tsx`
- Modify: `frontend/src/App.tsx` (add the route)
- Modify: `frontend/src/nav/navItems.ts` (add the nav item)

**Interfaces:**
- Consumes: `GET /compliance/to-verify`, `POST /compliance/logs/:id/verify`

- [ ] **Step 1: Create the page**

Create `frontend/src/compliance/VerifyQueuePage.tsx`:

```tsx
import { useEffect, useState, useCallback } from 'react'
import { BadgeCheck, Loader2 } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import type { LogEntry } from './types'
import { TYPE_PILL, TYPE_LABEL, fmtDate } from './types'

// Work recorded by other people, waiting on a role this user holds. The verifier sees WHAT was
// attested — ticks, answers, photos — not just a title, because a pass on a title alone is a
// rubber stamp. A fail cannot be submitted without a reason: it becomes the worker's instruction.
export default function VerifyQueuePage() {
  const [items, setItems] = useState<LogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [failing, setFailing] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try { setItems((await apiGet<{ items: LogEntry[] }>('/compliance/to-verify')).items) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const decide = async (id: string, decision: 'pass' | 'fail', failReason?: string) => {
    setBusy(id); setErr(null)
    try {
      await apiPost(`/compliance/logs/${id}/verify`, { decision, failReason })
      setFailing(null); setReason('')
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) } finally { setBusy(null) }
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">To verify</h1>
      <p className="text-sm text-gray-500 mb-5">
        Work recorded by others, waiting on your sign-off. You cannot verify your own work.
      </p>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && items.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <BadgeCheck className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">Nothing waiting on you.</div>
        </div>
      )}
      {err && <div className="text-sm text-red-600 mb-3">{err}</div>}

      <div className="space-y-3">
        {items.map(l => (
          <div key={l._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[l.type]}`}>
                {TYPE_LABEL[l.type].split(' ')[0]}
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm">{l.target || TYPE_LABEL[l.type]}</div>
                <div className="text-xs text-gray-400">
                  {l.performedByName || 'Worker'} · recorded {fmtDate(l.performedAt)}
                  {(l.attempt ?? 1) > 1 ? ` · attempt ${l.attempt}` : ''}
                </div>
              </div>
            </div>

            {(l.checklist?.length || l.answers?.length) ? (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {l.checklist?.map((c, i) => (
                  <span key={`c${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    c.checked ? 'bg-gray-100 text-gray-500' : 'bg-amber-100 text-amber-700'}`}>
                    {c.checked ? '✓' : '✕'} {c.label}
                  </span>
                ))}
                {l.answers?.map((a, i) => (
                  <span key={`a${i}`} className={`text-[11px] px-2 py-0.5 rounded-full ${
                    a.answer === 'yes' ? 'bg-gray-100 text-gray-500'
                      : a.answer === 'no' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                    {a.label} — {a.answer === '' ? 'unanswered' : a.answer === 'yes' ? 'Yes' : 'No'}
                  </span>
                ))}
              </div>
            ) : null}

            {l.notes && <div className="text-sm text-gray-500 mt-2">{l.notes}</div>}

            {l.photos && l.photos.length > 0 && (
              <div className="flex gap-1.5 mt-2">
                {l.photos.slice(0, 4).map((p, i) => (
                  <a key={i} href={p.url} target="_blank" rel="noreferrer"
                    className="w-11 h-11 rounded border border-gray-200 overflow-hidden bg-gray-50">
                    <img src={p.url} alt="evidence" className="w-full h-full object-cover"
                      onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
                  </a>
                ))}
              </div>
            )}

            {failing === l._id ? (
              <div className="mt-3">
                <label className="text-xs font-medium text-red-600 block">Why did it fail? — required</label>
                <textarea className="border border-red-300 rounded-lg px-2.5 py-2 text-sm w-full mt-1" rows={2}
                  value={reason} onChange={e => setReason(e.target.value)}
                  placeholder="What was wrong, and what should be redone" />
                <div className="text-[11px] text-gray-400 mt-0.5">The worker sees this on their rework item.</div>
                <div className="flex gap-2 mt-2">
                  <button onClick={() => { setFailing(null); setReason('') }}
                    className="flex-1 border border-gray-200 rounded-lg py-2 text-sm hover:bg-gray-50">Cancel</button>
                  <button disabled={!reason.trim() || busy === l._id}
                    onClick={() => decide(l._id, 'fail', reason.trim())}
                    className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">
                    Fail &amp; send back
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2 mt-3">
                <button disabled={busy === l._id} onClick={() => decide(l._id, 'pass')}
                  className="flex-1 bg-emerald-600 text-white rounded-lg py-2 text-sm hover:bg-emerald-700 disabled:opacity-60 flex items-center justify-center gap-1.5">
                  {busy === l._id ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Pass
                </button>
                <button onClick={() => { setFailing(l._id); setReason('') }}
                  className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm hover:bg-red-700">Fail</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Add the route**

In `frontend/src/App.tsx`, import and add alongside the other compliance routes:

```tsx
import VerifyQueuePage from './compliance/VerifyQueuePage'
// …
<Route path="/compliance/verify" element={<VerifyQueuePage />} />
```

- [ ] **Step 3: Add the nav item**

In `frontend/src/nav/navItems.ts`, add to the `Work` section immediately after `My Compliance`:

```ts
      { label: 'To Verify', path: '/compliance/verify', icon: BadgeCheck, roles: VERIFIER_ROLES },
```

Add the constant next to `COMPLIANCE_MGR`:

```ts
// Roles that can appear as a verifier in the ladder (services/complianceVerify.ts LADDER values).
const VERIFIER_ROLES: Role[] = ['supervisor', 'ops_manager', 'plant_manager']
```

Import `BadgeCheck` from `lucide-react` in that file.

- [ ] **Step 4: Verify the build and commit**

Run: `cd frontend && npm run build`
Expected: `✓ built`

```bash
git add frontend/src/compliance/VerifyQueuePage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(compliance): supervisor verify queue screen"
```

---

### Task 9: The nav badge

**Files:**
- Create: `frontend/src/compliance/useComplianceBadge.ts`
- Modify: `frontend/src/nav/navItems.ts` (add `badgeKey` to the two items)
- Modify: `frontend/src/components/NavDrawer.tsx` (render counts)

**Interfaces:**
- Consumes: `GET /compliance/badge` → `{ rework, toVerify }`
- Produces: `useComplianceBadge(): { rework: number; toVerify: number }`

- [ ] **Step 1: Create the hook**

Create `frontend/src/compliance/useComplianceBadge.ts`:

```ts
import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'

export interface ComplianceBadge { rework: number; toVerify: number }

// Nav badge counts. Polled on a slow interval — this is an ambient indicator, not a live feed, and
// a tight poll on every page would cost more than the signal is worth. Refreshes on window focus so
// coming back to the tab after doing the work clears it.
export function useComplianceBadge(): ComplianceBadge {
  const { user } = useAuth()
  const [badge, setBadge] = useState<ComplianceBadge>({ rework: 0, toVerify: 0 })

  useEffect(() => {
    if (!user) return
    let alive = true
    const load = async () => {
      try {
        const b = await apiGet<ComplianceBadge>('/compliance/badge')
        if (alive) setBadge(b)
      } catch { /* an ambient badge must never surface an error to the user */ }
    }
    load()
    const timer = setInterval(load, 120_000)
    window.addEventListener('focus', load)
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', load) }
  }, [user])

  return badge
}
```

- [ ] **Step 2: Tag the nav items**

In `frontend/src/nav/navItems.ts`, add an optional field to the `NavItem` interface:

```ts
  badgeKey?: 'rework' | 'toVerify'
```

Then set it on the two items:

```ts
      { label: 'My Compliance', path: '/compliance', icon: ClipboardCheck, roles: ALL_ROLES, badgeKey: 'rework' },
      { label: 'To Verify', path: '/compliance/verify', icon: BadgeCheck, roles: VERIFIER_ROLES, badgeKey: 'toVerify' },
```

(Keep whatever icon `My Compliance` currently uses — do not change it.)

- [ ] **Step 3: Render the badge**

In `frontend/src/components/NavDrawer.tsx`, import the hook and call it near the top of the component:

```tsx
import { useComplianceBadge } from '../compliance/useComplianceBadge'
// …
  const badge = useComplianceBadge()
```

Where a leaf nav item is rendered, add the count after the label. Find the element that renders `item.label` and append:

```tsx
                {item.badgeKey && badge[item.badgeKey] > 0 && (
                  <span className={`ml-auto text-[11px] font-bold text-white rounded-full min-w-[19px] h-[19px] px-1.5 grid place-items-center ${
                    item.badgeKey === 'rework' ? 'bg-amber-500' : 'bg-indigo-600'}`}>
                    {badge[item.badgeKey]}
                  </span>
                )}
```

- [ ] **Step 4: Verify the build and commit**

Run: `cd frontend && npm run build`
Expected: `✓ built`

```bash
git add frontend/src/compliance/useComplianceBadge.ts frontend/src/nav/navItems.ts frontend/src/components/NavDrawer.tsx
git commit -m "feat(compliance): nav badge for rework and pending verifications"
```

---

## Phase 3 — Incidents

### Task 10: Incident model + create route

**Files:**
- Modify: `backend/src/models/ComplianceLog.ts`
- Modify: `backend/src/routes/compliance.ts` (`POST /logs` — permit incidents from any role)
- Modify: `backend/src/services/compliance.ts` (add `pickIncident`)
- Test: `backend/src/test-compliance-verify-routes.ts` (append)

**Interfaces:**
- Produces: `pickIncident(raw: any): { urgency: string; location: string } | null`; `POST /compliance/logs` with `{ isIncident: true, type, incident: { urgency, location }, notes, photos }` from any authenticated role.

- [ ] **Step 1: Write the failing test**

Append to `backend/src/test-compliance-verify-routes.ts`:

```ts
describe('incident reporting', () => {
  it('ANY role may report an incident, and it routes up the same ladder', async () => {
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'maintenance', isIncident: true,
      incident: { urgency: 'attention', location: 'Packing hall — conveyor 2' },
      notes: 'Sifter making a grinding noise since this morning.',
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ isIncident: true, performedBy: 'packer-1' }).lean()
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('supervisor')
    expect(log.incident.urgency).toBe('attention')
    expect(log.incident.location).toBe('Packing hall — conveyor 2')
    expect(log.scheduleId).toBeFalsy()
  })

  it('rejects an unknown urgency rather than storing junk', async () => {
    const res = await as(packer).post('/api/compliance/logs').send({
      type: 'hygiene', isIncident: true, incident: { urgency: 'catastrophic', location: 'X' },
    })
    expect(res.status).toBe(400)
  })

  it('a NON-incident ad-hoc entry is still managerial', async () => {
    expectDenied(await as(packer).post('/api/compliance/logs').send({ type: 'maintenance', notes: 'x' }), [403])
  })

  it('a stop-work incident raises a live alarm immediately', async () => {
    const SystemFlag = (await import('./models/SystemFlag')).default
    await as(packer).post('/api/compliance/logs').send({
      type: 'hygiene', isIncident: true,
      incident: { urgency: 'stop_work', location: 'Mill floor' }, notes: 'Oil leak onto the line.',
    })
    const flag: any = await SystemFlag.findOne({ orgId: ORG, type: 'compliance_incident' }).lean()
    expect(flag).toBeTruthy()
    expect(flag.severity).toBe('critical')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts -t 'incident reporting'`
Expected: FAIL — 403, a packer cannot create an entry without a schedule

- [ ] **Step 3: Add the model fields**

In `backend/src/models/ComplianceLog.ts`, add after the `attempt` field:

```ts
  // ── incidents ───────────────────────────────────────────────────────────────
  // A report, not a work request: something a worker noticed outside their scheduled work. No
  // assignee and no due date by design — a manager turns it into a PO or a schedule if it needs
  // doing. Reuses `type` (maintenance = needs repair, hygiene = spill, pest = sighting) and `notes`.
  isIncident: { type: Boolean, default: false },
  incident: {
    urgency: { type: String, enum: ['note', 'attention', 'stop_work', ''], default: '' },
    location: { type: String, default: '' },
  },
```

- [ ] **Step 4: Add the allowlist helper**

Append to `backend/src/services/compliance.ts`:

```ts
export const INCIDENT_URGENCIES = ['note', 'attention', 'stop_work'] as const

// Incident payload allowlist. Returns null when the shape is invalid so the route can 400 rather
// than silently storing an empty incident that nobody can triage.
export function pickIncident(raw: any): { urgency: string; location: string } | null {
  const urgency = raw?.urgency
  if (!(INCIDENT_URGENCIES as readonly string[]).includes(urgency)) return null
  return {
    urgency,
    location: typeof raw?.location === 'string' ? raw.location.trim().slice(0, 160) : '',
  }
}
```

- [ ] **Step 5: Permit incidents in the create route**

In `backend/src/routes/compliance.ts`, import `pickIncident` from `../services/compliance`.

Replace the ad-hoc guard — the `} else if (!canManage(res)) {` branch — with:

```ts
    } else if (b.isIncident) {
      // An incident is a REPORT, open to every role: the person who spots a problem is usually not
      // the person authorised to log managerial work.
      incident = pickIncident(b.incident)
      if (!incident) return res.status(400).json({ error: 'invalid_value' })
    } else if (!canManage(res)) {
      // A non-incident entry with no schedule is a managerial ad-hoc action.
      return res.status(403).json({ error: 'forbidden' })
    }
```

Declare `let incident: { urgency: string; location: string } | null = null` beside the `let schedule` declaration.

In the `doc` object, add:

```ts
      isIncident: !!incident,
      incident: incident ?? undefined,
```

And set the incident's location as the target, so registers and dashboards read it uniformly. Replace the `target:` line with:

```ts
      target: (schedule?.get('target') || incident?.location
        || (typeof b.target === 'string' ? b.target.trim().slice(0, 160) : '')) as string,
```

In the verification block, incidents always route via the ladder (there is no schedule to read `requiresVerify` from):

```ts
    const requiresVerify = incident ? true : !!schedule?.get('requiresVerify')
```

- [ ] **Step 6: Raise the live alarm for stop-work**

After `const log = await ComplianceLog.create(doc)`, add:

```ts
    // Stop-work cannot wait for the nightly sweep — that is the entire meaning of the level.
    if (incident?.urgency === 'stop_work') {
      await emitFlag({
        orgId, type: 'compliance_incident', source: 'compliance', severity: 'critical',
        audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'],
        message: `STOP WORK — ${incident.location || type} reported by ${res.locals.displayName || 'a worker'}: ${doc.notes || 'no detail given'}`,
        payload: { logId: String(log._id), type, urgency: incident.urgency },
        createdBy: res.locals.uid,
      })
    }
```

- [ ] **Step 7: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-verify-routes.ts`
Expected: PASS — 19 tests

- [ ] **Step 8: Typecheck and commit**

```bash
cd backend && npx vitest run src/test-compliance-routes-contract.ts && npx tsc --noEmit
git add backend/src/models/ComplianceLog.ts backend/src/routes/compliance.ts backend/src/services/compliance.ts backend/src/test-compliance-verify-routes.ts
git commit -m "feat(compliance): incident reporting open to every role with stop-work alarm"
```

---

### Task 11: The incident form

**Files:**
- Create: `frontend/src/compliance/IncidentPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/nav/navItems.ts`

- [ ] **Step 1: Create the page**

Create `frontend/src/compliance/IncidentPage.tsx`:

```tsx
import { useState } from 'react'
import { Camera, Loader2, Send } from 'lucide-react'
import { apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadCompliancePhoto } from './photoUpload'
import type { ComplianceType } from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white w-full'
const lbl = 'text-xs font-medium text-gray-500 block'

// Incident types are the SAME three the registers use, worded for reporting rather than completion.
// "Maintenance" here means needs-repair, not I-serviced-it — the wording carries that.
const KINDS: { value: ComplianceType; label: string }[] = [
  { value: 'maintenance', label: 'Something needs repair — machine, fitting, structure' },
  { value: 'hygiene', label: 'Spill or contamination — needs cleaning' },
  { value: 'pest', label: 'Pest sign or sighting' },
]
const URGENCIES = [
  { value: 'note', label: 'Note it' },
  { value: 'attention', label: 'Needs attention' },
  { value: 'stop_work', label: 'Stop work' },
]

export default function IncidentPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [type, setType] = useState<ComplianceType>('maintenance')
  const [urgency, setUrgency] = useState('attention')
  const [location, setLocation] = useState('')
  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const submit = async () => {
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      await apiPost('/compliance/logs', {
        type, isIncident: true, incident: { urgency, location }, notes, photos,
      })
      setDone(true)
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  if (done) return (
    <div className="max-w-lg mx-auto px-4 py-16 text-center">
      <div className="text-4xl mb-3">✅</div>
      <h1 className="text-lg font-bold mb-1">Reported</h1>
      <p className="text-sm text-gray-500 mb-5">Your supervisor will review it. Thanks for flagging it.</p>
      <button onClick={() => { setDone(false); setLocation(''); setNotes(''); setFiles([]); setSaving(false) }}
        className="border border-gray-200 rounded-lg px-4 py-2 text-sm hover:bg-gray-50">Report another</button>
    </div>
  )

  return (
    <div className="max-w-lg mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Report an incident</h1>
      <p className="text-sm text-gray-500 mb-5">
        Something you noticed that isn’t part of your scheduled work. Reporting it is enough — you don’t have to fix it.
      </p>

      <div className="space-y-3">
        <label className={lbl}>What kind?
          <select className={`${inp} mt-0.5`} value={type} onChange={e => setType(e.target.value as ComplianceType)}>
            {KINDS.map(k => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
        </label>

        <label className={lbl}>Where?
          <input className={`${inp} mt-0.5`} placeholder="e.g. Packing hall — near conveyor 2"
            value={location} onChange={e => setLocation(e.target.value)} />
        </label>

        <label className={lbl}>What did you see?
          <textarea className={`${inp} mt-0.5`} rows={3} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>

        <div>
          <span className={lbl}>How urgent?</span>
          <div className="flex gap-1.5 mt-1">
            {URGENCIES.map(u => (
              <button key={u.value} type="button" onClick={() => setUrgency(u.value)}
                className={`flex-1 py-2 rounded-lg text-xs font-medium border ${
                  urgency === u.value
                    ? u.value === 'stop_work' ? 'bg-red-600 text-white border-red-600' : 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-white border-gray-200 text-gray-600'}`}>
                {u.label}
              </button>
            ))}
          </div>
          {urgency === 'stop_work' &&
            <div className="text-[11px] text-red-600 mt-1">This raises an immediate alarm for all managers.</div>}
        </div>

        <div>
          <span className={lbl}>Photos</span>
          <label className="mt-1 flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-3 text-sm text-gray-600 cursor-pointer hover:bg-gray-50">
            <Camera className="w-4 h-4" /> Take / attach photo
            <input type="file" accept="image/*" capture="environment" multiple className="hidden"
              onChange={e => setFiles(f => [...f, ...Array.from(e.target.files ?? [])].slice(0, 6))} />
          </label>
          {files.length > 0 && <div className="text-xs text-gray-500 mt-1">{files.length} attached</div>}
        </div>

        {err && <div className="text-sm text-red-600">{err}</div>}

        <button onClick={submit} disabled={saving || !notes.trim()}
          className="w-full bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-medium hover:bg-indigo-700 disabled:opacity-60 flex items-center justify-center gap-2">
          {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> Reporting…</> : <><Send className="w-4 h-4" /> Report it</>}
        </button>
        <div className="text-[11px] text-gray-400 text-center">Goes to your supervisor to review.</div>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Route and nav**

In `frontend/src/App.tsx`:

```tsx
import IncidentPage from './compliance/IncidentPage'
// …
<Route path="/compliance/incident" element={<IncidentPage />} />
```

In `frontend/src/nav/navItems.ts`, after `My Compliance`:

```ts
      { label: 'Report an Incident', path: '/compliance/incident', icon: AlertOctagon, roles: ALL_ROLES },
```

Import `AlertOctagon` from `lucide-react`.

- [ ] **Step 3: Verify the build and commit**

Run: `cd frontend && npm run build`
Expected: `✓ built`

```bash
git add frontend/src/compliance/IncidentPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(compliance): incident reporting form open to every role"
```

---

## Phase 4 — Alarms, dashboard & summary

### Task 12: Rewrite the sweep — per-person fail, unverified, repeat fail

**Files:**
- Modify: `backend/src/services/complianceSweep.ts`
- Test: `backend/src/test-compliance-sweep.ts` (create)

**Interfaces:**
- Produces: `complianceOverdueSweep(orgId, now?)` returning `{ orgId, day, overdue, byType, unverified, repeatFails, flagged }`.

**Behaviour change:** the consolidated `compliance_overdue` warning is REPLACED by one `compliance_fail` per person+schedule. Per decision 10 — one condition, one alarm. This makes overdue louder and named rather than a single count.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-compliance-sweep.ts`:

```ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import SystemFlag from './models/SystemFlag'
import User from './models/User'
import { complianceOverdueSweep } from './services/complianceSweep'
import { istStartOfToday } from './services/compliance'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000
let ORG = ''

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  await User.create({
    orgId: ORG, firebaseUid: 'sweep-packer', email: 'p@x.test', displayName: 'Sweep Packer',
    roles: ['packer'], isActive: true,
  })
})

describe('sweep raises a NAMED alarm per skipped item, not one count', () => {
  it('an overdue individually-assigned schedule raises compliance_fail naming the person', async () => {
    await ComplianceSchedule.create({
      orgId: ORG, type: 'hygiene', title: 'Skipped clean', frequency: 'daily',
      assignedTo: 'sweep-packer', assignedToName: 'Sweep Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.overdue).toBeGreaterThanOrEqual(1)

    const flags = await SystemFlag.find({ orgId: ORG, type: 'compliance_fail', status: 'open' }).lean()
    expect(flags.length).toBeGreaterThanOrEqual(1)
    expect(flags.some((f: any) => f.message.includes('Sweep Packer'))).toBe(true)
    // The consolidated warning must NOT also fire — one condition, one alarm.
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_overdue', status: 'open' })).toBe(0)
  })

  it('is idempotent — running twice does not double the alarms', async () => {
    await complianceOverdueSweep(ORG)
    const first = await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_fail', status: 'open' })
    await complianceOverdueSweep(ORG)
    const second = await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_fail', status: 'open' })
    expect(second).toBe(first)
  })

  it('flags an entry left awaiting verification for more than a day', async () => {
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', target: 'Stale zone', performedAt: new Date(Date.now() - 2 * dayMs),
      performedBy: 'sweep-packer', performedByName: 'Sweep Packer', createdBy: 'sweep-packer',
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.unverified).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_unverified', status: 'open' })).toBeGreaterThanOrEqual(1)
  })

  it('does NOT flag an entry awaiting verification for only an hour', async () => {
    const org2 = await makeOrg()
    await ComplianceLog.create({
      orgId: org2, type: 'hygiene', target: 'Fresh', performedAt: new Date(Date.now() - 3600 * 1000),
      performedBy: 'x', createdBy: 'x', requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(org2)
    expect(r.unverified).toBe(0)
  })

  it('flags work that has failed twice — that is a training or equipment problem', async () => {
    const org3 = await makeOrg()
    await ComplianceLog.create({
      orgId: org3, type: 'hygiene', target: 'Repeat zone', performedAt: new Date(),
      performedBy: 'y', performedByName: 'Repeat Worker', createdBy: 'y',
      requiresVerify: true, verifyState: 'failed', failReason: 'again', attempt: 2,
    })
    const r = await complianceOverdueSweep(org3)
    expect(r.repeatFails).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: org3, type: 'compliance_repeat_fail', status: 'open' })).toBeGreaterThanOrEqual(1)
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-sweep.ts`
Expected: FAIL — `compliance_fail` count is 0; the old sweep raises `compliance_overdue`

- [ ] **Step 3: Rewrite the sweep**

In `backend/src/services/complianceSweep.ts`, extend the result interface:

```ts
export interface ComplianceSweepResult {
  orgId: string
  day: string
  overdue: number
  byType: Record<ComplianceType, number>
  unverified: number
  repeatFails: number
  flagged: boolean
}
```

Add this helper above `complianceOverdueSweep`:

```ts
// One open flag per (type, key) per IST day. Re-running the sweep updates the existing flag rather
// than stacking duplicates — the cron runs nightly and may be re-run by hand during an incident.
async function upsertFlag(opts: {
  orgId: string; type: string; key: string; day: string
  severity: 'info' | 'warning' | 'critical'; message: string; payload: Record<string, unknown>
}) {
  const existing = await SystemFlag.findOne({
    orgId: opts.orgId, type: opts.type, 'payload.key': opts.key, 'payload.day': opts.day,
  })
  const payload = { ...opts.payload, key: opts.key, day: opts.day }
  if (existing) {
    existing.set({ message: opts.message, severity: opts.severity, status: 'open', payload })
    await existing.save()
    return
  }
  await emitFlag({
    orgId: opts.orgId, type: opts.type, source: 'compliance', severity: opts.severity,
    audience: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'],
    message: opts.message, payload,
  })
}
```

Replace the entire flag-raising block at the end of `complianceOverdueSweep` (everything from `const existing = await SystemFlag.findOne(...)` to `return { orgId, day, overdue, byType, flagged }`) with:

```ts
  // ── 1. Skipped work: one NAMED alarm per person+schedule. This replaces the old consolidated
  // "N activities overdue" warning. A count is not actionable; "Sweep Packer skipped the sifter
  // clean" is. Retention-exempt (compliance_fail), so it stays open until a human clears it.
  for (const item of overdueItems) {
    await upsertFlag({
      orgId, type: 'compliance_fail', key: `${item.scheduleId}|${item.uid}`, day,
      severity: 'warning',
      message: `${item.who} did not do "${item.title}" (due ${item.dueLabel}).`,
      payload: { scheduleId: item.scheduleId, uid: item.uid, complianceType: item.type, reason: 'not_done' },
    })
  }

  // ── 2. Sign-off that nobody actioned. A verification left sitting is exactly the silent failure
  // this whole flow exists to prevent, so it gets its own alarm after a full day.
  const staleCutoff = new Date(now.getTime() - 24 * 3600 * 1000)
  const stale = await ComplianceLog.find({
    orgId, verifyState: 'awaiting', performedAt: { $lt: staleCutoff },
  }).select('target type performedByName verifyRole performedAt').lean()
  for (const l of stale as any[]) {
    await upsertFlag({
      orgId, type: 'compliance_unverified', key: String(l._id), day, severity: 'warning',
      message: `"${l.target || l.type}" recorded by ${l.performedByName || 'a worker'} is still waiting on the ${l.verifyRole?.replace('_', ' ') || 'verifier'}.`,
      payload: { logId: String(l._id), verifyRole: l.verifyRole },
    })
  }

  // ── 3. Repeat failure. One fail is normal; the same work failing twice is a training or
  // equipment problem, and a different conversation from "redo it".
  const repeats = await ComplianceLog.find({
    orgId, verifyState: 'failed', attempt: { $gte: 2 },
  }).select('target type performedByName attempt failReason').lean()
  for (const l of repeats as any[]) {
    await upsertFlag({
      orgId, type: 'compliance_repeat_fail', key: String(l._id), day, severity: 'critical',
      message: `"${l.target || l.type}" has failed ${l.attempt} times — ${l.performedByName || 'the worker'} may need support. Last reason: ${l.failReason}`,
      payload: { logId: String(l._id), attempt: l.attempt },
    })
  }

  return { orgId, day, overdue, byType, unverified: stale.length, repeatFails: repeats.length, flagged: overdue > 0 }
```

Now populate `overdueItems`. **Declare it immediately after the `byType` declaration near the top of the function**, before either counting loop runs — the block above consumes it. In the two counting loops, alongside incrementing `byType`, collect the detail. Change the individually-assigned query to select more fields and push:

```ts
  const overdueItems: { scheduleId: string; uid: string; who: string; title: string; type: ComplianceType; dueLabel: string }[] = []

  const indivOverdue = await ComplianceSchedule.find({
    orgId, active: true, assignedRole: { $in: [null, ''] }, nextDueAt: { $lt: start },
  }).select('type title assignedTo assignedToName nextDueAt').lean()
  for (const d of indivOverdue as any[]) {
    byType[d.type as ComplianceType]++
    overdueItems.push({
      scheduleId: String(d._id), uid: d.assignedTo || 'unassigned',
      who: d.assignedToName || 'Nobody (unassigned)', title: d.title,
      type: d.type, dueLabel: new Date(d.nextDueAt).toISOString().slice(0, 10),
    })
  }
```

And in the role fan-out loop, inside `if (due < start) { ... }`:

```ts
        if (due < start) {
          byType[s.type as ComplianceType]++
          overdueItems.push({
            scheduleId: String(s._id), uid: u.firebaseUid,
            who: u.displayName || u.firebaseUid, title: s.title,
            type: s.type, dueLabel: due.toISOString().slice(0, 10),
          })
        }
```

Change the user query to include the name: `.select('firebaseUid displayName roles')`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-sweep.ts`
Expected: PASS — 5 tests

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/complianceSweep.ts backend/src/test-compliance-sweep.ts
git commit -m "feat(compliance): named per-person fail alarms, unverified and repeat-fail detection"
```

---

### Task 13: Dashboard aggregation

**Files:**
- Create: `backend/src/services/complianceDashboard.ts`
- Modify: `backend/src/routes/compliance.ts` (new `GET /dashboard`)
- Test: `backend/src/test-compliance-dashboard.ts` (create)

**Interfaces:**
- Produces:
  ```ts
  export interface ComplianceSummary {
    dueCount: number; doneCount: number; completionPct: number | null
    notDone: number; awaiting: number; awaitingStale: number
    failed: number; repeatFailed: number
    incidents: { total: number; byType: Record<ComplianceType, number> }
  }
  export interface AttentionRow { logId?: string; scheduleId?: string; label: string; who: string; state: string; ageHours: number }
  export interface PersonRow { uid: string; name: string; assigned: number; done: number; failed: number; notDone: number }
  export async function complianceSummary(orgId: string, from: Date, to: Date): Promise<ComplianceSummary>
  export async function attentionRows(orgId: string, now: Date): Promise<AttentionRow[]>
  export async function byPerson(orgId: string, from: Date, to: Date): Promise<PersonRow[]>
  ```

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-compliance-dashboard.ts`:

```ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import { complianceSummary, attentionRows } from './services/complianceDashboard'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000
let ORG = ''
const from = new Date(Date.now() - 7 * dayMs)
const to = new Date(Date.now() + dayMs)

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  const base = { orgId: ORG, type: 'hygiene' as const, createdBy: 'u1', performedBy: 'u1', performedByName: 'Worker One' }
  await ComplianceLog.create([
    { ...base, target: 'A', performedAt: new Date(), verifyState: 'passed', requiresVerify: true },
    { ...base, target: 'B', performedAt: new Date(), verifyState: 'not_required' },
    { ...base, target: 'C', performedAt: new Date(Date.now() - 2 * dayMs), verifyState: 'awaiting', requiresVerify: true, verifyRole: 'supervisor' },
    { ...base, target: 'D', performedAt: new Date(), verifyState: 'failed', failReason: 'x', attempt: 2, requiresVerify: true },
    { ...base, target: 'E', performedAt: new Date(), isIncident: true, incident: { urgency: 'attention', location: 'E' } },
  ])
})

describe('compliance dashboard aggregation', () => {
  it('counts done, awaiting, failed and incidents within the window', async () => {
    const s = await complianceSummary(ORG, from, to)
    expect(s.doneCount).toBe(2)        // passed + not_required
    expect(s.awaiting).toBe(1)
    expect(s.failed).toBe(1)
    expect(s.repeatFailed).toBe(1)     // attempt >= 2
    expect(s.incidents.total).toBe(1)
    expect(s.incidents.byType.hygiene).toBe(1)
  })

  it('excludes work outside the window', async () => {
    const narrow = new Date(Date.now() - 3600 * 1000)
    const s = await complianceSummary(ORG, narrow, to)
    expect(s.awaiting).toBe(0)         // the awaiting entry is 2 days old
  })

  it('sorts the attention list oldest first — age is the problem, not the count', async () => {
    const rows = await attentionRows(ORG, new Date())
    expect(rows.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].ageHours).toBeGreaterThanOrEqual(rows[i].ageHours)
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-compliance-dashboard.ts`
Expected: FAIL — `Cannot find module './services/complianceDashboard'`

- [ ] **Step 3: Write the service**

Create `backend/src/services/complianceDashboard.ts`:

```ts
import ComplianceLog from '../models/ComplianceLog'
import ComplianceSchedule from '../models/ComplianceSchedule'
import { COMPLIANCE_TYPES, type ComplianceType } from './compliance'

export interface ComplianceSummary {
  dueCount: number
  doneCount: number
  completionPct: number | null
  notDone: number
  awaiting: number
  awaitingStale: number
  failed: number
  repeatFailed: number
  incidents: { total: number; byType: Record<ComplianceType, number> }
}

export interface AttentionRow {
  logId?: string
  label: string
  who: string
  state: 'repeat_fail' | 'failed' | 'awaiting' | 'not_done'
  ageHours: number
}

export interface PersonRow {
  uid: string; name: string; assigned: number; done: number; failed: number; notDone: number
}

const emptyByType = (): Record<ComplianceType, number> => ({ maintenance: 0, hygiene: 0, pest: 0 })

// Everything recorded inside the window, bucketed by verification state. "Done" deliberately counts
// both passed AND not_required — work on a schedule that needs no sign-off is genuinely finished,
// and excluding it would make completion look artificially bad.
export async function complianceSummary(orgId: string, from: Date, to: Date): Promise<ComplianceSummary> {
  const logs = await ComplianceLog.find({ orgId, performedAt: { $gte: from, $lt: to } })
    .select('verifyState attempt isIncident type performedAt').lean()

  const incidents = { total: 0, byType: emptyByType() }
  let doneCount = 0, awaiting = 0, awaitingStale = 0, failed = 0, repeatFailed = 0
  const staleCutoff = Date.now() - 24 * 3600 * 1000

  for (const l of logs as any[]) {
    if (l.isIncident) { incidents.total++; incidents.byType[l.type as ComplianceType]++ }
    switch (l.verifyState) {
      case 'passed': case 'not_required': doneCount++; break
      case 'awaiting':
        awaiting++
        if (+new Date(l.performedAt) < staleCutoff) awaitingStale++
        break
      case 'failed':
        failed++
        if ((Number(l.attempt) || 1) >= 2) repeatFailed++
        break
    }
  }

  // Skipped work is read from schedules, not logs — by definition there is no log for work nobody did.
  const notDone = await ComplianceSchedule.countDocuments({ orgId, active: true, nextDueAt: { $lt: to } })
  const dueCount = doneCount + notDone
  return {
    dueCount, doneCount,
    completionPct: dueCount > 0 ? Math.round((doneCount / dueCount) * 100) : null,
    notDone, awaiting, awaitingStale, failed, repeatFailed, incidents,
  }
}

// The only actionable panel on the dashboard. Sorted by AGE because a two-day-old unverified item is
// the problem — the count alone tells a manager nothing about what to pick up first.
export async function attentionRows(orgId: string, now: Date): Promise<AttentionRow[]> {
  const rows: AttentionRow[] = []
  const hours = (d: any) => Math.max(0, Math.round((now.getTime() - +new Date(d)) / 3600_000))

  const failed = await ComplianceLog.find({ orgId, verifyState: 'failed' })
    .select('target type performedByName attempt verifiedAt').sort({ verifiedAt: 1 }).limit(50).lean()
  for (const l of failed as any[]) {
    rows.push({
      logId: String(l._id), label: l.target || l.type, who: l.performedByName || '—',
      state: (Number(l.attempt) || 1) >= 2 ? 'repeat_fail' : 'failed', ageHours: hours(l.verifiedAt),
    })
  }

  const awaiting = await ComplianceLog.find({ orgId, verifyState: 'awaiting' })
    .select('target type performedByName performedAt verifyRole').sort({ performedAt: 1 }).limit(50).lean()
  for (const l of awaiting as any[]) {
    rows.push({
      logId: String(l._id), label: l.target || l.type,
      who: `${l.performedByName || '—'} → ${String(l.verifyRole || '').replace('_', ' ')}`,
      state: 'awaiting', ageHours: hours(l.performedAt),
    })
  }

  return rows.sort((a, b) => b.ageHours - a.ageHours).slice(0, 25)
}

// Per-person completion inside the window. Deliberately plain numbers: this is a performance surface
// and the figures must be checkable against the register.
export async function byPerson(orgId: string, from: Date, to: Date): Promise<PersonRow[]> {
  const grouped = await ComplianceLog.aggregate([
    { $match: { orgId, performedAt: { $gte: from, $lt: to }, performedBy: { $nin: [null, ''] } } },
    {
      $group: {
        _id: { uid: '$performedBy', name: '$performedByName' },
        assigned: { $sum: 1 },
        done: { $sum: { $cond: [{ $in: ['$verifyState', ['passed', 'not_required']] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$verifyState', 'failed'] }, 1, 0] } },
      },
    },
    { $sort: { assigned: -1 } },
    { $limit: 50 },
  ])
  return grouped.map((g: any) => ({
    uid: g._id.uid, name: g._id.name || g._id.uid,
    assigned: g.assigned, done: g.done, failed: g.failed,
    notDone: Math.max(0, g.assigned - g.done - g.failed),
  }))
}

export { COMPLIANCE_TYPES }
```

- [ ] **Step 4: Add the route**

In `backend/src/routes/compliance.ts`, import and add:

```ts
import { complianceSummary, attentionRows, byPerson } from '../services/complianceDashboard'

// Manager dashboard. Windowed like Daily Review so the date control is learned once. ₹ is NOT
// included here — maintenance cost is plant-manager-only everywhere else and would need gating.
router.get('/dashboard', requireAuth, async (req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const now = new Date()
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7))
    const to = new Date(now.getTime() + 24 * 3600 * 1000)
    const from = new Date(now.getTime() - days * 24 * 3600 * 1000)
    const [summary, attention, people] = await Promise.all([
      complianceSummary(orgId, from, to),
      attentionRows(orgId, now),
      byPerson(orgId, from, to),
    ])
    res.json({ days, summary, attention, people })
  } catch (err) {
    console.error('[compliance dashboard]', err)
    res.status(400).json({ error: 'compliance_dashboard_failed' })
  }
})
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd backend && npx vitest run src/test-compliance-dashboard.ts`
Expected: PASS — 3 tests

- [ ] **Step 6: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/complianceDashboard.ts backend/src/routes/compliance.ts backend/src/test-compliance-dashboard.ts
git commit -m "feat(compliance): windowed dashboard aggregation"
```

---

### Task 14: The dashboard page

**Files:**
- Create: `frontend/src/compliance/ComplianceDashboardPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/nav/navItems.ts`

- [ ] **Step 1: Create the page**

Create `frontend/src/compliance/ComplianceDashboardPage.tsx`:

```tsx
import { useEffect, useState, useCallback } from 'react'
import { apiGet } from '../api/client'

interface Summary {
  dueCount: number; doneCount: number; completionPct: number | null
  notDone: number; awaiting: number; awaitingStale: number
  failed: number; repeatFailed: number
  incidents: { total: number; byType: Record<string, number> }
}
interface AttentionRow { logId?: string; label: string; who: string; state: string; ageHours: number }
interface PersonRow { uid: string; name: string; assigned: number; done: number; failed: number; notDone: number }

const WINDOWS = [{ d: 1, label: 'Today' }, { d: 7, label: 'Last 7 days' }, { d: 30, label: 'Last 30 days' }]
const STATE_PILL: Record<string, string> = {
  repeat_fail: 'bg-red-100 text-red-700', failed: 'bg-red-100 text-red-700',
  awaiting: 'bg-amber-100 text-amber-700', not_done: 'bg-red-100 text-red-700',
}
const STATE_LABEL: Record<string, string> = {
  repeat_fail: 'Failed twice+', failed: 'Failed', awaiting: 'Awaiting verify', not_done: 'Not done',
}
const age = (h: number) => (h < 48 ? `${h}h` : `${Math.round(h / 24)}d`)

export default function ComplianceDashboardPage() {
  const [days, setDays] = useState(7)
  const [data, setData] = useState<{ summary: Summary; attention: AttentionRow[]; people: PersonRow[] } | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try { setData(await apiGet(`/compliance/dashboard?days=${days}`)) } finally { setLoading(false) }
  }, [days])
  useEffect(() => { load() }, [load])

  const s = data?.summary

  return (
    <div className="max-w-5xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Compliance</h1>
      <p className="text-sm text-gray-500 mb-4">Completion, sign-off and incidents across the window.</p>

      <div className="flex flex-wrap gap-1.5 mb-5">
        {WINDOWS.map(w => (
          <button key={w.d} onClick={() => setDays(w.d)}
            className={`text-[12.5px] px-3 py-1.5 rounded-full border ${
              days === w.d ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
            {w.label}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}

      {s && (
        <>
          <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(168px,1fr))' }}>
            <div className="bg-white border border-gray-200 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Completed</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">
                {s.completionPct ?? '—'}<span className="text-base text-gray-400">%</span>
              </div>
              <div className="text-xs text-gray-400">{s.doneCount} of {s.dueCount} due</div>
              <div className="h-1.5 rounded-full bg-gray-100 mt-2.5 overflow-hidden">
                <div className="h-full bg-emerald-600" style={{ width: `${s.completionPct ?? 0}%` }} />
              </div>
            </div>

            {/* Not done and Failed stay SEPARATE: one person skipped the work, the other did it
                badly. Those are different conversations. */}
            <div className="bg-white border border-red-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Not done</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{s.notDone}</div>
              <div className="text-xs text-gray-400">overdue schedules</div>
            </div>

            <div className="bg-white border border-amber-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Awaiting verification</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-amber-600">{s.awaiting}</div>
              <div className="text-xs text-gray-400">{s.awaitingStale} over 24h old</div>
            </div>

            <div className="bg-white border border-red-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Failed → rework</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{s.failed}</div>
              <div className="text-xs text-gray-400">{s.repeatFailed} failed twice+</div>
            </div>

            <div className="bg-white border border-gray-200 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Incidents</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">{s.incidents.total}</div>
              <div className="text-xs text-gray-400">
                {s.incidents.byType.maintenance} repair · {s.incidents.byType.hygiene} spill · {s.incidents.byType.pest} pest
              </div>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden mb-4">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center">
              <h3 className="text-sm font-semibold">Needs your attention</h3>
              <span className="ml-auto text-xs text-gray-400">Oldest first</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 520 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="text-left px-4 py-2.5 font-semibold">Item</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Who</th>
                    <th className="text-left px-4 py-2.5 font-semibold">State</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Age</th>
                  </tr>
                </thead>
                <tbody>
                  {data.attention.length === 0 && (
                    <tr><td colSpan={4} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing outstanding.</td></tr>
                  )}
                  {data.attention.map((r, i) => (
                    <tr key={i} className="border-t border-gray-100">
                      <td className="px-4 py-2.5">{r.label}</td>
                      <td className="px-4 py-2.5 text-gray-500">{r.who}</td>
                      <td className="px-4 py-2.5">
                        <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATE_PILL[r.state]}`}>{STATE_LABEL[r.state]}</span>
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-gray-500">{age(r.ageHours)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center">
              <h3 className="text-sm font-semibold">By person</h3>
              <span className="ml-auto text-xs text-gray-400">Within the window</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 520 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="text-left px-4 py-2.5 font-semibold">Person</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Recorded</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Done</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.people.map(p => (
                    <tr key={p.uid} className="border-t border-gray-100">
                      <td className="px-4 py-2.5">{p.name}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.assigned}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.done}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.failed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
```

- [ ] **Step 2: Route and nav**

In `frontend/src/App.tsx`:

```tsx
import ComplianceDashboardPage from './compliance/ComplianceDashboardPage'
// …
<Route path="/compliance/dashboard" element={<ComplianceDashboardPage />} />
```

In `frontend/src/nav/navItems.ts`, in the Compliance group alongside the registers:

```ts
      { label: 'Compliance Dashboard', path: '/compliance/dashboard', icon: LayoutDashboard, roles: COMPLIANCE_MGR },
```

- [ ] **Step 3: Verify the build and commit**

Run: `cd frontend && npm run build`
Expected: `✓ built`

```bash
git add frontend/src/compliance/ComplianceDashboardPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(compliance): manager dashboard with Daily-Review-style date window"
```

---

### Task 15: The Daily Review compliance tile

**Files:**
- Modify: `backend/src/services/dailyReview.ts`
- Create: `frontend/src/dailyreview/sections/ComplianceSummary.tsx`
- Modify: the Daily Review page that renders the section list
- Test: `backend/src/test-daily-review-compliance.ts` (create)

**Interfaces:**
- Produces: `DailyReviewPayload.compliance?: ComplianceTile` where
  ```ts
  export interface ComplianceTile { notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number }
  ```
  NOT value-gated — compliance is not ₹.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-daily-review-compliance.ts`:

```ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceLog from './models/ComplianceLog'
import { computeDailyReview } from './services/dailyReview'
import { makeOrg } from './test/http'

let ORG = ''

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  await ComplianceLog.create([
    { orgId: ORG, type: 'hygiene', target: 'A', performedAt: new Date(), performedBy: 'u', createdBy: 'u',
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor' },
    { orgId: ORG, type: 'hygiene', target: 'B', performedAt: new Date(), performedBy: 'u', createdBy: 'u',
      requiresVerify: true, verifyState: 'failed', failReason: 'x' },
  ])
})

describe('Daily Review carries a compliance tile', () => {
  it('is present WITHOUT the value gate — compliance is not money', async () => {
    const payload = await computeDailyReview(ORG, { includeValue: false })
    expect(payload.compliance).toBeTruthy()
    expect(payload.compliance!.awaiting).toBeGreaterThanOrEqual(1)
    expect(payload.compliance!.failed).toBeGreaterThanOrEqual(1)
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd backend && npx vitest run src/test-daily-review-compliance.ts`
Expected: FAIL — `expected undefined to be truthy`

- [ ] **Step 3: Add the tile to the payload**

In `backend/src/services/dailyReview.ts`, import and add the interface beside `CashTile`:

```ts
import { complianceSummary } from './complianceDashboard'

// Compliance standup tile. NOT bundled under the value gate — nothing here is ₹, and a supervisor
// doing the standup needs it as much as the plant manager does.
export interface ComplianceTile {
  notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number
}
```

Add to `DailyReviewPayload`:

```ts
  compliance?: ComplianceTile
```

In `computeDailyReview`, before the `if (opts.includeValue)` block:

```ts
  const cw = await complianceSummary(orgId, new Date(now.getTime() - 24 * 3600 * 1000), new Date(now.getTime() + 3600 * 1000))
  payload.compliance = {
    notDone: cw.notDone, awaiting: cw.awaiting, awaitingStale: cw.awaitingStale,
    failed: cw.failed, incidents: cw.incidents.total,
  }
```

- [ ] **Step 4: Create the frontend section**

Create `frontend/src/dailyreview/sections/ComplianceSummary.tsx`:

```tsx
import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'

export interface ComplianceTile {
  notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number
}

// Standup tile. Shows nothing when everything is clean — a permanently-present "0 problems" panel
// trains people to skip past this part of the page.
export default function ComplianceSummary({ tile }: { tile?: ComplianceTile }) {
  if (!tile) return null
  const total = tile.notDone + tile.awaiting + tile.failed
  if (total === 0 && tile.incidents === 0) return null

  const Stat = ({ n, label, tone }: { n: number; label: string; tone: string }) => (
    <div className="flex-1 min-w-[92px]">
      <div className={`text-2xl font-bold tabular-nums ${tone}`}>{n}</div>
      <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">{label}</div>
    </div>
  )

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 mb-4">
      <div className="flex items-center gap-2 mb-3">
        <ShieldCheck className="w-4 h-4 text-gray-400" />
        <h3 className="text-sm font-semibold">Compliance</h3>
        <Link to="/compliance/dashboard" className="ml-auto text-xs text-indigo-600 hover:underline">Open dashboard</Link>
      </div>
      <div className="flex flex-wrap gap-3">
        <Stat n={tile.notDone} label="Not done" tone={tile.notDone ? 'text-red-600' : 'text-gray-900'} />
        <Stat n={tile.awaiting} label="Awaiting verify" tone={tile.awaiting ? 'text-amber-600' : 'text-gray-900'} />
        <Stat n={tile.failed} label="Failed" tone={tile.failed ? 'text-red-600' : 'text-gray-900'} />
        <Stat n={tile.incidents} label="Incidents 24h" tone="text-gray-900" />
      </div>
      {tile.awaitingStale > 0 && (
        <div className="text-[12px] text-amber-600 mt-2.5">
          {tile.awaitingStale} sign-off{tile.awaitingStale > 1 ? 's have' : ' has'} been waiting over 24 hours.
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 5: Render it**

In `frontend/src/dailyreview/api.ts`, add to `DailyReviewPayload` (line 33):

```ts
export interface ComplianceTile {
  notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number
}
```

and inside the `DailyReviewPayload` interface body:

```ts
  compliance?: ComplianceTile
```

In `frontend/src/dailyreview/DailyReviewPage.tsx`, import and render it immediately after the risks section and before `CashSummary`:

```tsx
import ComplianceSummary from './sections/ComplianceSummary'
// …
<ComplianceSummary tile={payload.compliance} />
```

Change `ComplianceSummary.tsx` to import the shared type rather than redeclaring it:

```tsx
import type { ComplianceTile } from '../api'
```

and delete the local `export interface ComplianceTile` block from that file.

- [ ] **Step 6: Verify and commit**

```bash
cd backend && npx vitest run src/test-daily-review-compliance.ts && npx tsc --noEmit
cd ../frontend && npm run build
git add backend/src/services/dailyReview.ts backend/src/test-daily-review-compliance.ts frontend/src/dailyreview
git commit -m "feat(compliance): Daily Review compliance tile"
```

---

### Task 16: Register reads the new state + final verification

**Files:**
- Modify: `frontend/src/compliance/ComplianceRegisterPage.tsx`

- [ ] **Step 1: Show verification state in the register**

In `ComplianceRegisterPage.tsx`, replace the existing result pill with a verification-aware one:

```tsx
              {l.verifyState
                ? <span className={`text-[11px] px-2 py-0.5 rounded-full ${
                    l.verifyState === 'failed' ? 'bg-red-100 text-red-700'
                      : l.verifyState === 'awaiting' ? 'bg-amber-100 text-amber-700'
                        : l.verifyState === 'passed' ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-gray-100 text-gray-500'}`}>
                    {VERIFY_LABEL[l.verifyState]}{(l.attempt ?? 1) > 1 ? ` · attempt ${l.attempt}` : ''}
                  </span>
                : <span className={`text-[11px] px-2 py-0.5 rounded-full ${l.result === 'fail' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-500'}`}>
                    {l.result === 'fail' ? 'Fail' : 'OK'}
                  </span>}
```

Import `VERIFY_LABEL` from `./types`. The fallback branch is deliberate: records written before this change have no `verifyState`, and must keep rendering.

Add the fail reason below the notes line:

```tsx
            {l.verifyState === 'failed' && l.failReason && (
              <div className="text-[13px] text-red-600 mt-1">Failed: “{l.failReason}”</div>
            )}
```

Replace the old unconditional Verify button block with a link into the queue — verification now happens there, where the full evidence is shown:

```tsx
              <div className="ml-auto">
                {l.verifyState === 'awaiting'
                  ? <Link to="/compliance/verify" className="text-xs text-indigo-600 hover:underline">Verify →</Link>
                  : l.verifiedAt
                    ? <span className="text-xs text-emerald-700 flex items-center gap-1"><BadgeCheck className="w-3.5 h-3.5" />{l.verifiedByName ?? ''}</span>
                    : null}
              </div>
```

Import `Link` from `react-router-dom`. Delete the now-unused `verify` function.

- [ ] **Step 2: Full verification sweep**

```bash
cd backend && npx tsc --noEmit
npx vitest run src/test-compliance-verify.ts src/test-compliance-verify-routes.ts \
  src/test-compliance-routes-contract.ts src/test-compliance-sweep.ts \
  src/test-compliance-dashboard.ts src/test-daily-review-compliance.ts src/test-roles.ts
cd ../frontend && npm run build
```

Expected: tsc clean, all compliance suites green, `✓ built`.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/compliance/ComplianceRegisterPage.tsx
git commit -m "feat(compliance): register reflects verification state and rework attempts"
```

---

## Deployment

Backend first — the frontend consumes new endpoints.

```bash
gcloud run deploy mflow-api --source backend --region asia-south1 --quiet
NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection" npx firebase deploy --only hosting
```

Smoke-test that the auth gate holds:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://mflow-api-605454615619.asia-south1.run.app/api/compliance/to-verify   # expect 401
curl -s -o /dev/null -w "%{http_code}\n" https://mflow-api-605454615619.asia-south1.run.app/api/compliance/dashboard   # expect 401
```

The existing `compliance-overdue-daily` Cloud Scheduler job (21:10 IST) needs no change — it calls the same sweep endpoint, which now raises the new flag types.

## Post-Deployment Checks

1. **Browser-test with the `verifier-ui` skill.** Log in as a packer, record an entry on a `requiresVerify` schedule, confirm no Pass/Fail control appears. Log in as a supervisor, fail it with a reason. Back as the packer, confirm the rework card and the nav badge.
2. **Confirm the alarm volume change is acceptable.** After the first nightly sweep, check Live Alarms. Per decision 10 this is intentionally louder — one named alarm per skipped item instead of one count. If it is overwhelming in practice, the fix is a severity downgrade, not a return to the consolidated flag.
3. **Verify existing records still render.** Open each register — logs written before this change have no `verifyState` and must fall back to the `result` pill.

## Known Deferrals

- **Ops manager's own compliance work** routes to the plant manager. If the plant manager records compliance work, it terminates unverified — there is nobody above them.
- **₹ maintenance cost** is excluded from the dashboard (decision 12).
- **Incidents do not carry assigned work** (decision 8). If "repair" incidents need an owner and a due date later, that is a follow-on: `reported → assigned → done → awaiting_verification`.
- **No email.** Every signal here is in-app (Live Alarms, nav badge, Daily Review tile). Email was explicitly rejected in favour of issuing work.
