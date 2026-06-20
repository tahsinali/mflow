# M2 — Notifications & Assignment Bus — Design

**Date:** 2026-06-20
**Module:** M2 (of the M1–M6 capability roadmap; see `BACKLOG.md` §2). Absorbs the older
"Notification bus + PA/TTS (consumer side)" line-item.
**Status:** Design approved; ready for implementation plan.
**Scope:** Backend (producers incl. help_request + routing matrix + outbox + dispatcher + WATI client
+ User fields + PA announce-once endpoints) and frontend (webapp notification **bell** in the M1 shell
+ an ops-manager **alerts board** + phone/opt-in in Users admin + a dedicated **PA-station** page that
speaks announcements aloud + break/lunch chime).
**Depends on:** M1 (the bell lives in the `AppShell` top bar; alerts board is a nav destination).

## Problem

The `SystemFlag` **producer** primitive is built (`models/SystemFlag.ts`, `services/flags.ts`
`emitFlag()`, `GET/POST /api/flags` already role-filter via `flagVisibleToRole`). Producers fire from
po/materials/skuDetermination/taskEngine (RUSH, low-stock, declared-empty, new-SKU, rush-PO,
needs-config). But there is **no consumer**: nothing renders a flag *feed* on the frontend, and there
is **no outbound channel** — no WhatsApp/push anywhere. And the floor's core need — *"your next job is
ready"* — has no producer event at all (tasks flip to `ready` for a *role*, silently).

## Goal

Deliver the producers + four channels on top of `SystemFlag`, wired by a single **routing matrix**:

1. **New producers:** a **work-unit-ready** event (role-broadcast, deduped per job-stage) and a
   one-tap **"I need help"** event (`help_request`, names the requester, spoken on the PA).
2. **Bell (webapp):** a notification bell + dropdown in the M1 shell, reusing `GET /api/flags`.
3. **Alerts board (ops-manager):** a shared `/alerts` screen of open situational flags (help, OOS,
   missed/failed checklists, rush, discrepancies) with ack/resolve.
4. **WhatsApp (outbox):** a reliable dispatcher delivering matrix-eligible flags via **WATI**, retry +
   sent/failed log.
5. **PA:** a dedicated **PA-station page** on the Bluetooth-speaker device that **speaks**
   PA-eligible flags aloud (browser TTS, announce-once), plus a **break/lunch chime scheduler**.

**Deferred to later M2 slices:** a fuller **personal in-app feed page + native/mobile push** (the
bell + alerts board suffice for now), the server-side SLA/deadline watcher (QC escalation), inbound
WATI replies, **multilingual (Hindi/Kannada) server-side TTS** (the PA TTS step is behind an interface
so this drops in without rework).

## Decisions (locked this session)

- **Granularity:** per work-unit, **role-broadcast**. Dedupe: one `task_ready` flag per
  `(orgId, jobId, roleRequired)` while unresolved — not one per task.
- **Transport:** **WATI** (the account already exists), behind a swappable `NotificationChannel`
  interface. Business-initiated sends use a **pre-approved WATI template** (24h-session rule).
- **Dispatch model:** **outbox + dispatcher** (reliable; retry; audit), not synchronous-in-`emitFlag`.
- **Routing matrix:** a single declarative config (`notificationRouting.ts`) maps every message
  `type → { pa, whatsapp, alertsBoard, bell }`. It supersedes the scattered `WHATSAPP_TYPES`/`PA_TYPES`
  allowlists — every channel reads the matrix (see the Routing matrix section below).
- **Channels (4):** **PA** (audible), **WhatsApp** (off-app, WATI), **Alerts board** (a shared
  **ops-manager** screen, `/alerts`), and the **webapp bell** (the in-app consumer — kept). A fuller
  **personal in-app feed / native push is deferred** (no mobile app yet).
- **Targeting:** the bus supports **both role-level (`audience`) and user-level (`audienceUids`)**
  targeting, via a generalized `flagVisibleTo(flag, uid, roles)`. (Core M2 scope so M3/M4's
  individual-targeted notifications need no later bus retrofit.)
- **User identity:** add `phone` + `whatsappOptIn` to `User` (+ Users admin UI).
- **PA:** a single dedicated **PA-station page** (`/pa`) on the device paired to the BT speaker
  pulls PA-eligible flags and speaks them; **announce-once** via an atomic claim. TTS = **browser
  Web Speech API** for v1 (English), behind a swappable `SpeechEngine` interface (server-side
  multilingual TTS later).
- **Break/lunch chime:** org-configurable tea/lunch start+stop times entered in the admin UI; the
  PA station plays a music clip at each boundary (client-side clock, once per event per day).

## Routing matrix

