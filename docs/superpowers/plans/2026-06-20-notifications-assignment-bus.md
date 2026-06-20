# M2 — Notifications & Assignment Bus — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the consumer + producer layer on top of the existing `SystemFlag` so floor events reach people via an in-app bell, an ops-manager alerts board, WhatsApp (WATI), and a PA speaker — wired by a single routing matrix.

**Architecture:** Producers emit typed `SystemFlag`s through the existing `emitFlag()`. A declarative **routing matrix** maps each type → channels. Backend channels: a `setInterval` **dispatcher** drains an **outbox** (`NotificationDelivery`) to WATI with retry; PA + bell + alerts board are pull consumers reading `/api/flags`. All backend bus work is **independent of M1**; the three frontend consumers mount into the **M1 `AppShell`** and must follow M1.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Firebase Admin; React 19 + Vite + Tailwind v4; WATI REST API; browser Web Speech + MediaRecorder.

## Global Constraints

- `orgId` from `res.locals.orgId`, `createdBy`/`uid` from `res.locals.uid` — NEVER from `req.body`.
- Explicit field allowlists on every `Model.create`/update — no `...req.body` spreads.
- Atomic `findOneAndUpdate` with condition filters for state transitions; opaque client error codes, details logged server-side.
- Firebase Admin v14 modular imports only. Backend: `npx tsc --noEmit` clean. Frontend: `npm run build` (`tsc -b && vite build`) clean — NOT `tsc --noEmit`.
- Tests are `ts-node` `assert` scripts named `test-*.ts`, appended to the `npm test` chain in `backend/package.json`. Favor **pure functions** in services so they're unit-testable (mirror `services/flags.ts` + `test-flags.ts`).
- Spec: `docs/superpowers/specs/2026-06-20-notifications-assignment-bus-design.md` is the source of truth.
- **Sequencing:** Slices 0–3 (backend) need no M1. Slice 4 (FE consumers) depends on M1's `AppShell` existing.

---

## File structure

- `backend/src/config/notificationRouting.ts` — the routing matrix (single source of truth) + pure helpers.
- `backend/src/models/SystemFlag.ts` — add `audienceUids`, `notifyDispatched`, `paAnnouncedAt/By` (MODIFY).
- `backend/src/services/flags.ts` — generalize `flagVisibleToRole` → `flagVisibleTo` (MODIFY).
- `backend/src/models/NotificationDelivery.ts` — outbox (CREATE).
- `backend/src/services/notificationDispatcher.ts` — fan-out + retry sweep (CREATE).
- `backend/src/services/channels/{index.ts,watiChannel.ts}` — `NotificationChannel` + WATI (CREATE).
- `backend/src/check-wati.ts` — preflight (CREATE).
- `backend/src/services/taskEngine.ts` — `markTaskReady` chokepoint (MODIFY at the three ready-transitions + the unlock loop).
- `backend/src/routes/flags.ts` — add `POST /help`, `GET /pa`, `POST /:id/pa-announced` (MODIFY).
- `backend/src/models/User.ts` — `phone`, `whatsappOptIn` (MODIFY).
- `backend/src/models/Organization.ts` — `settings.breakSchedule` (MODIFY).
- `backend/src/routes/org.ts` + `routes/users.ts` — extend allowlists (MODIFY).
- `backend/src/index.ts` — register dispatcher `setInterval` next to the po sweep (MODIFY).
- `frontend/src/notifications/*`, `frontend/src/alerts/AlertsBoardPage.tsx`, `frontend/src/pa/*` (CREATE) — Slice 4.

---

## Slice 0 — Routing matrix + SystemFlag + visibility (backend, no M1 dep)

### Task 0.1: Routing matrix config + pure resolver
**Files:** Create `backend/src/config/notificationRouting.ts`; Test `backend/src/test-notification-routing.ts`.

**Interfaces — Produces:**
- `type Channel = 'pa' | 'whatsapp' | 'alertsBoard' | 'bell'`
- `ROUTING: Record<string, Record<Channel, boolean>>`
- `channelsFor(type: string): Record<Channel, boolean>` (unknown type → bell-only default)
- `routedTo(type: string, ch: Channel): boolean`

