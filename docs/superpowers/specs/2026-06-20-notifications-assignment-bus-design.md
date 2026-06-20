# M2 — Notifications & Assignment Bus — Design

**Date:** 2026-06-20
**Module:** M2 (of the M1–M6 capability roadmap; see `BACKLOG.md` §2). Absorbs the older
"Notification bus + PA/TTS (consumer side)" line-item.
**Status:** Design approved; ready for implementation plan.
**Scope:** Backend (producer event + outbox + dispatcher + WATI client + User fields) and frontend
(in-app notification feed in the M1 shell + phone/opt-in in Users admin).
**Depends on:** M1 (the in-app feed bell lives in the `AppShell` top bar).

## Problem

The `SystemFlag` **producer** primitive is built (`models/SystemFlag.ts`, `services/flags.ts`
`emitFlag()`, `GET/POST /api/flags` already role-filter via `flagVisibleToRole`). Producers fire from
po/materials/skuDetermination/taskEngine (RUSH, low-stock, declared-empty, new-SKU, rush-PO,
needs-config). But there is **no consumer**: nothing renders a flag *feed* on the frontend, and there
is **no outbound channel** — no WhatsApp/push anywhere. And the floor's core need — *"your next job is
ready"* — has no producer event at all (tasks flip to `ready` for a *role*, silently).

## Goal

Deliver two consumers on top of `SystemFlag`, plus the missing producer:

1. **New producer:** a **work-unit-ready** event — when a new unit of work becomes available for a
   role, emit a flag (role-broadcast, deduped so it fires once per job-stage, not per micro-task).
2. **In-app feed consumer:** a notification bell + list in the M1 shell, reusing `GET /api/flags`.
3. **WhatsApp consumer (outbox):** a reliable dispatcher that delivers eligible flags to recipients'
   WhatsApp via **WATI**, with retry and a sent/failed log.

**Deferred to later M2 slices:** PA/TTS warehouse announcements, the server-side SLA/deadline
watcher (QC escalation), FCM/native push, per-user in-app read receipts, inbound WATI replies.

## Decisions (locked this session)

- **Granularity:** per work-unit, **role-broadcast**. Dedupe: one `task_ready` flag per
  `(orgId, jobId, roleRequired)` while unresolved — not one per task.
- **Transport:** **WATI** (the account already exists), behind a swappable `NotificationChannel`
  interface. Business-initiated sends use a **pre-approved WATI template** (24h-session rule).
- **Dispatch model:** **outbox + dispatcher** (reliable; retry; audit), not synchronous-in-`emitFlag`.
- **In-app feed:** reuse `SystemFlag` + `/api/flags` as-is; the feed is new FE only.
- **User identity:** add `phone` + `whatsappOptIn` to `User` (+ Users admin UI).

## Architecture

```
event (task→ready, PO, stock, …)
        │  emitFlag()  (unchanged single entry point; new type 'task_ready')
        ▼
   SystemFlag  ──────────────►  In-app feed   (FE bell reads GET /api/flags, role-filtered)
        │
        │  dispatcher sweep (setInterval, ~30–60s, mirrors po-expiry sweep in index.ts)
        ▼
   for each not-yet-dispatched flag whose type ∈ WHATSAPP_TYPES:
        resolve audience roles → active users with phone + whatsappOptIn
        write NotificationDelivery rows (outbox)  ──►  NotificationChannel.send() = WATI template
        update delivery status (sent | failed+retry); mark flag dispatched
```

The in-app path needs **no new collection** (SystemFlag already is the in-app event). The outbox
(`NotificationDelivery`) exists **only** to make the WhatsApp channel reliable.

## Components

### 1. Work-unit-ready producer — `services/taskEngine.ts`
- Add `markTaskReady(task)` helper that (a) sets `status:'ready', readyAt`, and (b) emits a
  `task_ready` flag **iff** no unresolved `task_ready` flag already exists for this
  `(orgId, jobId, roleRequired)`. Refactor the three inline ready-transitions (`taskEngine.ts:91`,
  `:131`, `:312`) to call it — single chokepoint, so dedupe + emit can't be bypassed.
- Flag shape: `type:'task_ready'`, `audience:[roleRequired]`, `severity:'info'`,
  `source:'task_engine'`, `message` like *"New milling work ready — Ragi Atta (Job MS-1042)"*,
  `payload:{ jobId, roleRequired, stage }`. The message doubles as the in-app text and the WATI
  template variables.

### 2. SystemFlag changes — `models/SystemFlag.ts`
- Add `notifyDispatched: { type: Boolean, default: false }` (the dispatcher's "already fanned out"
  marker; in-app consumers ignore it).
- No other shape change — `audience`, `severity`, `payload`, status lifecycle all reused.

### 3. In-app feed consumer — frontend (in the M1 shell)
- `components/NotificationBell.tsx` in the `AppShell` top bar: badge = count of open flags from
  `GET /api/flags`; opens `NotificationFeed`.
- `components/NotificationFeed.tsx`: list of role-visible open flags (newest first), each with
  Acknowledge / Resolve calling the existing `POST /api/flags/:id/{acknowledge,resolve}`. Poll on an
  interval (e.g., 30s) — no websockets in v1.
- Reuses existing endpoints + `flagVisibleToRole`; **no backend route changes** for the in-app path.

