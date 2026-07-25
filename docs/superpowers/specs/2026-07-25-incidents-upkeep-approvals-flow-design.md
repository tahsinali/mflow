# Incidents, Upkeep & Approvals Flow — Design

**Date:** 2026-07-25
**Branch:** `feat/improve-approvals-flow`
**Status:** Approved design — ready for implementation plan

## Problem

The facility-compliance area (Report an Incident, Maintenance, Repair, Hygiene, Pest
Control, Verify) grew organically and its workflow is not coherent:

- **Incidents are a dead end.** A reported incident (`ComplianceLog.isIncident`) routes to
  a verifier who can only "pass/fail" it, where "fail" means "reviewed, no action needed."
  Nothing turns a report into work. The code even comments "a manager turns it into a PO or
  a schedule if it needs doing" — but no mechanism links them. Reports go nowhere.
- **Repair is a bolt-on.** `/repair` is a separate cost-bearing surface that posts a payable
  directly to the AP ledger with **no review at all** — the one money path in the app that
  skips verification.
- **No material lists** anywhere — schedules carry a checklist + yes/no questions but nothing
  about parts/consumables a task needs.
- **No expense linkage** except the one bespoke repair→payable path.
- **Review is two-outcome** (pass / rework). We want three (approve / rework / reject).
- **The menu scatters** six related items across "My Work".

## Goals

1. Turn incident reporting into a real **report → triage → assign → do → review** lifecycle.
2. Unify repair as **unplanned work with two entry points** (report-first, or log-as-done).
3. Add optional, reference-only **material lists** to recurring tasks and incident actions.
4. Route every cost through the existing **Expense** flow (retire the bespoke repair payable).
5. Give reviewers full detail and three outcomes: **approve / rework / reject**.
6. Clean up the menu.

## Non-goals (YAGNI — explicitly out of scope this round)

- **No Consumables stock deduction** from material lists — reference + costing only.
- **No `in_progress` state** — a doer either holds an assigned action or has completed it.
- **No new money code** — reuse the `Expense` model end-to-end.
- **No changes to the recurring review ladder** (`services/complianceVerify.ts`).
- **No incident→PO/schedule auto-creation** — triage assigns a doer; it does not spin up a
  recurring schedule or a purchase order.

## Core model: two kinds of work, one review

Everything here is one of two things:

- **Recurring upkeep** — maintenance / hygiene / pest, born from a `ComplianceSchedule`,
  already assigned and due. **Barely changes.**
- **Unplanned work** — an incident or a repair, born from someone noticing a problem. **All
  new machinery lives here.**

They **share the work-review loop** (do → approve / rework / reject) but differ in front-half
and persistence:

| | Recurring upkeep | Unplanned work |
|---|---|---|
| Model | `ComplianceLog` (unchanged) | **new `Incident`** |
| Persistence style | Immutable attestation; a failed attempt spawns a new log, the old is never mutated | Evolving ticket + append-only `timeline` (same pattern as `Expense.history`) |
| Born as | Assigned + due | A report needing triage |

Incidents have outgrown the `isIncident` flag bolted onto `ComplianceLog`. A dedicated model
is cleaner than piling triage / assignment / review / expense fields onto an attestation log.
We are in beta (breaking past data is acceptable): a one-off migration moves existing
`isIncident` logs into `Incident` and the flag is dropped from new writes.

## Incident lifecycle

```
  reported ──► TRIAGE ──► assigned ──► doer does it ──► WORK REVIEW ──► approved ✔
 (anyone)   (manager)   (person/role)  (records +      (verifier)    ├─ rework ──┐
     │          │                       photos +cost)                └─ rejected ✖ │
 stop_work      └─ dismissed ✖ (reject-the-report, reason shown to reporter)       │
 → live alarm                                                                       │
                          ◄──────────────────── back to doer ◄──────────────────────┘

  reactive repair (supervisor logs "already fixed it, ₹800")
     └──────────────► enters at "done", skips triage & work-review ──► money review only
```