Single source of truth — `config/notificationRouting.ts`: `Record<MessageType, { pa, whatsapp,
alertsBoard, bell }>`. Producers just emit a typed `SystemFlag`; the matrix decides the channels. The
dispatcher reads `routing[type].whatsapp`, the PA endpoint reads `.pa`, the alerts board reads
`.alertsBoard`, the bell reads `.bell` (∩ `flagVisibleTo`).

| Message type | PA | WhatsApp | Alerts board (ops mgr) | Bell (webapp) |
|---|:--:|:--:|:--:|:--:|
| `help_request` — "I need help" | ✓ (says name) | ✓ supervisors | ✓ | ✓ |
| `low_stock` / `declared_empty` — OOS | ✓ | ✓ inv/supervisor | ✓ | ✓ |
| `task_ready` — next step ready | ✓ (role+work) | ✓ role members | — | ✓ |
| `ticket_assigned` — action item to you | — | ✓ owner | — | ✓ |
| `ticket_due_soon` / `ticket_overdue` | — | ✓ owner (+mgr overdue) | overdue only | ✓ |
| `checklist_assigned` | — | ✓ assignees | — | ✓ |
| `checklist_overdue` — not done by deadline | ✓ | ✓ assignee+mgr | ✓ | ✓ |
| `checklist_failure` | — | ✓ managers | ✓ | ✓ |
| `checklist_coaching` — note to worker | — | ✓ worker | — | ✓ |
| `rush_po` — rush order | optional | ✓ managers | ✓ | ✓ |
| `stock_discrepancy` — grain neg/yield | — | ✓ managers | ✓ | ✓ |
| `new_sku` / `needs_config` | — | ✓ managers | — | ✓ |

(Break/lunch chime is a scheduled PA event, not a flag. M6 `grn_mismatch` joins later: WhatsApp +
board + bell.) The **bell** shows a user their `flagVisibleTo` open flags; the **alerts board** is the
ops-manager's situational screen of open `alertsBoard` flags.

## Architecture

```
event (task→ready, help, PO, stock, …)
        │  emitFlag()  (single entry point) → SystemFlag; routing matrix decides channels
        ▼
   SystemFlag ──┬──► Bell (webapp)       reads GET /api/flags, routing.bell ∩ flagVisibleTo
        │        ├──► Alerts board (/alerts)  ops-mgr: open routing.alertsBoard flags, ack/resolve
        │        ├──► PA station (/pa)    pulls routing.pa flags → speaks via TTS →
        │        │                        POST /api/flags/:id/pa-announced (atomic, speak-once)
        │  dispatcher sweep (setInterval, ~30–60s, mirrors po-expiry sweep)
        ▼
   for each not-yet-dispatched flag where routing[type].whatsapp:
        resolve audience(roles) ∪ audienceUids → active opted-in users with phone
        write NotificationDelivery rows (outbox) ──► NotificationChannel.send() = WATI template
        update delivery status (sent | failed+retry); mark flag dispatched

   (independent) PA station also polls org break schedule → plays music at tea/lunch boundaries
```

The bell, alerts board, and PA paths need **no new collection** (SystemFlag is the event; PA adds
only the `paAnnouncedAt` claim). The outbox (`NotificationDelivery`) exists **only** to make the
WhatsApp channel reliable.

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

### 1b. "I need help" producer — `routes/flags.ts` (+ a shell button)
- A one-tap **"I need help"** button (in the M1 `AppShell`, available to any logged-in worker) →
  `POST /api/flags/help`. Emits a flag: `type:'help_request'`, `severity:'warning'`,
  `source:'help_button'`, `message` carrying the **requester's name + role/location**
  (e.g. *"Ravi (packer) needs help"*), `audience:['supervisor']` + `audienceUids:[…managers]` for
  bell + WhatsApp, and `payload:{ uid, role }`. `routing.help_request.pa = true` so the PA **speaks
  the name aloud** (the name lives in `message` — PA needs no targeting, it broadcasts by type).
- **No PA rework:** the PA station announces PA-routed flags org-wide by type; user identity is
  message content, not audience. (Audience/`audienceUids` only affect the bell + WhatsApp + board.)
- **Optional v1 toggle — repeat-until-acknowledged:** keep the flag PA-eligible (clear/re-set the
  `paAnnouncedAt` claim on an interval, or skip the claim for `help_request`) so the PA re-announces
  every ~N seconds until a supervisor **acknowledges/resolves** it via the existing
  `POST /api/flags/:id/{acknowledge,resolve}`. Default off (announce once) unless enabled.

### 2. SystemFlag + visibility changes — `models/SystemFlag.ts`, `services/flags.ts`
- Add `audienceUids: { type: [String], default: [] }` — **user-level targeting** alongside the
  existing role-level `audience`. A flag may target roles, specific uids, or both. (Role-only
  producers leave it empty; M3/M4 set it to specific owners/watchers/assignees.)