- [ ] **Step 1: Write the failing test** (`test-notification-routing.ts`)
```ts
import assert from 'assert'
import { channelsFor, routedTo } from './config/notificationRouting'
assert.equal(routedTo('help_request', 'pa'), true)
assert.equal(routedTo('help_request', 'bell'), true)
assert.equal(routedTo('low_stock', 'pa'), true)          // OOS hits the PA
assert.equal(routedTo('task_ready', 'pa'), true)
assert.equal(routedTo('ticket_assigned', 'pa'), false)   // not spoken
assert.equal(routedTo('ticket_assigned', 'whatsapp'), true)
assert.equal(routedTo('checklist_overdue', 'pa'), true)
assert.equal(routedTo('unknown_type', 'bell'), true)     // default bell-only
assert.equal(routedTo('unknown_type', 'pa'), false)
console.log('✓ notification routing assertions passed')
```
- [ ] **Step 2: Run it, verify it fails** — `cd backend && npx ts-node src/test-notification-routing.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** the matrix from the spec's Routing-matrix table (`help_request`, `low_stock`/`declared_empty`, `task_ready`, `ticket_assigned`, `ticket_due_soon`, `ticket_overdue`, `checklist_assigned`, `checklist_overdue`, `checklist_failure`, `checklist_coaching`, `rush_po`, `stock_discrepancy`, `new_sku`, `needs_config`), `channelsFor` with a `{pa:false,whatsapp:false,alertsBoard:false,bell:true}` default, and `routedTo`.
- [ ] **Step 4: Run, verify PASS.**
- [ ] **Step 5: Append `test-notification-routing.ts` to the `npm test` chain in `package.json`; commit** (`feat(notifications): routing matrix config`).

### Task 0.2: SystemFlag schema fields
**Files:** Modify `backend/src/models/SystemFlag.ts`.
- [ ] **Step 1:** Add to the schema: `audienceUids: { type: [String], default: [] }`, `notifyDispatched: { type: Boolean, default: false }`, `paAnnouncedAt: Date`, `paAnnouncedBy: String`. Keep existing fields/indexes.
- [ ] **Step 2:** `npx tsc --noEmit` clean.
- [ ] **Step 3: Commit** (`feat(notifications): SystemFlag audienceUids + dispatch/PA claim fields`).

### Task 0.3: Generalize visibility → `flagVisibleTo`
**Files:** Modify `backend/src/services/flags.ts`; update `backend/src/test-flags.ts`; update caller `backend/src/routes/flags.ts:13`.

**Interfaces — Produces:** `flagVisibleTo(flag: { audience: string[]; audienceUids?: string[] }, uid: string, roles: string[]): boolean`. Keep `flagVisibleToRole` as a thin wrapper (back-compat) OR migrate the one caller.

- [ ] **Step 1: Extend `test-flags.ts`** with uid-targeting cases:
```ts
import { flagVisibleTo } from './services/flags'
const f = { audience: ['supervisor'], audienceUids: ['u1'] }
assert.equal(flagVisibleTo(f, 'u1', ['packer']), true)        // uid match
assert.equal(flagVisibleTo(f, 'u2', ['supervisor']), true)    // role match
assert.equal(flagVisibleTo(f, 'u2', ['packer']), false)       // neither
assert.equal(flagVisibleTo(f, 'u2', ['plant_manager']), true) // manager sees all
```
- [ ] **Step 2: Run `test-flags.ts`, verify the new lines FAIL.**
- [ ] **Step 3: Implement** `flagVisibleTo` = managers (`MANAGER_ROLES`) OR `uid ∈ audienceUids` OR `roles ∩ (audience ∪ {'common'})`. Update `routes/flags.ts` GET filter to pass `(flag, res.locals.uid, res.locals.roles)`.
- [ ] **Step 4: Run `test-flags.ts`, verify PASS;** `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** (`feat(notifications): user-level flag targeting (flagVisibleTo)`).

### Task 0.4: User + Organization fields
**Files:** Modify `models/User.ts` (`phone: String`, `whatsappOptIn: { type: Boolean, default: false }`), `models/Organization.ts` (`settings.breakSchedule: { teaStart, teaEnd, lunchStart, lunchEnd }` as `String` "HH:MM" + `enabled: Boolean`), and the allowlists in `routes/users.ts` (create/PATCH) + `routes/org.ts` (PATCH). Plant-manager-only for breakSchedule (mirror existing org PATCH gate).
- [ ] **Step 1:** Add the User fields + extend the `POST /users` and `PATCH /users/:id` allowlists with `phone`, `whatsappOptIn`.
- [ ] **Step 2:** Add `breakSchedule` to org settings + the `PATCH /api/org` allowlist (plant-manager only).
- [ ] **Step 3:** `npx tsc --noEmit` clean; **commit** (`feat(notifications): User phone/whatsappOptIn + org breakSchedule`).

