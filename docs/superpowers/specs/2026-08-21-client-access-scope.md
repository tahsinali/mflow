# Client Access — Scope

Status: scoping (no build started, no code written). The `feat/client-access` branch and its
worktree were retired 2026-08-24 — they held nothing but this document; this spec on `main` is the
whole of the work. Start fresh from `main` when it un-parks.

## Why

Clients want visibility into MFlow, scoped to their own data — not a stripped copy of internal
staff screens. Went through the full nav (`frontend/src/nav/navItems.ts`) section by section and
decided what's in/out.

## Access model (not yet designed in detail)

Every existing role is org-scoped (see everything in the org, filtered by *what* the role can
see). A client needs a new dimension: scoped by *whose* — their own `clientGstin` — on top of
that. This is a separate auth path (client login tied to a `clientGstin`), not a new entry in the
`User` role enum. Not yet designed; revisit before implementation.

## In scope for v1

- **Traceability** (`/jobs`, `/trace/:code`) — batch lookup, clientGstin-scoped. If a batch code
  doesn't belong to the logged-in client, show a scoping error ("this batch code does not belong
  to MOKSH, please try a MOKSH batch code") rather than a generic not-found.
- **PO status + workflow tasks — ONE combined page**, not two. Built as a trimmed, clientGstin-filtered
  version of **Job Tracer** (`/po/progress`, `PoProgressPage.tsx`) — it already does SO → PO → Job
  → per-task board (done/in-progress/waiting/blocked) with no ₹. Needs: filter to the client's own
  SOs/POs, strip `assignedToName` (internal staff identity), decide how `Held Jobs` status surfaces
  here (see below).
- **Held Jobs** — client sees when their order is on hold (not hidden/softened).
- **Finished Goods stock** (`FinishedGoodsLot`, keyed by `clientSku`) — "your SKU: X units ready to
  ship." Cleanly scopable, no schema gap.
- **Packing Materials stock** — client sees stock of their own packing materials. **Schema gap**:
  `PackingMaterial` has no `clientGstin` field — "belongs to a client" is currently just a naming
  convention (e.g. "MOKSH 1kg pouch"), not an enforced link. Needs either a client field added to
  the model, or derivation via which SKUs/`MaterialBom` consume that material. Not yet resolved.
- **Lab Reports** — clients need to see these. Also need a **downloadable COA PDF** per report (see
  Open Topics — HACCP below).
- **Hygiene/upkeep** — facility-wide, same view for every client (not per-line/per-equipment — see
  Open Topics). New curated summary page; none of the existing internal Upkeep pages are a safe
  slice as-is (they expose staff assignment and verifier chains).

## Out of scope for v1

Raw Materials, Intermediate Goods, Consumables, Raise/Approve PO, all My Work internal execution
tools (Milling Planner/Production, My Tasks, All Tasks, All To-Dos, Dispatch, Upload Sales Orders),
My Warehouse, HR-Ops (all of it), all Dashboards, Held Flour, Flour QC Queue, Incoming Inspection,
Lab Test Orders (internal ordering workflow, has ₹ quotes), Worker History, Manage Makeup Jobs, all
of Money (GRNs, Dispatches, Reimbursements, Expenses, Ledger, Bank Statements, Inventory Value,
MIS, Profit Opportunity, Cash Flow), all of Setup.

## Open topics (revisit later, not designed yet)

- **HACCP paper-record printability.** Indian food inspectors expect paper records. Beyond the COA
  PDF for lab reports, need to think through which client-facing (and possibly internal) records
  should be printable/exportable in a form that holds up as a HACCP record — not just lab reports,
  potentially traceability and hygiene/compliance logs too. Open question, not scoped yet.
- **Line-specific hygiene visibility** — considered and dropped for v1 (facility-wide instead).
  `ComplianceSchedule` maintenance-type entries do link to `equipmentId`, and `Task`/`MillRun` do
  record which equipment processed a job, so a per-client "equipment that touched your batch" view
  is theoretically traceable for maintenance logs. But hygiene/pest schedules use a free-text
  `target` (zone/station), not an equipment link — no queryable join exists today. Would need a
  schema change to revisit.
- **PackingMaterial → clientGstin link** — see Packing Materials above.