- Add `notifyDispatched: { type: Boolean, default: false }` (the dispatcher's "already fanned out"
  marker; in-app consumers ignore it).
- Add `paAnnouncedAt: Date` + `paAnnouncedBy: String` (the PA station's "spoken once" claim; unset =
  not yet announced).
- **Generalize visibility:** replace `flagVisibleToRole(audience, role)` with
  `flagVisibleTo(flag, uid, roles)` = managers see all **OR** `uid ∈ flag.audienceUids` **OR** some
  `role` matches `flag.audience`/`'common'`. The `/api/flags` filter uses the new signature.
- `severity`, `payload`, status lifecycle all reused unchanged.

### 3. Bell (webapp in-app consumer) — frontend (in the M1 shell)
- `components/NotificationBell.tsx` in the `AppShell` top bar: badge = count of the user's open flags
  where `routing[type].bell` (from `GET /api/flags`); opens a compact dropdown panel.
- The dropdown lists the user's role/uid-visible open flags (newest first), each with Acknowledge /
  Resolve via the existing `POST /api/flags/:id/{acknowledge,resolve}`. Poll ~30s; no websockets v1.
- Reuses existing endpoints + the generalized `flagVisibleTo`; **no backend route changes**.
- **Deferred:** a fuller dedicated personal **in-app feed page** + native/mobile push — not built now
  (webapp-only). The bell + alerts board cover the urgent need.

### 3b. Alerts board (ops-manager) — frontend `alerts/AlertsBoardPage.tsx` (`/alerts`)
- A shared **situational board for the ops_manager** (+ plant_manager): lists **open** flags where
  `routing[type].alertsBoard` (help requests, OOS, missed/failed checklists, rush orders, stock
  discrepancies), newest/most-severe first, with Acknowledge / Resolve. Poll ~15–30s; intended to run
  persistently on the ops manager's screen.
- Reuses `GET /api/flags` (add an `?board=1` filter, or filter client-side by the matrix); no new
  collection. Nav entry (M1) gated to ops_manager/plant_manager.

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
  1. Find SystemFlags where `notifyDispatched=false` and `routing[type].whatsapp` is true (per the
     routing matrix).
  2. For each: resolve recipients = **union of** role-targeted users
     (`User.find({ orgId, isActive:true, whatsappOptIn:true, phone, roles ∈ audience })`) **and**
     uid-targeted users (`audienceUids` → those users, same active/opt-in/phone gating), deduped by
     uid. Managers included for manager-eligible types, mirroring `flagVisibleTo`.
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

### 8. PA announce-once endpoints — `routes/flags.ts`
- `GET /api/flags/pa` — open flags where `routing[type].pa` is true (per the matrix:
  `help_request`, `low_stock`/`declared_empty`, `task_ready`, …) **and** `paAnnouncedAt` unset,
  newest first. **Org-wide by type** (no audience filter — the PA is a broadcast speaker; the per-user
  name is in `message`).
- `POST /api/flags/:id/pa-announced` — **atomic claim**: `findOneAndUpdate({ _id, orgId,
  paAnnouncedAt: { $exists: false } }, { $set: { paAnnouncedAt: new Date(), paAnnouncedBy } })`.
  Returns 404 if already claimed — so two PA stations (or a reload) never double-speak.

### 9. PA station page + speech engine — frontend `pa/`
- `pa/PaStationPage.tsx` (`/pa`): kiosk/always-foreground page for the speaker's host device.
  - **Audio unlock:** a one-time "Start PA" tap (browsers block audio without a user gesture);
    after that the page is autonomous.
  - **Poll loop** (~10–15s) hits `GET /api/flags/pa`; for each new flag, enqueue an announcement.
  - **Speech queue** (`pa/speechQueue.ts`): speaks one at a time, no overlap; optional **attention
    chime** before each; brief cooldown; on successful speak, `POST …/pa-announced` (skip on 404).
  - **Visual display:** shows the current/last announcement big on screen (doubles as a wall board).
  - Voice/volume controls; reconnect-tolerant (resumes polling after network blips).
- `pa/speechEngine.ts`: `SpeechEngine` interface `speak(text, lang): Promise<void>`. v1 impl =
  `webSpeechEngine.ts` using `window.speechSynthesis` (English). Swappable later for a server-side
  multilingual engine without touching the queue/page.

### 10. Break/lunch chime scheduler — `models/Organization.ts` + admin UI + PA station
- **Config (org-level):** add `breakSchedule` to `Organization` — e.g.
  `{ teaStart, teaEnd, lunchStart, lunchEnd }` as `"HH:MM"` strings (empty = disabled), plus an
  optional `enabled` flag. Edited on the plant-manager admin (`SystemAdminPage` / `/admin`, where
  org-level settings already live) via `GET/PATCH /api/org` (respect field allowlist; plant-manager
  only).