---

## Slice 1 — Producers: work-unit-ready + "I need help" (backend)

### Task 1.1: `markTaskReady` dedupe helper (pure core first)
**Files:** Modify `backend/src/services/taskEngine.ts`; Test `backend/src/test-task-ready.ts`.

**Interfaces — Produces:** `markTaskReady(task, { emit?: typeof emitFlag })` — sets `status:'ready', readyAt`, then emits one `task_ready` flag iff no open `task_ready` flag exists for `(orgId, jobId, roleRequired)`. Export a pure `shouldEmitTaskReady(existingOpenCount: number): boolean` for unit testing.

- [ ] **Step 1: Write failing test** for the pure predicate:
```ts
import assert from 'assert'
import { shouldEmitTaskReady } from './services/taskEngine'
assert.equal(shouldEmitTaskReady(0), true)   // none open → emit
assert.equal(shouldEmitTaskReady(1), false)  // already one open → skip
console.log('✓ task-ready dedupe assertions passed')
```
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** `shouldEmitTaskReady` + `markTaskReady` (queries `SystemFlag.countDocuments({orgId,type:'task_ready',status:'open','payload.jobId':jobId,'payload.roleRequired':role})`, sets ready, emits with `audience:[roleRequired]`, `message` `"New {stageLabel} work ready — {variety} ({shortId})"`, `payload:{jobId,roleRequired,stage}`).
- [ ] **Step 4:** Replace the three inline ready-transitions (`taskEngine.ts:91`, `:131`, `:312` — `Task.findByIdAndUpdate(.. status:'ready', readyAt ..)`) with `await markTaskReady(taskDoc)`. Run `npm test` (esp. `test-startgate.ts`, `test-workflow.ts`) → PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5: Append `test-task-ready.ts` to `npm test`; commit** (`feat(notifications): task_ready producer with per-(job,role) dedupe`).

