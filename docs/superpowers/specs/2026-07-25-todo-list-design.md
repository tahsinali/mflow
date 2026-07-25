# To-Do List — Design Spec

**Date:** 2026-07-25
**Status:** Approved (design), pending implementation plan
**Branch:** `feat/to-do-list`

## Purpose

MFlow has a rigid 28-task production workflow but **no lightweight place to track ad-hoc
work** — "chase the pending lab report," "re-order 25 kg bags," "reconcile June bank
statement." This feature gives the oversight/ops layer a to-do tool with two halves:

- a **personal** scratchpad, private to each user, and
- a **shared** team board of loose ends that any authorized user can add to, assign, and
  complete.

It is deliberately **not** a delegation system layered onto the production graph, and it is
**not** for the floor. It is a coordination aid for managers and specialists.

## Scope Gate — the seven roles

The entire feature (nav, pages, API, emails) is gated to exactly these roles:

```
plant_manager, ops_manager, inventory_manager, supervisor, analyst, quality_manager, accountant
```

Anyone outside them (miller, siever, packer, dispatcher, housekeeping) never sees the feature
and can never be assigned an item. A single constant `TODO_ROLES` is the one source of truth
for this list — referenced by the route middleware, the nav gating, and the assignee validator.

### Role-list drift to fix as part of this work

Two existing hardcoded role lists have already drifted and **omit `accountant`**, which would
half-break this gate. Both get fixed here:

1. `frontend/src/admin/UsersAdminPage.tsx:5` — its local `ROLES` array omits `accountant`, so
   the admin **cannot grant the accountant role** through the UI today (only the seeded
   `accounting@millstory.in` has it). Fix: derive the pill list from the canonical
   `ROLE_PRIORITY` in `frontend/src/auth/roles.ts` so it can't drift again.
2. `frontend/src/nav/navItems.ts:75` — `ALL_ROLES` omits `accountant`, and `WORKFLOW_ROLES`
   (= `ALL_ROLES` minus housekeeping) gates `/tasks` (My Tasks). Fix: ensure `/tasks` is
   reachable by `accountant` so their to-do section renders (see IA below). We do **not**
   reshuffle unrelated nav visibility — only enough that the to-do gate holds.

## Data Model

One new Mongoose model `Todo` (`backend/src/models/Todo.ts`), org-scoped. Not tied to
production jobs, so the test-data purge (`services/testData.ts`) never touches it — **no
`isTest` field**.

| Field | Type | Notes |
|---|---|---|
| `orgId` | string, indexed | From `res.locals.orgId` — never from body |
| `scope` | `'personal' \| 'shared'` | Personal → private to creator; Shared → team board |
| `title` | string, required | The one-liner |
| `notes` | string, optional | Context: links, background, sub-steps |
| `status` | `'not_started' \| 'in_progress' \| 'completed'` | Default `not_started` |
| `priority` | `'low' \| 'medium' \| 'high'` | Default `medium` |
| `dueDate` | Date, optional | Powers a computed **overdue** state (past due & not completed) — overdue is never stored |
| `assignedTo` | string (Firebase uid), optional | **Shared only.** Must resolve to an active org user holding a `TODO_ROLES` role |
| `completedAt` | Date, optional | Set automatically when `status` → `completed`; cleared if reopened |
| `completedBy` | string (uid), optional | Set/cleared alongside `completedAt` |
| `createdBy` | string (uid) | From `res.locals.uid` — never from body |
| `createdAt` / `updatedAt` | Date | Mongoose timestamps |

**Deliberately excluded (YAGNI, each can earn its way in later):** sub-tasks/checklists,
tags/categories, recurring to-dos, file attachments, a `cancelled` status (just delete),
start-date/date-range on an item (item keeps a single `dueDate`).

**Indexes:** `{ orgId, scope, status }` and `{ orgId, assignedTo, status }` cover the two
primary list queries.

## Permissions

