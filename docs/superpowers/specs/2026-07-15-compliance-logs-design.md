# Compliance Logs — Maintenance & Repair, Hygiene, Pest Control

**Date:** 2026-07-15 · **Status:** Built (not yet deployed)

## Goal

Three HACCP-facing record surfaces the mill can show an auditor, built as **active
compliance management** (not passive logging): the system knows each activity's schedule,
surfaces due items to the responsible person, and raises a consolidated "overdue" alarm.

## Approach — one engine, three log types

A single engine discriminated by `type: maintenance | hygiene | pest`, rather than three
independent stacks. The compliance skeleton is identical across all three
(*schedule → due → log entry → verify → overdue alarm*); only a handful of type-specific
fields differ, and those live on the log entry, not the schedule.

## Data model

- **`ComplianceSchedule`** — the recurring definition: `type`, `title`, `target`/`equipmentId`,
  `frequency` (daily/weekly/monthly/quarterly, + optional `intervalDays`), `assignedTo` (Firebase
  uid) + `assignedToName`, `vendorId`, `requiresVerify`, `nextDueAt`, `lastCompletedAt`, `active`.
- **`ComplianceLog`** — one recorded event. `scheduleId` is **nullable** so reactive repairs / pest
  sightings / one-off cleaning can be logged ad-hoc. `performedBy` (uid) or `externalPerformer`
  (vendor tech), `result` ok/fail, `notes`, `details` (type-specific bag), `photos[]`
  (Firebase Storage URLs), `verifiedBy/At`.

## Access model

| Surface | Roles |
|---|---|
| **My Compliance** (`/compliance`) — personal due list, shows only *your* assigned items | all roles |
| **Maintenance / Hygiene / Pest** registers (`/compliance/{type}`) | plant_manager, ops_manager, supervisor, quality_manager |
| **Schedules & Setup** (`/compliance/setup`) | same four |

Workers record their cleaning via **My Compliance** (a schedule assigned to them). Registers +
schedule setup are managerial. **₹ cost is plant_manager-only** — stripped server-side (`stripCost`)
on every read.

## Behaviour

- Completing a scheduled item writes a log and advances `nextDueAt` by one period (`advanceDue`,
  IST-anchored). Ad-hoc entries (no schedule) are a managerial action.
- **Photos**: captured client-side (`<input capture>`), uploaded to Firebase Storage under
  `compliance/{orgId}/{uid}/…`, only the download URL is stored.
- A `result: 'fail'` emits an immediate `compliance_fail` flag to managers.
- **Overdue sweep** (`POST /api/compliance/sweep`) mirrors `/quality/qc-digest`: `x-cron-secret`
  runs all orgs (schedule daily in Cloud Scheduler), a manager runs their own org. Raises ONE
  idempotent `compliance_overdue` SystemFlag/day, resolves it when caught up.

## API

`GET /mine` · `GET /schedules?type=` · `POST /schedules` · `PATCH /schedules/:id` ·
`POST /schedules/:id/deactivate` · `GET /logs?type=&from=&to=` · `POST /logs` ·
`POST /logs/:id/verify` · `GET /assignees` · `GET /equipment` · `POST /sweep`

## Mobile-first

Worker surface (My Compliance) and all registers reflow to stacked cards; forms use full-screen
bottom-sheet modals with large tap targets and direct camera capture.

## Deploy prerequisites (not done — build only)

1. **Firebase Storage rules** must allow authenticated writes under `compliance/**`.
2. **Cloud Scheduler** job hitting `POST /api/compliance/sweep` with `x-cron-secret` (daily, end of
   IST day) — same pattern as the QC digest — for the overdue alarm to fire automatically.

## Tests

`backend/src/test-compliance-routes-contract.ts` — 12 L2 route-contract tests: role tiers, tenant
isolation, personal bucketing, worker-owns-schedule rule, ad-hoc-is-managerial, ₹-stripping,
schedule advance, frequency math. All green.