### Task 1.2: "I need help" endpoint
**Files:** Modify `backend/src/routes/flags.ts`.
- [ ] **Step 1:** Add `POST /help` (requireAuth): emit `type:'help_request'`, `severity:'warning'`, `source:'help_button'`, `message:`\`${res.locals.displayName} (${primaryRole}) needs help\`, `audience:['supervisor']`, `audienceUids:[…manager uids for org]` (or rely on manager-sees-all), `payload:{uid:res.locals.uid, role:primaryRole}`. Returns `{ok:true}`.
- [ ] **Step 2:** `npx tsc --noEmit` clean; manual smoke: `curl` with a dev token → a `help_request` flag row appears.
- [ ] **Step 3: Commit** (`feat(notifications): I-need-help producer endpoint`).

---

## Slice 2 — Outbox + dispatcher + WATI (backend)

### Task 2.1: NotificationDelivery model
**Files:** Create `backend/src/models/NotificationDelivery.ts`.
- [ ] **Step 1:** Schema per spec: `orgId, flagId(ref+index), channel:'whatsapp', toUid, toPhone, status:'pending'|'sent'|'failed' (default pending), attempts(default 0), lastError, sentAt`, timestamps; index `{orgId,status}`; **unique `{flagId, toUid}`**.
- [ ] **Step 2:** `npx tsc --noEmit` clean; **commit** (`feat(notifications): NotificationDelivery outbox model`).

### Task 2.2: Recipient resolution + dispatch decisions (pure)
**Files:** Create `backend/src/services/notificationDispatcher.ts` (pure helpers first); Test `backend/src/test-notification-dispatch.ts`.

**Interfaces — Produces:**
- `recipientUids(flag, users): string[]` — union of role-targeted (user.roles ∩ flag.audience) + uid-targeted (flag.audienceUids), filtered to `isActive && whatsappOptIn && phone`, deduped.
- `shouldRetry(d: {status:string; attempts:number}, maxAttempts: number): boolean`

- [ ] **Step 1: Write failing test:**
```ts
import assert from 'assert'
import { recipientUids, shouldRetry } from './services/notificationDispatcher'
const users = [
  { firebaseUid:'a', roles:['miller'], isActive:true, whatsappOptIn:true, phone:'+91...' },
  { firebaseUid:'b', roles:['miller'], isActive:true, whatsappOptIn:false, phone:'+91...' }, // opted out
  { firebaseUid:'c', roles:['packer'], isActive:true, whatsappOptIn:true, phone:'+91...' },
  { firebaseUid:'d', roles:['miller'], isActive:false, whatsappOptIn:true, phone:'+91...' }, // inactive
]
assert.deepEqual(recipientUids({audience:['miller'],audienceUids:[]}, users), ['a'])
assert.deepEqual(recipientUids({audience:[],audienceUids:['c']}, users), ['c'])
assert.equal(shouldRetry({status:'failed',attempts:2}, 3), true)
assert.equal(shouldRetry({status:'failed',attempts:3}, 3), false)
assert.equal(shouldRetry({status:'sent',attempts:1}, 3), false)
console.log('✓ dispatch resolution assertions passed')
```
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** the two pure helpers.
- [ ] **Step 4: Run, verify PASS.**
- [ ] **Step 5: Append to `npm test`; commit** (`feat(notifications): dispatcher recipient resolution`).

### Task 2.3: Channel interface + WATI client + preflight
**Files:** Create `backend/src/services/channels/index.ts` (interface), `channels/watiChannel.ts`, `backend/src/check-wati.ts`; add `check:wati` to `package.json`.
- [ ] **Step 1:** `index.ts`: `export interface NotificationChannel { send(to: string, template: string, params: Record<string,string>): Promise<void> }`.
- [ ] **Step 2:** `watiChannel.ts`: implement against WATI's send-template endpoint using env `WATI_BASE_URL`, `WATI_ACCESS_TOKEN`, `WATI_TEMPLATE_TASK_READY`; throw on non-2xx (so the dispatcher records failure).
- [ ] **Step 3:** `check-wati.ts` mirrors `check-anthropic.ts` (verify env present + one cheap auth probe); add `"check:wati": "ts-node src/check-wati.ts"` to scripts and into `dev.sh`.
- [ ] **Step 4:** `npx tsc --noEmit` clean; **commit** (`feat(notifications): NotificationChannel + WATI client + check:wati`).

### Task 2.4: Dispatcher sweep + boot wiring
**Files:** Modify `backend/src/services/notificationDispatcher.ts` (add `dispatchPendingNotifications()`), `backend/src/index.ts`.
- [ ] **Step 1:** Implement `dispatchPendingNotifications()`: find flags `notifyDispatched:false` where `routedTo(type,'whatsapp')`; for each, resolve `recipientUids` against `User.find({orgId})`, upsert `NotificationDelivery` rows (unique `{flagId,toUid}`), set flag `notifyDispatched:true`; then send all `pending`/retryable `failed` rows via the WATI channel, updating `status/sentAt/attempts/lastError`. Wrap each send in try/catch.
- [ ] **Step 2:** Expose the sweep **two ways** (prod is Cloud Run **scale-to-zero** — a `setInterval` stops when the instance idles): (a) local/dev `setInterval(runDispatch, 60_000)` in `index.ts` next to the po sweep, guarded by `if (process.env.NODE_ENV !== 'production')`; (b) an authenticated `POST /internal/dispatch` route (shared-secret header or OIDC) that runs one `dispatchPendingNotifications()` pass.
- [ ] **Step 3:** Prod trigger = **Cloud Scheduler** hitting `POST /internal/dispatch` every 1 min (keeps the outbox model working under scale-to-zero). `npx tsc --noEmit` clean; manual: with WATI test env, emit a `task_ready`, hit `/internal/dispatch`, confirm a delivery row → `sent`; kill the token → row `failed` then retries on the next call. **Commit** (`feat(notifications): outbox dispatcher (interval dev + /internal/dispatch for Cloud Scheduler)`).

---

## Slice 3 — PA endpoints + break schedule (backend)

### Task 3.1: PA list + announce-once claim
**Files:** Modify `backend/src/routes/flags.ts`.
- [ ] **Step 1:** `GET /pa` (requireAuth): `SystemFlag.find({orgId, status:'open', paAnnouncedAt:{$exists:false}})` filtered to `routedTo(type,'pa')`, newest first. (Org-wide by type — no audience filter.)
- [ ] **Step 2:** `POST /:id/pa-announced`: atomic `findOneAndUpdate({_id, orgId, paAnnouncedAt:{$exists:false}}, {$set:{paAnnouncedAt:new Date(), paAnnouncedBy:res.locals.uid}})`; 404 if already claimed.
- [ ] **Step 3:** `npx tsc --noEmit` clean; manual: claim twice → second 404. **Commit** (`feat(notifications): PA list + announce-once claim`).

---

## Slice 4 — Frontend consumers (DEPENDS ON M1 `AppShell`)

> Reuse `frontend/src/api/client.ts` (auth'd get/post) and `useAuth()` (`user.roles`, `user.displayName`). Tailwind v4. Add nav entries to M1's `navItems.ts`. Verify with `npm run build`.

### Task 4.1: Notification bell (webapp)
**Files:** Create `frontend/src/notifications/NotificationBell.tsx`; mount in M1 `AppShell` top bar.
- [ ] **Step 1:** Component: poll `GET /flags` every ~30s; badge = count; dropdown lists items with Acknowledge/Resolve calling `POST /flags/:id/{acknowledge,resolve}`; filter client-side to `routedTo(type,'bell')` (export a tiny FE copy of the matrix or a `/flags?channel=bell` query — prefer the query param, add it to `GET /flags`).
- [ ] **Step 2:** Mount in `AppShell`; `npm run build` clean.
- [ ] **Step 3: Commit** (`feat(notifications): in-app notification bell`).

### Task 4.2: Alerts board (ops manager)
**Files:** Create `frontend/src/alerts/AlertsBoardPage.tsx`; route `/alerts`; nav entry (ops_manager, plant_manager).
- [ ] **Step 1:** Page: poll open flags where `routedTo(type,'alertsBoard')` (add `?channel=alertsBoard` to `GET /flags`), most-severe/newest first, Acknowledge/Resolve; auto-refresh ~15–30s.
- [ ] **Step 2:** `npm run build` clean; **commit** (`feat(notifications): ops-manager alerts board`).

### Task 4.3: PA station + speech + break chime
**Files:** Create `frontend/src/pa/PaStationPage.tsx`, `pa/speechQueue.ts`, `pa/speechEngine.ts` (`webSpeechEngine`); route `/pa`.
- [ ] **Step 1:** `speechEngine.ts`: `SpeechEngine.speak(text, lang)` via `window.speechSynthesis`. `speechQueue.ts`: serial queue (one at a time, optional chime, cooldown).
- [ ] **Step 2:** `PaStationPage`: one-time "Start PA" audio-unlock tap; poll `GET /flags/pa` (~10–15s); for each new flag → enqueue speak → on success `POST /flags/:id/pa-announced` (skip 404); big on-screen display.
- [ ] **Step 3:** Break chime: fetch `breakSchedule` from `/org`; on a clock tick play a bundled clip when local time crosses a boundary, once per slot per day (last-fired-date in local state).
- [ ] **Step 4:** `npm run build` clean; manual: pair a BT speaker, trigger `task_ready` → spoken once; reload → not re-spoken; set a break time a minute ahead → chime fires once. **Commit** (`feat(notifications): PA station + speech queue + break chime`).

---

## Verification (end-to-end)

1. `cd backend && npm test` — all suites green incl. the 4 new ones (routing, task-ready dedupe, dispatch resolution, plus extended flags).
2. `npm run check:wati` passes; emit a `task_ready` (advance a job) → a `NotificationDelivery` row → `sent` via WATI test number; force a bad token → `failed` then retried next sweep.
3. Bell: log in per role → only `routedTo(...,'bell')` + role/uid-visible flags show; ack/resolve updates badge.
4. Alerts board: as ops_manager, `/alerts` shows help/OOS/overdue; resolving clears; a `ticket_assigned` does NOT appear.
5. PA: `/pa` on a BT-speaker device → Start PA → `task_ready` spoken once; reload → not re-spoken; break time → chime once.
6. `npx tsc --noEmit` (backend) + `npm run build` (frontend) clean.

## Notes / dependencies
- **M1 is a hard dependency for Slice 4 only.** Slices 0–3 can be built and merged immediately in parallel with M1.
- Downstream M3/M4/M5 rely on Slice 0 (`audienceUids`, routing matrix) + Slice 2 (dispatcher) — land those first.
- WATI template `WATI_TEMPLATE_TASK_READY` must be pre-approved in the WATI console before live sends.
- **Production is now live on Cloud Run scale-to-zero + Firebase Hosting** (deployed 2026-06-20). Two consequences: (1) the dispatcher must be **Cloud Scheduler → `/internal/dispatch`**, not a bare `setInterval` (Task 2.4) — and the existing po-expiry `setInterval` has the same latent gap, worth a follow-up. (2) New env/secrets — `WATI_BASE_URL`, `WATI_ACCESS_TOKEN`, `WATI_TEMPLATE_*` — go in **Secret Manager** + the Cloud Run service (mirror the Mongo/Anthropic secret setup from the deploy plan), and `VITE_*` PA/Storage config into the Hosting build.
- The PA station (`/pa`) and break chime run client-side on the in-warehouse device — unaffected by scale-to-zero.