| Action | Personal | Shared |
|---|---|---|
| Create | any `TODO_ROLES` user (for self) | any `TODO_ROLES` user |
| View | creator only | any `TODO_ROLES` user in the org |
| Edit fields / change status / assign | creator only | any `TODO_ROLES` user (collaborative board) |
| Delete | creator only | creator **or** a manager (`plant_manager` / `ops_manager`) |

Rationale for shared-delete: anyone can *complete* a shared item, but deletion is destructive,
so it's limited to the creator or a manager to prevent a teammate nuking someone's item.
Assigning is validated server-side: `assignedTo` must be an active org user holding a
`TODO_ROLES` role, else rejected with an opaque code.

## API — `backend/src/routes/todos.ts`

All routes behind `requireAuth` + a `TODO_ROLES` guard. `orgId`/`uid` always from
`res.locals`. Explicit field allowlist on create/update — no `...req.body`. Opaque error codes
(`todo_create_failed`, etc.); details logged server-side only.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/todos` | List, driven by query params (below). Server-side visibility + result cap |
| `POST` | `/todos` | Create (allowlisted fields; `scope` decides bucket) |
| `PATCH` | `/todos/:id` | Update fields / status / assignee (permission-checked) |
| `DELETE` | `/todos/:id` | Delete (permission-checked) |
| `POST` | `/todos/sweep` | Cron: daily due/overdue digest (see Emails) |

**`GET /todos` query params** — this is also the "keep the list finite" mechanism:

- `view=mine` → the caller's **personal** items **+** **shared items assigned to them**.
- `view=all` → all **shared** items in the org (personal items of others are never returned).
- `assignee=<uid>` → filter (view=all only).
- `status=<csv>` → filter by one or more statuses.
- `from` / `to` → **due-date range** filter (from → to).
- `q` → keyword search over `title` + `notes` **+ assignee name**. Since `assignedTo` is a
  uid, the server first resolves matching org users by `displayName` (case-insensitive
  contains) to a uid set, then matches todos whose `title`/`notes` match **or** whose
  `assignedTo` is in that set.
- **Default bound:** when no explicit range/status is given, return all open items
  (`not_started` + `in_progress`) plus items completed within the **last 30 days**. Older
  completed items appear only when the range is widened. Result set is server-capped
  (paginated) so it can never return "everything ever."

Status transitions use atomic `findOneAndUpdate` with the caller/permission condition in the
filter (no blind updates). Flipping to `completed` stamps `completedAt`/`completedBy`; flipping
away clears them.

## Information Architecture (frontend)

Two entry points, mirroring the existing `My Tasks` / `All Tasks` convention.

### 1. "My To-Dos" lives *inside* My Tasks (`/tasks`, `TaskQueue`) — no separate nav link

The `TaskQueue` page gains a to-do region. **Top-to-bottom order:**

1. **Assigned to-dos** — shared items assigned to the caller (what others are waiting on).
2. — labeled separator bar —
3. **Personal to-dos** — the caller's private items.
4. — labeled separator bar —
5. **Job tasks** — the existing production workflow cards, unchanged.

- **Manager with no worker role:** production part is empty → the page becomes *just* their
  to-dos, turning today's dead-empty page into their daily home.
- **Manager who also holds a worker role (miller/packer/…):** to-dos on top, then the
  separator, then their production run-cards — a clear visual break so a to-do is never
  mistaken for a production task.
- To make this reachable by `accountant` (not a `WORKFLOW_ROLES` member), `/tasks` visibility
  is widened to include the `TODO_ROLES`; the production half is simply always empty for them.
- Only the two to-do regions honour the seven-role gate; a non-`TODO_ROLES` worker sees the
  page exactly as today (production only, no to-do regions).

### 2. "All To-Dos" — a nav link in the *My Work* section

Placed in `navItems.ts` **My Work**, right after `All Tasks`, so all task-shaped things sit
together. Gated to `TODO_ROLES`. Route `/todos/all`. This is the shared coordination board:
every shared item regardless of assignee, including unassigned loose ends, with the assignee
filter and the full filter bar.

### Page layout (both surfaces)

New `frontend/src/todos/` module. Cards grouped under status headers
(**Not started / In progress / Completed**, Completed collapsed by default). Each card face:
a left colour-bar + pill for **priority**, an **overdue** (red) or due-soon (amber) badge, an
**assignee** chip (or italic *Unassigned* on the shared board), and a notes preview.

**Filter bar:** keyword search (title + notes + assignee name), assignee (All To-Dos only),
status, due-date **from → to** range.

**Tapping a card → overlay bottom-sheet** (not inline expand). Inline expansion would reflow
every card below it, violating the floor-UI-stability rule (cards must not jump). The sheet
shows full detail + notes + a status control + edit fields + delete, and is the same sheet used
for add/edit. The list stays frozen underneath.

## Email Alerts

Reuses the existing Resend + Cloud Scheduler plumbing (`services/email.ts`
`sendResendEmail`, the `x-cron-secret` sweep pattern from `routes/reminders.ts`, recipient
resolution via `user.notifyEmail || user.email`). New `services/todoNotify.ts`.

1. **On assignment (immediate).** When a shared item is assigned or reassigned, email the new
   assignee — *"You've been assigned: ‹title›, due ‹date›."* Skipped when a user assigns to
   themselves. Best-effort (failure never blocks the write).
2. **Daily due/overdue digest (cron).** `POST /todos/sweep`, same two-caller shape as the other
   sweeps (Cloud Scheduler `x-cron-secret` → all orgs; a manager token → own org, also the
   manual test hook). For **each user**, one email covering **their assigned shared items *and*
   their own personal items**, filtered to due-today/tomorrow + overdue, split into an
   **Overdue** section and a **Due today/tomorrow** section. One digest per day, business hours
   IST. A user with nothing due gets no email.

**Out of scope for v1** (note, don't build): emailing managers about *unassigned* overdue
shared items (they surface in-app via the red overdue badge only); any phone/push notification.

## Testing

- **Backend (L2 route-contract, supertest + firebase-auth mock):** role gate (a
  non-`TODO_ROLES` user gets 403 on every route); `orgId`/`createdBy` sourced from token not
  body; personal-item isolation (user B cannot see/edit/delete user A's personal item);
  shared-delete permission (non-creator non-manager blocked; manager allowed); assignee
  validation (assigning to a non-`TODO_ROLES` user rejected); `view=mine` vs `view=all` return
  sets; default 30-day-completed bound; status→completed stamps `completedAt`/`completedBy` and
  reopening clears them.
- **Digest sweep:** a user with an overdue assigned item + an overdue personal item gets one
  email listing both; a user with nothing due gets none; self-assignment sends no assignment
  email.
- **Frontend:** verify with `npm run build` (`tsc -b` is stricter than `tsc --noEmit`). Manual
  UI pass via the `verifier-ui` skill covering the My Tasks ordering (assigned → personal →
  jobs) and the overlay sheet.

## Files (anticipated)

**New:** `backend/src/models/Todo.ts`, `backend/src/routes/todos.ts`,
`backend/src/services/todoNotify.ts`, `frontend/src/todos/*` (list page, card, overlay sheet,
add/edit form), a shared `TODO_ROLES` constant.

**Edited:** `backend/src/index.ts` (mount route + register the sweep with the scheduler
alongside the other sweeps), `frontend/src/App.tsx` (route `/todos/all`),
`frontend/src/nav/navItems.ts` (All To-Dos entry + `ALL_ROLES`/`/tasks` accountant fix),
`frontend/src/tasks/TaskQueue.tsx` (to-do regions + separators),
`frontend/src/admin/UsersAdminPage.tsx` (role-pill drift fix).

## Explicitly Out of Scope

Manager→worker delegation onto the production graph; floor-role access; sub-tasks, tags,
recurring items, attachments; item date-ranges/start-dates; manager email for unassigned
overdue; phone/push notifications; any ₹ (to-dos carry no money, so nothing to gate).