### 4. Outbox — `models/NotificationDelivery.ts` (new)
One row per (flag → recipient), the WhatsApp audit/retry record:
```
NotificationDelivery {
  orgId, flagId (ref SystemFlag, index),
  channel: 'whatsapp',
  toUid, toPhone,                       // resolved recipient
  status: 'pending'|'sent'|'failed',    // default 'pending'
  attempts: Number (default 0),
  lastError: String,
  sentAt: Date,
  createdAt (timestamps)
}
```
Index `{ orgId, status }`. Unique `{ flagId, toUid }` so re-sweeps never double-send.

### 5. Dispatcher — `services/notificationDispatcher.ts` (new)
- `dispatchPendingNotifications()` sweep:
  1. Find SystemFlags where `notifyDispatched=false` and `type ∈ WHATSAPP_TYPES` (config allowlist,
     starts with `['task_ready']`; managers' RUSH/critical can be added later).
  2. For each: resolve audience → `User.find({ orgId, isActive:true, whatsappOptIn:true, phone, roles ∈ audience })`
     (managers always included for manager-eligible types, mirroring `flagVisibleToRole`).
  3. Upsert `NotificationDelivery` rows (unique `{flagId,toUid}`), then mark flag `notifyDispatched=true`.
  4. Send all `pending`/`failed`(<maxAttempts) deliveries via `NotificationChannel.send()`; on success
     `status:'sent', sentAt`; on failure `status:'failed', attempts++, lastError`. Bounded retry
     (e.g., maxAttempts 3) — the next sweep retries failed-under-cap rows.
- Wire into `index.ts` next to the po sweep: `setInterval(dispatch, 60_000)` + an initial run
  (follows the exact `runSweep` pattern at `index.ts:61-66`).

### 6. Channel interface + WATI — `services/channels/`
- `NotificationChannel` interface: `send(to: string, template: string, params: Record<string,string>): Promise<void>` (throws on failure).
- `watiChannel.ts`: implements it against WATI's send-template endpoint using env
  `WATI_BASE_URL`, `WATI_ACCESS_TOKEN`, `WATI_TEMPLATE_TASK_READY`. Template variables map from the
  flag (`payload.roleRequired`, product/job from `message`/`payload`).
- `check:wati` preflight (mirrors `check:anthropic` / `check-adc.ts`) — verifies env present before
  dev boot; folded into `dev.sh`.

### 7. User schema + admin — `models/User.ts`, `UsersAdminPage`
- Add `phone: String` (E.164) and `whatsappOptIn: { type: Boolean, default: false }` (opt-in, not
  opt-out — no one is messaged until a number is entered and the box is checked).
- Add the two fields to the existing Users & Roles admin (create + edit) and the `POST/PATCH /users`
  allowlists (respect the existing field-allowlist security rule — no `...req.body`).

## Data flow (end-to-end example)

Packer taps **Done** on the last fill task → `completeTask` unlock loop calls `markTaskReady` on the
dispatch task → no open `task_ready` flag for `(org, job, dispatcher)` exists → emits one
`task_ready` flag (`audience:['dispatcher']`). The dispatcher's bell badge increments on its next
poll. Within ≤60s the dispatcher sweep resolves all active opted-in dispatchers with phones, writes
delivery rows, and sends the WATI template *"New dispatch ready — Job MS-1042."* A WATI blip leaves
the row `failed`; the next sweep retries.

## Error handling

- **Dedupe** prevents flag storms (one per job-stage-role).
- **Outbox + bounded retry** prevents silent loss on WATI/network failure; `lastError` is logged
  server-side only (opaque codes to client, per security rules).
- **Unique `{flagId,toUid}`** makes the sweep idempotent — safe to re-run after a crash mid-sweep.
- **No recipients** (no opted-in users with phones) → flag still shows in-app; no delivery rows; flag
  marked dispatched so the sweep doesn't reprocess.
- **Quiet hours / rate-limiting:** out of scope for v1 (noted as a follow-up).

## Boundaries (isolation check)

`taskEngine.markTaskReady` (producer + dedupe) · `SystemFlag` (event, unchanged shape) ·
`NotificationFeed`/`Bell` (in-app consumer, FE-only) · `NotificationDelivery` (outbox) ·
`notificationDispatcher` (fan-out + retry) · `NotificationChannel`/`watiChannel` (transport, swappable).
Adding a new WhatsApp-eligible event = add its type to `WHATSAPP_TYPES`. Swapping WATI for another
BSP = one new `*Channel.ts`.

## Verification

Backend assertion suites (repo style; add to `npm test`):
1. **Dedupe:** flipping several tasks of one job to `ready` for the same role emits exactly one
   `task_ready` flag; a different role/job emits its own.
2. **Fan-out:** dispatcher resolves audience → only active, opted-in users with phones get delivery
   rows; opted-out / no-phone / inactive excluded; managers included for manager-eligible types.
3. **Idempotency/retry:** re-running the sweep doesn't duplicate deliveries; a forced send failure
   marks `failed`+`attempts`, and a subsequent sweep retries up to the cap then stops.
4. **WATI client mocked** (no live send in tests).

Manual / live:
5. `check:wati` passes; send one real `task_ready` to a test number via the approved template.
6. In-app: log in as the target role → bell badge appears → feed lists it → Acknowledge/Resolve works
   and the badge updates.
7. `npx tsc --noEmit` clean both ends.

## Out of scope (later M2 slices / other modules)

- PA/TTS warehouse announcements (audience routing, text-to-speech).
- Server-side SLA/deadline watcher + QC escalation (needs its own scheduled checker).
- FCM / native push; per-user in-app read receipts; inbound WATI two-way replies.
- M3/M4 reuse this bus for assignment/reminder notifications (separate specs).
