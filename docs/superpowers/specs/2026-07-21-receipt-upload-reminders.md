# Spec: Missing-Receipt Reminders + Escalation

**Branch:** `feat/po-receipt-reminder`
**Status:** Draft spec — build in this worktree session, not the primary checkout.
**Date:** 2026-07-21

## Problem

When someone records that stock was **received** but does **not upload the receipt
photo/document**, the proof-of-receipt gap currently goes unnoticed. We want an
automated email nudge to the receiver, escalating up the management chain if the
receipt stays missing.

"Stock" here means **all** inbound/movement receipt surfaces, not just PO material.

## Requirement (confirmed with Tahsin)

- Target user = **the person who recorded the receipt** (`receivedBy` / `createdBy`
  on the receipt event).
- Applies to **all kinds of stock receipts** (see Discovery below).
- Escalation timeline, clock starts at the **receipt event time**, evaluated once
  per day by a sweep cron (IST day boundaries, same as compliance/finance sweeps):

  | Age (days) | Who gets emailed |
  |------------|------------------|
  | ≥ 1 | Receiver |
  | ≥ 3 | + Operations manager |
  | ≥ 5 | + Plant manager |

- **The receiver keeps getting a daily email** until the receipt is uploaded, and
  that daily email must **warn about the escalations** — i.e. "this will be
  escalated to your operations manager tomorrow" before day 3, and "this has been
  escalated to your operations manager / plant manager" after.
- Emailing stops for an item the moment its receipt is uploaded (resolution).

## Recommended design

Model this on the **compliance overdue sweep** (`services/complianceSweep.ts`) — it
already solves "find things past a per-person threshold each night, escalate, dedup
so we don't spawn a fresh alarm every night."

1. **Daily sweep cron** (new), registered like `complianceSweep` / `financeDigest`
   / `labTestSweep`. Pick an IST time that doesn't collide (compliance is 21:10,
   finance 8:30). Guard with `CRON_SECRET` + Cloud Scheduler, same as the others.
2. Sweep finds every **received-but-no-receipt** event per org, computes age in
   whole IST days from the receipt event time.
3. **Consolidate into one digest email per recipient per day** (NOT one email per
   missing item) — reuse the `financeDigest.ts` shape. A receiver with 4 missing
   receipts gets ONE email listing all 4, each line showing age + escalation status.
4. **Resolve recipients by ROLE** via `emailsForRoles(orgId, [...])`
   (`services/roleRecipients.ts`) — ops manager = `ops_manager`, plant manager =
   `plant_manager`. Never a hand-kept address list.
5. Receiver address comes from the `receivedBy` uid → `User.email`.

### Digest membership by age (recommended)

- Receiver digest: contains every item of theirs with age ≥ 1.
- Ops-manager digest: every item in the org with age ≥ 3 (across all receivers).
- Plant-manager digest: every item in the org with age ≥ 5.

This keeps managers on the item until it's resolved (it stays in their daily digest),
without spamming them with per-item emails.

### ⚠️ Open decision to confirm before building

Managers currently join the **daily** digest from their threshold onward (stays on
radar until resolved). The alternative is **email the manager once** when the
threshold first crosses, then leave it to the receiver's daily nag. Recommendation:
keep managers in the daily digest (consolidated, so it's one email/day max), because
a once-only manager email is easy to miss. **Confirm with Tahsin before coding.**

## Discovery (do this first, in this session)

The exact "received but no receipt uploaded" predicate differs per stock kind. Map
each before writing the sweep:

- **PO material receipts** — `MaterialPO` has `receivedBy`, `receivedByName`, and a
  `receipts[]` subdoc array with a **required** `photoUrl`. Likely predicate: a PO
  in a received state (qty received) with an empty/missing `receipts[]`. Confirm the
  exact received-state field. See `services/purchasingReport.ts` (`receipts[]`),
  `test-po-receipt-photo.ts`, `test-white-label-receipt.ts`.
- **Grain lots** — `GrainLot.receivedBy` is required. Determine where/whether a
  receipt photo lives and what "missing" means here (vs. the grain *inspection*
  photo, which is a different HACCP artifact — don't conflate).
- **Dispatch / challans** — inbound GRN proof on the dispatch side. See
  `services/dispatchHistory.ts`, `services/dispatchOps.ts`, `grnReconcile.ts`,
  the `Challan` model.
- **Stock adjustments / manual inwarding** — `StockAdjustment`, `rawInwarding.ts`.
  Decide whether a manual inward requires a receipt at all.

Produce a small table: stock kind → model → "received" predicate → "receipt present"
predicate → receiver field. That table IS the sweep's query set.

## Non-goals / guardrails

- Reuse `email.ts` and the existing sweep/cron plumbing — don't invent new infra.
- **Test data:** scope everything by `orgId`; don't nag on `isTest` jobs/data. Match
  the org-boundary discipline in the existing sweeps.
- ₹ visibility isn't relevant here (no money in these emails), but keep manager
  emails free of any figures that would leak cost to non-plant-manager roles if the
  ops manager is money-blind — receipt reminders should be quantity/vendor/date only.
- Dedup/idempotency: the sweep runs daily; make it safe to run twice in a day
  (digest send should be keyed to the IST day, like the finance digest).

## Reference files

- `services/complianceSweep.ts` — the escalation/overdue sweep to copy.
- `services/financeDigest.ts` — daily per-person digest cron shape.
- `services/roleRecipients.ts` — `emailsForRoles(orgId, roles)`.
- `services/email.ts` — send.
- `services/purchasingReport.ts` — PO `receipts[]`.
- `models/MaterialPO.ts`, `models/GrainLot.ts` — receiver + photo fields.
- `labTestSweep.ts` / `inventorySweep.ts` — other cron-registered sweeps for the
  registration pattern (`CRON_SECRET`, Cloud Scheduler).

## Test gate

- Unit test the sweep's age/escalation-tier logic with an injected clock (per the
  repo's testing-strategy note on injected clocks).
- `npx tsc --noEmit` in `backend/` before commit.
- `verifier-ui` isn't strictly needed (no new UI), but if a UI surface is added
  (e.g. a "missing receipts" list), verify it there.
