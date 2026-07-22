# Reimbursements — Design Spec

**Date:** 2026-07-22
**Status:** Approved, ready for implementation plan
**Branch:** `feat/reimbursements`

## Purpose

Let any staff member file an out-of-pocket expense claim, route it through a
plant-manager approval flow (with send-back-for-rework and terminal reject), and
on approval post an open payable to the operational AP ledger so the payout shows
in Cash Flow and can be settled. Replaces the `ReimbursementsPage.tsx` stub.

This also seeds MillStory's **expense-classification** layer: expense categories
are first-class configurable data (not a hardcoded enum) so future work can build
per-category reports and financial statements on top without a migration.

## Actors & Visibility

- **Any authenticated user** — submits claims; sees **only their own** claims and
  their own ₹. Self-owed money is always visible, so this does not breach the
  `plant_manager`-only ₹-visibility rule ([[mflow_rupee_visibility_gating]]).
- **plant_manager** — sees all claims; approves / sends back / rejects / marks
  paid; edits expense categories and the accounting email.
- **One** nav link, `Reimbursements`, visible to all roles. The page is
  **role-adaptive**: `plant_manager` sees the approval queue + full history;
  every other role sees only their own request form + their own request history.
  There is no second link and no separate "My reimbursements" entry.

Single-level approval only. An ops_manager→plant_manager two-step is explicitly
out of scope (YAGNI for a ~10-person mill).

## State Machine

```
draft ──submit──▶ submitted ──┬─ approve ────▶ approved ──mark paid──▶ paid
                              │
                              ├─ send back ──▶ needs_info ──resubmit──▶ submitted
                              │
                              └─ reject ─────▶ rejected   (terminal)
```

- **`needs_info` (rework)** — approver bounces the claim back with a required
  reason. The submitter edits the **same record** (fix amounts, re-upload
  receipts, add notes) and resubmits. One evolving record + an append-only
  `history[]`, NOT a spawned sibling. (Contrast compliance rework, which spawns a
  new attempt because physical work was redone; here only the *claim* is being
  corrected — see [[mflow_compliance_verification]].)