- **Playback:** the PA station fetches `breakSchedule`, and on its clock tick plays a bundled music
  clip when local time crosses a configured boundary — **once per event per day** (track last-fired
  date per slot in local state so a re-render/poll doesn't replay). Start vs stop may use different
  clips. No backend events needed — it's a client-side timer on the already-running station.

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
- **PA speak-once:** the atomic `paAnnouncedAt` claim guarantees each flag is spoken once even with a
  reload or a second station; the speech queue serializes playback so announcements never overlap.
- **PA offline:** if the station is closed/asleep, flags simply go un-spoken (in-app + WhatsApp still
  deliver); on restart it announces only currently-open, still-unannounced PA flags (not a backlog).
- **Break chime once/day:** last-fired-date per slot prevents replay; if the station was off at the
  boundary, that chime is simply skipped (no catch-up).
- **Quiet hours / rate-limiting:** out of scope for v1 (noted as a follow-up).

## Boundaries (isolation check)

`config/notificationRouting.ts` (the matrix — single source of truth for channel routing) ·
`taskEngine.markTaskReady` + `help_request` (producers) · `SystemFlag` + `flagVisibleTo` (event +
role/uid targeting) · `NotificationBell` (webapp consumer) · `AlertsBoardPage` (ops-mgr consumer) ·
`NotificationDelivery` (outbox) · `notificationDispatcher` (fan-out + retry) ·
`NotificationChannel`/`watiChannel` (transport, swappable) · `PaStationPage`/`speechQueue`/
`SpeechEngine` (PA consumer) · `Organization.breakSchedule` (config). **Adding/retargeting a message
type = one edit in the routing matrix** (no per-channel code changes). Swapping WATI = one new
`*Channel.ts`; multilingual TTS = one new `SpeechEngine`.

## Verification

Backend assertion suites (repo style; add to `npm test`):
1. **Dedupe:** flipping several tasks of one job to `ready` for the same role emits exactly one
   `task_ready` flag; a different role/job emits its own.
2. **Fan-out:** dispatcher resolves audience → only active, opted-in users with phones get delivery
   rows; opted-out / no-phone / inactive excluded; managers included for manager-eligible types.
3. **Idempotency/retry:** re-running the sweep doesn't duplicate deliveries; a forced send failure
   marks `failed`+`attempts`, and a subsequent sweep retries up to the cap then stops.
4. **WATI client mocked** (no live send in tests).
4b. **Routing matrix:** an `oos`/`low_stock` flag is marked for PA + WhatsApp + alerts board + bell
   per the matrix; a `ticket_assigned` flag is WhatsApp + bell only (no PA, not on the board);
   changing the matrix re-routes with no code change.
5. **Targeting:** a flag with `audienceUids:[u]` is visible to `u` (and to managers) but not to an
   unrelated role user; the dispatcher resolves `u` as a WhatsApp recipient (union with role-targeted
   users, deduped).
6. **PA claim:** `POST /api/flags/:id/pa-announced` succeeds once and 404s on the second call
   (speak-once); `GET /api/flags/pa` returns only PA-eligible, unannounced, org-scoped flags.

Manual / live:
7. `check:wati` passes; send one real `task_ready` to a test number via the approved template.
8. Bell: log in as the target role → bell badge appears → dropdown lists it → Acknowledge/Resolve
   works and the badge updates.
8b. Alerts board: as ops_manager, open `/alerts` → an open `help_request`/`low_stock` shows; resolve
   it → it clears; a `ticket_assigned` (not a board type) does **not** appear.
9. **PA:** open `/pa` on a device paired to the BT speaker → tap Start PA → trigger a `task_ready` →
   hear it spoken once through the speaker, screen shows the text; reload the page → it is not
   re-spoken.
9b. **I need help:** tap the help button → PA speaks the requester's name ("Ravi needs help");
   supervisors get the in-app + WhatsApp ping; (if repeat-until-ack enabled) it re-announces until a
   supervisor resolves it.
10. **Break chime:** set tea/lunch times a minute ahead in `/admin` → the PA station plays the clip at
   the boundary, exactly once.
11. Frontend `npm run build` clean; backend `npx tsc --noEmit` clean.

## Out of scope (later M2 slices / other modules)

- **Multilingual (Hindi/Kannada) server-side TTS** — v1 PA speaks English via the browser engine; the
  `SpeechEngine` interface lets a server-side multilingual engine drop in later without rework.
- PA audience-routing to multiple/zoned speakers; per-flag voice selection.
- A fuller **personal in-app feed page** + **native/mobile push** (webapp-only for now; the bell +
  alerts board cover the urgent need).
- Server-side SLA/deadline watcher + QC escalation (needs its own scheduled checker).
- FCM / native push; per-user in-app read receipts; inbound WATI two-way replies.
- M3/M4 reuse this bus for assignment/reminder notifications (separate specs).
