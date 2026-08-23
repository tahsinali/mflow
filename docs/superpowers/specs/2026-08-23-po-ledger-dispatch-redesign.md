# PO-Ledger & Dispatch Redesign

**Date:** 2026-08-23
**Status:** spec — ready for review
**Origin:** conversational brainstorm following GRN-page correction/undo work (same session). Desktop-first; mobile explicitly deferred.

---

## Motivation (why this exists)

Today, dispatch quantity is gated on a job's `status === 'completed'` — set once, at the Box &
Carton task's completion. But the floor team is falling behind on marking tasks complete, so a PO
that's genuinely 80% physically packed can be **completely invisible** in Prepare Dispatch. Actual
completion is already tracked live, per-entry, in `PackTally` (`jobId`, `taskType`, `count`) — it's
just never read until the task closes.

Separately: PO reconciliation, PO close-out, and "how much is a client ordering me" each live on
different screens (`GrnUploadPage.tsx`, `DispatchHistoryPage.tsx`, `DemandDashboardPage.tsx`), with
inconsistent GST conventions between columns on the *same page*, no order-received-date visibility
anywhere, and no captured reason when a PO is closed early.

This spec consolidates all of that into one PO-centric surface.

## Decisions from the brainstorm

1. **Loose/incomplete jobs.** Closing a PO auto-cancels its still-open jobs — no per-job
   confirmation, just a warning in the close-PO confirm dialog (e.g. "N unfinished job(s) will be
   cancelled"). Independently, per-job cancel is reachable from this same view for a job the
   business decides not to fulfil at all (their example: "I'm not supplying makhana"), without
   touching the whole PO. Reopen must be available after either path.
2. **Sort & filter.** Every column sortable. Every column filterable — categorical columns get a
   dropdown/chip, continuous columns get a min/max range, dates get a range, free text gets search.
   No column identified where this isn't buildable (see §3 table).
3. **Reason required** on manual PO close (new — today has none) and on job cancel (already
   required today, no change needed there).
4. **Per-SKU dispatch cap** = the PO's own ordered quantity for that SKU, minus what's already been
   dispatched against it. No job-level allocation-share math — simpler than today's
   `sourceAllocations`-proportional logic, and matches the "PO is the atom" model.
5. **Dispatch is repeatable and finalizes immediately.** A PO can be dispatched against multiple
   times over its life (ship 5 of 20 units now, the rest later). Each dispatch from the new panel
   is a real, immediate shipment (invoice number required, e-way bill optional — same fields
   `DispatchReviewPage.tsx` requires today), not a draft waiting on a separate finalize step.
6. **Performance now**: backend-driven pagination + proper indexing (fixing today's
   fetch-everything-then-slice-in-JS pattern). A maintained/incrementally-updated rollup document
   is a documented follow-up, not built now — current data volume (verified: 115 POs, 366 challans,
   178 GRN receipts org-wide) doesn't need it yet, and Atlas M0 favors fewer, cheaper queries over a
   bigger upfront investment.
7. **GST-inclusive everywhere.** Fixes an existing, already-flagged-in-code inconsistency (see §4).

---

## 1. Master PO-ledger table

Replaces the reconciliation section of `GrnUploadPage.tsx` (the upload/parse section at the top of
that page is untouched — ingesting GRN documents is a separate concern). One row per PO.

| Column | Source (mostly exists today) | New work |
|---|---|---|
| Client | `buildDispatchHistory()` | — |
| PO | `buildDispatchHistory()` | — |
| **PO Received** | `PoDraft.createdAt` (Mongoose timestamp) | **New** — nothing currently surfaces this |
| Dispatch Target | `buildDispatchHistory()` (`dispatchTargetDate`) | — |
| Dispatch Date | `buildDispatchHistory()` (`dispatchedAt`) | — |
| PO Value | `demand` Triple (`/grn-overview`) | GST-inclusive flip (§4) |
| Dispatched Value | `dispatchedValue` / `dispatched` Triple | already GST-inclusive |
| GRN (status + value) | `grnStatus`, `receivedValue`, `accepted`/`rejected` Triples | GST-inclusive flip for Triples (§4) |
| Rejected | `rejected` Triple | GST-inclusive flip (§4) |
| MLOT | `mlotTotal`/`mlotProvisional` (`buildDispatchHistory` via `poCloseout.ts`) | already GST-inclusive; expose as a column (not computed today per-row on this page) |
| Fill Rate % | **new** small calc: `tripOf(accepted, basis) / tripOf(demand, basis)` per row — follows the Units/Kg/₹ toggle, same as the existing aggregate fill-rate calc | New (aggregate-only today, via the funnel strip) |

### Sort / filter per column

| Column | Sort | Filter |
|---|---|---|
| Client | alpha | dropdown (existing pattern) |
| PO | alpha | text search (existing pattern) |
| PO Received | date | date range |
| Dispatch Target | date | date range |
| Dispatch Date | date | date range |
| PO Value | numeric | min/max range |
| Dispatched Value | numeric | min/max range |
| GRN | status order | status chips (existing: awaiting_dispatch / awaiting_grn / discrepancy / reconciled) |
| Rejected | numeric | min/max range, or a "has rejections" quick toggle |
| MLOT | numeric | min/max range, or a "MLOT > 0" quick toggle |
| Fill Rate % | numeric | min/max (e.g. "< 90%") |

**Date-range anchor**: since both PO Received and Dispatch Date are now columns, the single global
time-window filter becomes **two independent date-range filters** (one per date column) rather than
one ambiguous "period" control — avoids re-introducing the anchor-confusion this spec started from.

Units/Kg/₹ toggle carries forward unchanged (applies to PO Value / Dispatched Value / Rejected /
MLOT together, as today).

## 2. Per-PO dispatch panel (expand a row)

Opening a PO row shows every SKU on that PO:

- **Suggested units** = live `Σ PackTally.count` across every job attributed to this PO (by
  `ProductionJob.poNumber` or `sourceAllocations`) for that SKU's packing task, **capped at**
  (this PO's ordered qty for that SKU − already dispatched to this PO for that SKU) — decision #4.
  Corresponding kg/₹ shown alongside, editable — the operator can override the suggested number.
- **Dispatch action**: inline form (challan number auto-assigned as today, invoice number required,
  e-way bill optional) — clicking Dispatch immediately books a real shipment for whatever
  units/SKUs are entered (can be a subset of the PO's lines). Repeatable — decision #5.
- **Loose jobs**: any job attributed to this PO that's still open (not completed, not cancelled)
  is listed with a **Cancel** action (reason required, existing `POST /jobs/:id/cancel` semantics)
  and, if already cancelled, a **Reopen** action (existing `reopenCancelledJob`) — decision #1.

## 3. Auto-close + manual close

- **Auto-close**: when a PO's dispatched quantity meets its ordered quantity on every line, close
  it automatically — no button. Cascades exactly like today's `closeMemberPo` (freezes
  `PoCloseout`, cancels any still-open jobs tied solely to this PO, nets AR) — **plus** decision #1's
  warning-before-cascade for the cancel-jobs side effect. Since this path is automatic (not
  operator-initiated), the "warning" here means a **toast/notification after the fact** ("PO-X
  closed; N job(s) cancelled") rather than a blocking confirm — there's no one at a button to
  interrupt.
- **Manual close**: a "Close PO" action on the row/panel for a PO the business no longer plans to
  fulfil. Confirm dialog: warns how many open jobs will be cancelled, **requires a reason** (new
  field — decision #3), then proceeds through the same `closeMemberPo` cascade.
- **New field**: `PoCloseout.closeReason` today is only `'all_dispatched' | 'expired'`. Add a
  captured free-text (or short-list) reason alongside close, on both the manual-close path here and
  the standalone job-cancel path (job-cancel already requires a reason today — no change needed
  there, just confirmed as correct existing behavior).

## 4. GST-inclusive fix

Verified in `routes/challans.ts` (`/grn-overview`): `dispatchedValue`/`receivedValue`/`variance`
and `mlotTotal`/`dispatchGap`/`reconGap` (`poCloseout.ts`) are **already GST-inclusive** (real
tax-split math, `grnReconcile.ts`'s `lineValue()`). But `demand`, `accepted`, `damaged`, `rejected`
Triples are **GST-exclusive** (raw `unitPrice`/`unitSellPrice` × qty, no tax split) — an existing,
already-flagged inconsistency (`challans.ts` comment: "Item 7 — making the ex-GST funnel tiles tie
out to these incl-GST columns — is a deliberate follow-up").

**Fix**: apply the same `taxSplit()` math (`services/gst.ts`) used by `lineValue()` to the
`demand`/`accepted`/`damaged`/`rejected` value computations in `/grn-overview`, using each line's
`gstRate`. Flip the direction that requires the smaller blast radius — leave
dispatchedValue/receivedValue/MLOT/AR untouched (they're shared with financial reporting
elsewhere); only the funnel-only fields change.

**Risk to check in self-review / implementation**: Fill Rate % and rejection-rate are *ratios*
(accepted/demand, rejected/delivered). If every line on a PO shares one GST rate, flipping both
numerator and denominator to inclusive leaves the ratio unchanged. If a PO mixes GST rates across
SKUs, the aggregate ratio can shift slightly after the flip — worth a quick sanity check against a
real mixed-rate PO before shipping, not just unit-tested with a single rate.

## 5. Performance

- Push pagination (`$skip`/`$limit`) and filter conditions into the Mongo query for the master
  table's list endpoint — stop fetching the org's entire PO history on every load.
- Add indexes matching the new filters: `orgId+clientGstin`, `orgId+dispatchTargetDate`,
  `orgId+dispatchedAt`. (`PoDraft`/`Challan`/`GrnReceipt` — check existing indexes before adding;
  some may already exist for other queries.)
- The per-PO dispatch panel's PackTally aggregation is **lazy** — computed only for the one PO an
  operator opens, never bundled into the list query. Its cost never multiplies by table size.
- **Explicitly deferred**: a maintained/incrementally-updated rollup document (updated on
  dispatch/GRN/close events instead of recomputed per read). Revisit if the paginated/indexed
  version is still slow at real scale.

## 6. What this replaces / what stays

- **Replaces**: `GrnUploadPage.tsx`'s reconciliation section (bottom half) → the new master table.
  The upload/parse section (top half) is untouched.
- **Replaces**: `DispatchHistoryPage.tsx`'s "Close" button → manual-close action on the new table
  (with the new reason field).
- **Replaces, for PO-based dispatch only**: `CreateChallanPage.tsx` → `DispatchReviewPage.tsx`'s
  two-step flow → the new per-PO panel (§2).
- **Stays as-is**: the existing two-step flow remains for **PO-less / make-to-stock dispatch** —
  `/challans/eligible`'s "no-PO leg" (jobs with no `poNumber` at all) has no PO row to attach to in
  a PO-atomic table, so it isn't in scope here.
- **Stays as-is**: `frontend/src/jobs/JobsPage.tsx`'s existing per-job cancel/reopen — the new
  panel surfaces the *same* action for PO-attributed jobs, doesn't replace the Jobs page itself.

## Suggested phasing (for the implementation plan)

This spec is cohesive but too large for one implementation pass. Suggested order:

1. **GST-inclusive fix** (§4) — small, contained, no UI dependency, ships independently.
2. **PO-close reason field** (§3) — small, backend + one dialog.
3. **Master table** (§1) — read-only first: new columns, sort/filter, pagination. Delivers
   immediate value (the "understand demand from a client" ask) without touching dispatch mechanics.
4. **Per-PO dispatch panel + auto-close + job cancel/reopen surfacing** (§2, §3) — the highest-risk,
   highest-value piece; do last once the read-side (table) is stable and trusted.

## Explicitly out of scope

- Mobile UI (desktop-first; mobile is a deliberate later pass).
- The maintained-rollup performance approach (§5) — documented, not built now.
- PO-less/make-to-stock dispatch (§6) — existing flow unchanged.
