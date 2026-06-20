# M3 — Action-Item Ticketing — Design

**Date:** 2026-06-20
**Module:** M3 (of the M1–M6 capability roadmap; see `BACKLOG.md` §2).
**Status:** Design approved; ready for implementation plan.
**Scope:** Backend (`Ticket` model + routes + due sweep + a small bus extension) and frontend
(Action Items page + detail/thread, wired into the M1 drawer).
**Depends on:** M1 (nav entry + shell) and M2 (notifications bus — assignment + due reminders ride it).
M4 (checklists) reuses M3's assignment/due/status/notify substrate (see "Shared base for M4").

## Problem

There is no way to capture an **ad-hoc action item** ("fix the leak on Mill 3", "follow up with
vendor X"), give it an owner, a due date, and a status, and track it to closure with updates. The
task engine only covers the fixed 28-step production graph; everything off-graph is tracked in
people's heads or on paper.

## Goal

A **lightweight ticketing** tool: anyone raises a ticket, assigns an **owner** (+ optional
**watchers**), sets priority and a due date, and tracks it through a small status lifecycle with an
**update/comment thread**. Assignment and due-soon/overdue events notify via the M2 bus (in-app +
WhatsApp). Deliberately lean — not Jira.

## Decisions (locked this session)

- **Assignee:** exactly one **owner** (an individual `User`), plus optional **watchers** (followers
  who are notified but not responsible).
- **Reminders:** notify the owner on assignment immediately; plus a **due-soon / overdue sweep**
  (mirrors the po-expiry `setInterval`) that emits flags → in-app + WhatsApp.
- **Permissions:** **anyone** authenticated can create a ticket and set/change the owner.
- **Short ID:** `TKT-####` via the existing `Counter` (new `assignTicketId` in `services/shortId.ts`).
- **Optional:** priority (low/normal/high), link to a related entity (job/PO/equipment).

## Bus extension (needed by M3; fold into M2)

M2's `SystemFlag` targets **roles** (`audience[]` + `flagVisibleToRole`). Tickets target
**individuals**. So extend the bus (one place, reused by M3 + M4):
- `SystemFlag`: add `audienceUids: { type: [String], default: [] }`.
- Visibility: generalize `flagVisibleToRole(audience, role)` → `flagVisibleTo(flag, uid, roles)` =
  managers see all **OR** `uid ∈ audienceUids` **OR** role matches `audience`/`common`. Update the
  `/api/flags` filter accordingly.
- Dispatcher (WhatsApp) + PA: resolve recipients from `audienceUids` directly (those specific users),
  in addition to the existing role resolution.
This is a small, general capability; it belongs in the M2 bus and is listed here as M3's hard
dependency.

## Data model — `models/Ticket.ts` (new)

```
Ticket {
  orgId (index),
  shortId,                       // 'TKT-123', unique per org
  title (required), description,
  priority: 'low'|'normal'|'high'        (default 'normal'),
  status:   'open'|'in_progress'|'blocked'|'done'|'cancelled'  (default 'open'),
  ownerUid, ownerName,           // the responsible individual (denormalized name for display)
  watcherUids: [String],
  dueDate: Date,                 // plain calendar date
  relatedRef: { kind, id },      // optional: 'job'|'po'|'equipment' + id (like SystemFlag.payload)
  createdBy, createdByName,
  updates: [{ by, byName, at, text, statusChange?, fieldChange? }],  // thread + audit trail
  closedAt,
  dueSoonNotifiedOn: Date, overdueNotifiedOn: Date,   // sweep dedupe (one ping/day/state)
  // timestamps
}
```
Indexes: `{orgId, status}`, `{orgId, ownerUid, status}`, `{orgId, dueDate}`, unique `{orgId, shortId}`.

## Routes — `routes/tickets.ts` (new)

All `requireAuth`; `orgId`/`createdBy` from `res.locals` (never body); explicit field allowlists.

- `GET /api/tickets?filter=mine|raised|watching|all&status=` — org-scoped list. `mine` =
  `ownerUid=uid`; `raised` = `createdBy=uid`; `watching` = `uid ∈ watcherUids`; `all` = every org
  ticket (it's a shared board — all authenticated users may browse). Default sort: open first, then
  due date asc, overdue on top.
- `POST /api/tickets` — allowlist `{ title, description, priority, ownerUid, watcherUids, dueDate,
  relatedRef }`. Generates `shortId`; resolves `ownerName`/watcher validity via `User` lookup
  (same-org only); emits a `ticket_assigned` flag to the owner (+ `ticket_watch` info to watchers).
- `PATCH /api/tickets/:id` — allowlist `{ title, description, priority, status, ownerUid,
  watcherUids, dueDate, relatedRef }`. Atomic `findOneAndUpdate` (org-scoped). Each owner change /
  status change appends an `updates[]` entry (statusChange/fieldChange) and emits the matching flag
  (owner change → notify new owner; status→done/cancelled → notify creator + watchers).
- `POST /api/tickets/:id/comment` — allowlist `{ text }`; appends an `updates[]` entry; notifies
  owner + watchers (excluding the commenter).

Opaque error codes (`ticket_create_failed`, …); details logged server-side only.

## Due-soon / overdue sweep — `services/ticketSweep.ts` (new)

`sweepTicketReminders()` (mirrors `sweepExpiredPos` exactly; wired in `index.ts` next to the po
sweep via `setInterval`, daily + an initial run):
- Open/in_progress/blocked tickets with a `dueDate`:
  - **due-soon** (due within `N` days, configurable; default e.g. 1) and `dueSoonNotifiedOn != today`
    → emit `ticket_due_soon` flag (`audienceUids=[owner, …watchers]`), set `dueSoonNotifiedOn=today`.
  - **overdue** (dueDate < today) and `overdueNotifiedOn != today` → emit `ticket_overdue`, set
    `overdueNotifiedOn=today`.
- Flags flow to in-app + WhatsApp through the M2 dispatcher (and PA if `ticket_overdue ∈ PA_TYPES`).
- Add `ticket_assigned`/`ticket_due_soon`/`ticket_overdue` to M2's `WHATSAPP_TYPES` as desired.

## Frontend — `frontend/src/tickets/`

- `TicketsPage` (`/tickets`, "Action Items"): tab filter (Assigned to me / Raised by me / Watching /
  All); rows show `shortId`, title, owner, due date (overdue in red), a **status icon**
  (lucide, color per status), priority chip. "New action item" button.
- `TicketDetail`: header (status/owner/due/priority editable inline), the update **thread**, an
  add-comment box, add/remove watchers.
- `NewTicketForm`: title, description, owner (user picker), watchers, priority, due date, optional
  related entity.
- **Nav:** add an **Action Items** item to `navItems.ts` (Work section, all roles) — depends on M1.
- Status-icon map lives in one `tickets/status.ts` (single source for icon + color + label).

## Shared base for M4 (no premature framework)

M4 (checklists) will reuse these concrete pieces — extract them small, don't abstract early:
- `services/assignments.ts` — `resolveUser(orgId, uid)` (name lookup) + `notifyAssignment(...)` and
  `notifyWatchers(...)` helpers that emit the right user-targeted flags via the bus.
- The **due-soon/overdue sweep pattern** (M4's scheduled-checklist reminders mirror it).
- The `updates[]` thread shape and the status-icon convention.
Everything else (the `Ticket` model, routes, pages) is M3-specific.

## Error handling

- Atomic `findOneAndUpdate` for status/owner transitions (no blind writes); org-scoped filters
  prevent cross-tenant access (IDOR).
- Owner/watcher uids validated against same-org `User` docs before write.
- Sweep dedupe via `*NotifiedOn=today` guards (no nag storms; idempotent re-runs).
- Unknown owner / inactive user → assignment allowed but no WhatsApp recipient resolves (in-app
  still lists it); consistent with M2's no-recipient handling.

## Boundaries (isolation check)

`Ticket` (model) · `routes/tickets` (API) · `ticketSweep` (reminders) · `services/assignments`
(shared notify helpers) · `tickets/*` (FE). Bus stays the single notification path; adding a ticket
event = emit a flag. No coupling to the production task engine.

## Verification

Backend assertion suites (add to `npm test`):
1. **Create** generates a unique `TKT-#` and emits `ticket_assigned` to the owner; watchers get
   `ticket_watch`.
2. **Reassign** (PATCH owner) appends an `updates[]` entry and notifies the new owner.
3. **Comment/status** append to the thread; status→done notifies creator + watchers.
4. **Sweep:** a ticket due tomorrow emits one `ticket_due_soon` (and not again same day); an overdue
   ticket emits one `ticket_overdue`; done/cancelled tickets are skipped.
5. **Tenancy:** another org's ticket is invisible/unmodifiable.
6. **Bus extension:** `audienceUids` makes a flag visible to that uid and resolves them as a WhatsApp
   recipient.

Manual / live:
7. Raise a ticket, assign an owner with WhatsApp opt-in → owner sees in-app badge + gets WhatsApp.
8. Set due date to yesterday → next sweep delivers an overdue reminder once.
9. `npx tsc --noEmit` clean both ends.

## Out of scope (later / other modules)

- Recurring/scheduled checklists — that's **M4** (reuses this substrate).
- Sub-tasks, attachments/photos, SLA policies, time tracking, cross-org sharing.
- Bulk operations, saved filters, ticket templates.