- **`reject`** — terminal denial for a claim that is not fixable ("not
  reimbursable"). Distinct from send-back, which is a fixable problem.
- Approve / send-back / reject act at the **claim level**. If the approver
  disputes one line, they send the whole claim back with a reason — the approver
  never silently edits amounts. Partial / line-level approval is a noted future
  option, not built now.
- A submitter may **withdraw** a `draft` / `submitted` / `needs_info` claim
  (→ `withdrawn`, terminal). No ledger impact (no payable exists yet).

## Data Model

### `ReimbursementClaim` (new model)

| Field | Type | Notes |
|-------|------|-------|
| `orgId` | String, required, indexed | from `res.locals.orgId` |
| `submittedBy` | String (uid) | from `res.locals.uid` |
| `submittedByName` | String | display snapshot |
| `status` | enum | `draft \| submitted \| needs_info \| approved \| rejected \| paid \| withdrawn`; default `draft` |
| `lines` | `[ReimbursementLine]` | ≥1 required to submit |
| `total` | Number | derived server-side = Σ line amounts; never trusted from body |
| `history` | `[HistoryEvent]` | append-only audit trail |
| `sendBackReason` | String | last send-back reason (also copied into history) |
| `rejectReason` | String | reject reason (also in history) |
| `decidedBy` / `decidedByName` / `decidedAt` | String / String / Date | last approve/reject actor |
| `payoutMethod` | enum | `cash \| bank \| payroll`; set at mark-paid |
| `paidAt` | Date | set at mark-paid |
| `isTest` | Boolean | `settings.mode === 'pilot'` set inline at create; NOT in purge scope (not job-linked) |
| `createdBy` | String, required | from `res.locals.uid` |
| timestamps | | `createdAt` / `updatedAt` |

**`ReimbursementLine`** (subdocument):

| Field | Type | Notes |
|-------|------|-------|
| `categoryKey` | String, required | stable key into org's category config |
| `categoryLabel` | String, required | **snapshot** of label at submit time (survives later renames) |
| `description` | String | free text |
| `amount` | Number, required, ≥0 | |
| `expenseDate` | Date, required | when the expense was incurred |
| `receipts` | `[{ url, uploadedAt, by }]` | Firebase Storage download URLs, client-uploaded |
| `noReceipt` | Boolean, default false | escape hatch |
| `noReceiptReason` | String | **required when `noReceipt` is true** |

Per-line receipt rule: each line must have ≥1 receipt **or** `noReceipt` +
`noReceiptReason`. Enforced server-side at submit/resubmit.

**`HistoryEvent`** (subdocument): `{ event, by, byName, at, note }` where
`event ∈ submitted | sent_back | resubmitted | approved | rejected | paid | withdrawn`.

### Category config (on `Organization.settings`)

```
expenseCategories: [{ key: String, label: String, active: Boolean }]
```

- Editable on the System Admin page by `plant_manager`.
- Seeded starter set: Travel, Fuel, Supplies, Food, Misc (stable keys:
  `travel`, `fuel`, `supplies`, `food`, `misc`).
- Deactivating a category hides it from new-claim pickers but never rewrites
  historical line snapshots.
- Line items snapshot `categoryLabel` but retain `categoryKey`, so future
  per-category expense reports aggregate cleanly by key.

### Accounting email (on `Organization.settings`)

```
accountingEmail: String   // default 'accounting@millstory.in'
```

Editable on the System Admin page, alongside `poNotifyEmails` /
`financeNotifyEmails`. Empty ⇒ accounting copies are simply not sent.

## Ledger Integration

Reuse the `AccountEntry` AP pattern (mirrors `upsertPayableForRepair` in
`services/accountEntries.ts`). Add `'reimbursement'` to the `source.kind` enum.

- **On approve** — `upsertPayableForReimbursement(orgId, claim)`: an **open**
  payable, `party.name` = the employee's display name, `party.gstin` unset,
  `amount` = claim total, `issuedAt` = approve time, `termsDays` = 0 (pay on
  approval) unless a future org default says otherwise, `dueDate` = issuedAt.
  Idempotent on `(orgId, 'reimbursement', claim._id)` so re-approve updates in
  place.
- **On mark paid** — settle the entry (`settleEntry`) and set the claim's
  `payoutMethod` + `paidAt`. One user action; the claim transition and the settle
  are done together server-side.
- **On reject after approve** (edge case) — `cancelEntryForSource(orgId,
  'reimbursement', claim._id)`; the entry stays for history, out of cash flow.
- One payable per **claim** (total), never per line.

## Notifications

Reuse `services/email.ts`. Recipients:

| Event | To |
|-------|----|
| `submitted` / `resubmitted` | `accountingEmail` + plant_manager(s) — action needed |
| `approved` / `paid` | submitter + `accountingEmail` — paper trail |
| `sent_back` / `rejected` | submitter — with the reason |

A daily digest of pending claims via the existing escalation ladder
(`services/escalation.ts`, see [[mflow_escalation_inventory]]) is a noted future
enhancement, not built now.

## API Surface (routes/reimbursements.ts)

All routes org-scoped via `res.locals.orgId`; role checks as noted.

| Method + path | Role | Purpose |
|---------------|------|---------|
| `GET /reimbursements/mine` | any | caller's own claims |
| `POST /reimbursements` | any | create draft |
| `PATCH /reimbursements/:id` | owner, editable states | edit draft / needs_info lines |
| `POST /reimbursements/:id/submit` | owner | draft/needs_info → submitted (validates receipts, recomputes total) |
| `POST /reimbursements/:id/withdraw` | owner | → withdrawn |
| `GET /reimbursements` | plant_manager | all claims (filters: status, submitter) |
| `POST /reimbursements/:id/approve` | plant_manager | → approved + upsert payable |
| `POST /reimbursements/:id/send-back` | plant_manager | → needs_info (reason required) |
| `POST /reimbursements/:id/reject` | plant_manager | → rejected (reason required) |
| `POST /reimbursements/:id/mark-paid` | plant_manager | → paid + settle payable (method required) |
| category CRUD | plant_manager | via existing System Admin route (`routes/admin.ts`) |

Every transition uses atomic `findOneAndUpdate` with a status-condition filter
(no blind updates). `total` is always recomputed server-side from `lines`.

## Security (per CLAUDE.md rules)

- `orgId` from `res.locals.orgId`; `submittedBy` / `createdBy` from
  `res.locals.uid` — never from body.
- Explicit field allowlists on create/patch — no `...req.body` spread; `total`,
  `status`, `history`, `isTest` are server-controlled, never client-set.
- Atomic `findOneAndUpdate` + status filter on every transition.
- Role check on approve / send-back / reject / mark-paid.
- Self-scoping enforced in the query (`submittedBy: res.locals.uid`) on all
  owner routes — a user cannot read or mutate another's claim.
- Opaque error codes to client; details logged server-side only.

## Frontend

**`ReimbursementsPage.tsx`** (replace stub) — a **single role-adaptive page**
behind one nav link. It branches on the caller's role:

- **plant_manager** — approval view: the queue of incoming requests (status
  pills + ₹ totals bar for pending / approved-unpaid), plus full approval
  history. Per-claim drawer shows line detail + receipts and the approve /
  send-back / reject / mark-paid actions.
- **every other role** — requestor view: file a claim (multi-line form, category
  dropdown from active config, per-line receipt picker via `LocalPhotoPicker` +
  escape hatch), plus their own request history — track status, edit + resubmit
  when sent back, withdraw.

The page composes two view components (`ApprovalQueueView`, `MyRequestsView`)
under the one route so the branch is a clean role check, not duplicated routing.

- **System Admin** — add "Accounting messages email" field + expense-category
  editor (add / rename / activate-deactivate).
- Nav (`navItems.ts`) — a single "Reimbursements" entry, visible to all roles;
  its target renders the role-appropriate view. No plant-manager-only variant.
- ₹ formatting + DD/MM/YYYY IST per app convention. Reuse `LocalPhotoPicker`
  and the client-side Firebase Storage upload helper.

## Testing (route-contract L2)

- Happy path: create → submit → approve → mark paid; payable appears then settles.
- Send-back → edit → resubmit → approve.
- Reject is terminal; reject-after-approve cancels the payable.
- Self-scoping: user A cannot GET/PATCH/submit user B's claim.
- Non-plant_manager cannot approve / send-back / reject / mark-paid.
- Receipt validation: submit blocked when a line has no receipt and no
  `noReceiptReason`; allowed with the escape hatch.
- `total` recomputed server-side (ignores any client-sent total).
- Category config CRUD; deactivated category hidden from new claims but
  historical snapshots intact.
- Payable idempotency: re-approve updates in place, does not duplicate.

## Out of Scope (noted future work)

- Line-level / partial approval (approve some lines, dispute others).
- Multi-level approval chains.
- Per-category ledger postings, expense reports, financial statements (the
  category config is the seed; reports come later).
- Daily pending-claims digest via the escalation ladder.
- Vendor/GSTIN on reimbursement payables (party is an employee, no GSTIN).