**Status values:** `reported → triaged → done → closed`, with terminal `dismissed`, plus a
review sub-state on the action. Concretely:

- `status`: `reported | assigned | done | approved | rework | rejected | dismissed`
  - `reported` — filed, awaiting triage.
  - `assigned` — triaged into action, has a doer.
  - `done` — doer recorded the action; awaiting work review.
  - `approved` — work review passed. Terminal.
  - `rework` — work review sent back; returns to the doer (who records a new action → `done`).
  - `rejected` — work review voided the action. Terminal.
  - `dismissed` — triage judged it not-a-real-problem / no action. Terminal. Reason shown to
    reporter.

**Steps & authority:**

- **Report** — any role. Quick form: type (maintenance / hygiene / pest), location, what they
  saw, photos, urgency (`note | attention | stop_work`). `stop_work` fires the immediate
  manager alarm (`emitFlag`, `compliance_incident`, severity `critical`) exactly as today.
  Reporting is enough — the reporter is not expected to fix it.
- **Triage** — the manager tier (`plant_manager, ops_manager, supervisor, quality_manager` =
  existing `COMPLIANCE_MGR`) in a new **Incidents** queue. Two actions:
  - **Dismiss** → `dismissed`, reason recorded and surfaced to the reporter (the reporter's
    "incidents I reported" view already exists — reuse it).
  - **Convert to action** → `assigned`: pick a **doer (person or role)**, set urgency,
    optionally attach a **material/parts list**.
- **Do** — the assigned doer records the action: notes, photos, optional material lines,
  optional cost. Status → `done`.
- **Work review** — a verifier (routed by the same ladder / named-verifier logic reused from
  compliance, keyed off the doer's role) sees the **full incident** (report + action +
  photos + materials) and picks:
  - **approve** → `approved`.
  - **rework** → `rework`, reason required; returns to the doer.
  - **reject** → `rejected`, reason required; voids the action, no redo.
- **Reactive repair** — a supervisor/manager logging an already-done fix creates an incident
  born at `done`, skipping triage and work review (they are the authority and the work already
  happened). It goes straight to the money review via the spawned Expense. This is the
  second entry point that replaces the standalone `/repair` surface.

**Timeline:** an append-only `timeline: [{ event, by, byName, at, note }]` records every
transition — `reported, triaged_dismissed, triaged_assigned, completed, sent_for_rework,
approved, rejected, expense_created`. Same shape and intent as `Expense.history`.

## Recurring upkeep — minimal change

`ComplianceSchedule` / `ComplianceLog` and their review loop are unchanged. **One addition:**
an optional **material list** on the schedule (`materials: [...]`, "what to bring"). No new
review states. Reject-at-review is available but expected to be rare here — a poorly-done
cleaning is normally reworked, not voided.

## Material lists — shared, reference-only

One shape everywhere:

```ts
materials: [{ item: string, qty?: number, unit?: string, cost?: number }]
```

- Optional on a `ComplianceSchedule` (what to bring for the recurring task).
- Optional on an `Incident` (set at triage as a parts plan, and/or at "done" as what was used).
- **Reference + costing only — no Consumables stock movement.** If material lines carry `cost`,
  their sum **pre-fills** the spawned Expense amount (editable). A directly-entered total cost
  overrides the sum.

## Money handoff → Expense

When an incident action (or reactive repair) carries a cost, it **spawns an `Expense`**,
pre-filled:

- `payee` = vendor (if any), `purpose` = e.g. `"Repair: roller-mill bearing · incident #1234"`,
  one line with the amount, `categoryKey` = a maintenance/repair category, `paymentTiming` =
  `paid` (already paid) or `due` (owed later), `source` linked to the incident via a new
  `incidentId` reference on the Expense (or via `purpose` + a stored `expenseId` on the
  incident — pick one FK direction in the plan; incident-holds-`expenseId` is preferred so the
  incident can show money status inline).

The Expense then runs the existing **verify / send-back / reject** loop and posts to the AP
ledger (settled cash-out for `paid`, open payable for `due`). **The bespoke
`upsertPayableForRepair` path is retired** — one money path for the whole app.

