# Upkeep Verifier — verify/send-back, expiry+grace, notifications, digests

Status: sub-project 1 of 3 (Hygiene Score and the dashboard reimagine are separate, later specs).

## Scope

Unifies `ComplianceLog` (recurring maintenance/hygiene/pest/general checks) and `Incident`
(unplanned tickets) under one "Upkeep" umbrella for verification, notifications, and digests.
Both stay separate systems of record — this is a query/presentation-layer unification, matching
how "My Upkeep" already merges them today. No new merged collection.

## Verify outcomes

Two only, everywhere: **verify (pass)** or **send back (fail → rework)**. `ComplianceLog` already
works this way. `Incident`'s review UI drops the **reject** option — the backend route still
accepts the value harmlessly (unused going forward, and old `rejected` tickets keep their status
for history), but the frontend only offers approve/rework.

## Expiry + one-time grace extension (ComplianceLog only — recurring checks, not incidents)

`requiresVerify` on `ComplianceSchedule` defaults to `true` going forward (schema default only —
no backend migration; existing schedules are brought up to date in the UI by hand).

An occurrence — never logged, or a failed log sitting unredone — auto-expires **3 days** past its
due date: recorded as a real terminal `verifyState: 'missed'` outcome (audit trail + future
Hygiene Score input), and for a never-logged occurrence the schedule's effective due date advances
to the next cycle rather than staying stuck.

The **verifier** (not the assignee) can grant a **one-time** 3-day grace extension, directly, no
request step, from the compliance dashboard's overdue/attention rows. After that single grant, if
still undone, it expires for good — no second extension. Enforced by a unique index on
`(orgId, key)` in a new `ComplianceExtension` collection, where `key` identifies one occurrence
(`scheduleId|uid|dueDate`) or one rework item (`log:<logId>`) — the same "DB-level, not just a
pre-check" pattern the codebase already uses for `reworkOfLogId`.

## Notifications

New `Notification` model — written at the moment an event fires (send-back, newly missed), with
per-user state (`unseen` / `acknowledged` / `dismissed`). One model backs three surfaces: a bell
menu in `AppShell`, a "you have upkeep tasks" banner (same placement pattern as `PunchNudge`), and
the existing nav badge.

## Worker email on send-back

New best-effort pipeline modeled on `services/otApprovalNotify.ts` — fires when a `ComplianceLog`
fails or an `Incident` goes to `rework`, addressed to the performer/doer, carries the reason.

## Digests (both fire from the existing `/compliance/sweep` cron pass)

**Manager digest** — one email, two sections, "Today" (done/sent-back/not-done-today) and
"Pending" (unbounded backlog — overdue, failed-awaiting-rework, stale-awaiting-signoff, open
incidents). To supervisor/ops_manager/plant_manager/quality_manager, daily.

**My Pending Tasks** — new, personal, per person: assignees get their own outstanding checks,
verifiers get their own to-verify/to-review queue, someone who is both gets both sections in one
email. Silent when empty (no standing "nothing pending" reminder), matching the existing
`hasComplianceDigestContent` convention.

## Deferred (separate specs)

- Hygiene Score — aggregate + per-worker (completion/rework) + per-verifier (volume).
- Upkeep dashboard reimagine.
- Generalized Email Config admin page (parked until the packaged product exists; new pipelines use
  hardcoded role arrays like every other pipeline in the app today).
