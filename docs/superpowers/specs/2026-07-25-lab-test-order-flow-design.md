# Lab-Test Order Flow — Design

**Date:** 2026-07-25
**Branch:** `feat/improve-approvals-flow`
**Status:** Approved (forks settled inline) — building

## Problem

Today `ExternalLabTest` only records an *uploaded* report (`appliesToProducts` + validity window); the
`external_lab_lapsed` sweep flags expiring coverage. There is no way to **order** lab reports: decide
what to test, cost it, get it approved, and pay for it. We also can't express *how often* each product
should be tested — the 3-month standard is applied uniformly, which over-tests low-value SKUs.

## Goals

1. **Order lab reports** — an itemized request: per line a product (or products), a test description,
   and a cost, with an optional quotation file attached (stored as-is, **no parse**).
2. **Per-item approval** by plant_manager — each line **approve / rework / reject** independently.
3. On approval, **hand off to the expense flow** — auto-create one pre-filled Expense **draft** for the
   requestor covering all approved lines; they file it via the normal expense flow.
4. **Emails** on: raised, sent-for-rework, rejected, approved.
5. **Dunning** — if the expense isn't filed within 2 days of approval, a daily email to the requestor,
   the approver, and plant managers until it's filed.
6. **Per-product cadence** on the lab-reports page — every 3 months / every 6 months / never — driving a
   *non-binding* "due for a lab report" list.

## Settled decisions (forks)

- **Expense: auto-draft** (not "instruction only") — makes "filed?" trackable for the dunning.
- **One expense per order** (sum of approved lines), not per line.
- **Cadence config lives on the lab-reports page**, not product config (deliberate — better UX here).

## Reuse

This is mostly the machinery we just shipped for incidents:
- Per-item approve/rework/reject ≈ incident review.
- Auto-draft Expense ≈ incident→expense spawn (but status `draft`, owned by the requestor, so *they*
  submit — the "file the expense" step).
- Transactional emails ≈ `expenseNotify` (`sendResendEmail`, `resolveRoleRecipients`/`emailsForRoles`).
- Dunning ≈ the daily cron-secret sweep shape (`labTestSweep`, payable alerts).
- Late invoice handled by the **receipt-after-close** we just built.

## Data model

**`LabTestOrder`** (allowlisted writes; never spread `req.body`):
- `orgId`, `status`: `open | approved | rejected | cancelled`.
- Request: `requestedBy` (uid), `requestedByName`, `requestedAt`, `notes`, `quotationFiles: [{url,name}]`.
- `items: [{ _id, products: [productKey], description, cost, status: pending|approved|rework|rejected,
  reviewReason, decidedBy, decidedByName, decidedAt }]`.
- Rollup: `approvedAt` (set when the order resolves with ≥1 approved), `approvedTotal`.
- Handoff: `expenseId`.
- Dunning: `lastReminderAt`.
- `timeline: [{event, by, byName, at, note}]`, `isTest`, `createdBy`, timestamps.

**Item lifecycle:** `pending → approved | rejected | rework`. A `rework` item goes back to the requestor,
who edits it (products/description/cost) → back to `pending`. The **order resolves** when no item is
`pending` or `rework`. Resolution with ≥1 `approved` → `status: approved`, spawn the expense draft, email
`approved`. All rejected → `status: rejected`, email `rejected`.

**`LabReportPolicy`** — `{ orgId, productKey, cadenceMonths: 3 | 6 | null }`, unique `(orgId, productKey)`.
`null` = never. Absent = default 3 (the standard). Managed on the lab-reports page.

**`Expense`** — add optional `labOrderId` (reverse link; dunning reads the draft's status). New default
category `lab_tests` ("Lab Tests", `usableFor: ['expense']`).

## Roles

- **Raise / edit-rework / cancel:** quality_manager + managers (plant_manager, ops_manager).
- **Approve / rework / reject (per item):** **plant_manager only** (consistent with PO approval + ₹).
- **Cadence config:** plant_manager + quality_manager (the lab-reports WRITE roles).
- ₹ (costs) plant_manager-only on reads elsewhere; here the requestor (quality_manager) necessarily sees
  the costs they entered, and the approver is plant_manager — no ₹ leak to floor roles.

## Flows

**Raise** → `open`, all items `pending`; email approvers. **Review** (plant_manager) decides each item;
`rework`/`reject` require a reason; `rework` emails the requestor. When the order resolves: approved →
spawn the draft (`lab_tests` line = `approvedTotal`, quotation carried as the receipt), link `expenseId`,
email the requestor "approved — file the expense"; all-rejected → email the requestor.

**File** → the requestor opens the pre-filled draft in Expenses and submits it; the normal expense flow
(verify → ledger) takes over. The lab invoice, arriving later, is attached via receipt-after-close.

**Dunning** → `POST /api/lab-orders/reminder-sweep` (cron secret → all orgs; manager → own org): for each
`approved` order whose `expenseId` draft is still `draft` (unfiled) and `approvedAt + 2d < now`, email
requestor + approver + plant managers, at most once/day (`lastReminderAt`). Needs a daily Cloud Scheduler
job (like the other sweeps) — flagged as one-time infra.

**Cadence / due list** (lab-reports page): `GET /api/lab-tests/coverage` returns, per configured product,
`{ productKey, cadenceMonths (effective), lastTestedAt, due }` where `due` = `never? false : (no current
report OR lastTestedAt + cadence < now)`. `PUT /api/lab-tests/cadence { productKey, cadenceMonths }`.
Non-binding — a suggestion list, never a block.

## Security

- `orgId`/`requestedBy`/`createdBy` from `res.locals`; explicit allowlists; atomic conditioned updates on
  every item decision and on order resolution (no blind writes; races decided in the DB).
- Approver ≠ requestor is not required (a plant_manager may approve their own raise — different from the
  self-review rule, because approving spend you requested is a normal manager action; the audit trail
  records who did both). *If undesired, easy to add later.*
- Emails best-effort (`sendResendEmail` never throws), never block the request.

## Non-goals

- No quotation parsing. No vendor/GRN mechanics (a lab order is not a stock PO). No per-line expenses.
- No auto-creation of the `ExternalLabTest` record — that still happens when the report is uploaded after
  the test is done (existing flow). The order is about getting the test *commissioned and paid for*.