## Two reviews, cleanly separated

- **Work review** — "was it done properly?" — supervisor/verifier, on the `Incident`. Only when
  a *worker* performed the action (report-first path). Reactive repairs skip it.
- **Money review** — "is the spend legit and categorized right?" — plant_manager / accountant,
  on the spawned `Expense`, via machinery that already exists.

## Menu changes

"My Work" section:

| Today | Proposed |
|---|---|
| Report an Incident *(all roles)* | **Report an Incident** *(all roles)* — keep; gains a supervisor-only "already resolved (+cost)" mode = reactive repair |
| Maintenance / Hygiene / Pest *(3 personal leaves)* | **My Upkeep** *(one personal queue, sectioned by type)* — collapses 3 → 1; combined rework badge |
| Repair *(supervisor+)* | **removed** — absorbed into "Report an Incident → already resolved" |
| Verify | **Verify** — work-review queue; now also handles incident-action reviews |
| — | **Incidents** *(manager tier)* — **NEW**: triage queue + tracking register |

Collapsing the three personal queues trades per-type badge granularity for a single combined
rework badge on "My Upkeep". Confirmed as the desired tradeoff.

## Data model summary

**New `Incident` model** (fields, allowlisted on write — never spread `req.body`):

- `orgId`, `type` (`maintenance | hygiene | pest`), `status` (see lifecycle).
- Report: `reportedBy` (uid), `reportedByName`, `location`, `urgency`, `notes`, `photos[]`,
  `reportedAt`.
- Triage: `triagedBy`, `triagedByName`, `triagedAt`, `dismissReason`.
- Assignment: reuse the multi-assign shape — `assignedUids[]`, `assignedNames[]`,
  `assignedRoles[]` (a doer person or role).
- Action: `action: { by, byName, at, notes, materials[], cost }`, `photos[]` (action photos),
  `vendorId?`, `externalPerformer?`.
- Work review: `reviewState` (`not_required | awaiting | approved | rework | rejected`),
  `reviewRole` / `reviewUids[]` (routed like compliance), `reviewedBy`, `reviewReason`,
  `reviewedAt`, plus rework linkage (`reworkOfActionAttempt` / `attempt`) if we keep attempts.
- Money: `expenseId?`.
- `materials[]` (parts plan set at triage), `timeline[]`, `isTest`, `createdBy`, timestamps.

**`ComplianceSchedule`** — add optional `materials: [{ item, qty, unit, cost }]`.

**`Expense`** — add optional `incidentId` (or rely on the incident's `expenseId` FK; plan
picks the direction). Pre-fill helper for incident-spawned expenses.

**Migration** — move existing `ComplianceLog` docs with `isIncident: true` into `Incident`
(status derived from their `verifyState`), scoped by `orgId`. Beta: acceptable to drop the
old `isIncident` read paths afterward.

## Security notes (carry the existing rules)

- `orgId` from `res.locals.orgId`; `createdBy` / `reportedBy` from `res.locals.uid` — never
  from the body.
- Explicit field allowlists on all `Incident` / `Expense` writes — no `req.body` spreads.
- Status transitions via atomic `findOneAndUpdate` with a condition filter (e.g. only triage a
  `reported` incident; only review a `done` one) — no blind updates, decides races in the DB.
- Role checks on triage (manager tier), do (assigned doer), and review (routed verifier).
- Reviewer cannot review their own action (mirror `cannot_verify_own_work`).
- ₹ cost stripped for non-plant_manager readers at the route layer, as elsewhere.
- Opaque error codes to the client; details logged server-side only.

## Open implementation detail (decide in the plan, not blocking)

- FK direction between `Incident` and `Expense` (prefer incident-holds-`expenseId`).
- Whether incident work-review reuses `ComplianceLog`'s rework-attempt mechanics verbatim or a
  lighter per-incident equivalent (the incident is a single evolving ticket, so a status flip
  `done → rework → done` with the timeline may suffice — no second document per attempt).
