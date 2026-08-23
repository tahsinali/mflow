# Sales Order Dispatcher — PO-Centric Dispatch, GRN & Close-Out Redesign

**Date:** 2026-08-23
**Status:** spec — supporting pieces shipped this session (see below); the core redesign (new
columns, dispatch panel, GST fix) is designed (mockup) but not yet built.
**Origin:** conversational brainstorm following GRN-page correction/undo work (same session).
Originally called "PO Ledger" — renamed mid-brainstorm once dispatch itself moved onto the page
(it's not just a passive ledger anymore).

---

## Already shipped this session (do NOT redo)

- **GRN correction/undo/validation batch** (deployed to prod): the "change" link on matched GRN
  rows, ambiguous-match free-text escape hatch, "Move to different PO," pre-commit discard + Undo,
  `resolvePoForClient()` PO-number validation guard, and the "Ordered" column + Units/Kg/₹ toggle on
  the reconciliation table.
- **Page split + rename** (committed, not yet deployed): `GrnUploadPage.tsx` split in two —
  `GrnUploadFormPage.tsx` (upload/parse/commit only, at `/upload-grn`, not in the main nav — reached
  via links) and `SalesOrderDispatcherPage.tsx` (reconciliation, at `/sales-order-dispatcher`, nav
  label "Sales Order Dispatcher" under Money). `Tools` nav section renamed to `Utilities`.
- **Sales Order Analyzer** (committed, not yet deployed): `PoListPage.tsx` (`/po/list`) renamed from
  "Upload Sales Orders" — its "+ Upload PDF" button and per-row delete removed, now read/analysis
  only (filters, charts, list, manual-entry still present since that isn't an "upload" path). The two
  upload entry points ("Upload a new Sales Order" → `/po`, "Upload a GRN for an existing Sales
  Order" → `/upload-grn`) now live as links on the Sales Order Dispatcher page itself, not as
  separate nav items.
- **Client short display names** (committed, not yet deployed): `ClientTerms.shortName` — optional,
  editable on Client Setup, falls back to the full legal name (shown on hover) when unset. Propagated
  to every dense list/table/dropdown across the app where `clientGstin` was already in the API
  response (13 pages) — see commit history for the exact list. This directly serves the master
  table's Client column (below) and was built ahead of the rest of this spec.

Everything below this line is still design, not code — flagged per-section as such.

## Motivation (why this exists)

Today, dispatch quantity is gated on a job's `status === 'completed'` — set once, at the Box &
Carton task's completion. But the floor team is falling behind on marking tasks complete, so a PO
that's genuinely 80% physically packed can be **completely invisible** in Prepare Dispatch. Actual
completion is already tracked live, per-entry, in `PackTally` (`jobId`, `taskType`, `count`) — it's
just never read until the task closes.

Separately: PO reconciliation, PO close-out, and "how much is a client ordering me" each lived on
different screens, with inconsistent GST conventions between columns on the *same page*, no
order-received-date visibility anywhere, and no captured reason when a PO is closed early.

This spec consolidates all of that into one PO-centric surface: the Sales Order Dispatcher.

## Decisions from the brainstorm

1. **Loose/incomplete jobs.** Closing a PO auto-cancels its still-open jobs — no per-job
   confirmation, just a warning in the close-PO confirm dialog (e.g. "N unfinished job(s) will be
   cancelled"). Independently, per-job cancel is reachable from this same view for a job the
   business decides not to fulfil at all (their example: "I'm not supplying makhana"), without
   touching the whole PO. Reopen must be available after either path.
2. **Sort & filter.** Every column sortable. Every column filterable — categorical columns get a
   dropdown/chip, continuous columns get a min/max range, dates get a range, free text gets search.
   No column identified where this isn't buildable (see §1's table).
3. **Reason required** on manual PO close (new — today has none) and on job cancel (already
   required today, no change needed there).
4. **Per-SKU dispatch cap** = the PO's own ordered quantity for that SKU, minus what's already been
   dispatched against it. No job-level allocation-share math — simpler than today's
   `sourceAllocations`-proportional logic, and matches the "PO is the atom" model.
5. **Dispatch is repeatable and finalizes immediately.** A PO can be dispatched against multiple
   times over its life (ship 5 of 20 units now, the rest later). Each dispatch is a real, immediate
   shipment (invoice number required, e-way bill optional — same fields `DispatchReviewPage.tsx`
   requires today), not a draft waiting on a separate finalize step.
6. **Performance now**: backend-driven pagination + proper indexing (fixing today's
   fetch-everything-then-slice-in-JS pattern). A maintained/incrementally-updated rollup document
   is a documented follow-up, not built now — current data volume (verified: 115 POs, 366 challans,
   178 GRN receipts org-wide) doesn't need it yet, and Atlas M0 favors fewer, cheaper queries over a
   bigger upfront investment.
7. **GST-inclusive everywhere.** Fixes an existing, already-flagged-in-code inconsistency (see §4).
8. **No inline row expansion.** Tapping a row does not expand it in place — each row has an explicit
   **Dispatch** button (or **View** once fully shipped) that navigates to a separate PO detail page.
9. **One consolidated dispatch, not per-SKU.** The detail page lets the operator adjust "ship now"
   quantities across as many SKU lines as they want, then a single **Dispatch** action at the bottom
   commits everything entered at once — not a dispatch button per SKU row.
10. **Suggestions are pre-filled, not zero.** The "ship now" quantity defaults to the live-PackTally
    suggestion (capped at remaining), not `0` — most jobs are fully packed and should need zero
    manual entry; only a task genuinely still in progress suggests less than the full remaining
    amount. Forcing every field to start blank would punish the common case to accommodate the
    exception.
11. **Loose-job cancel is inline, not a stacked callout.** The cancel action for a job that hasn't
    finished its task lives inside that SKU's own row (a small inline warning + "Cancel job" link),
    not a separate wide box per loose job — those would grow the page unboundedly as more
    accumulate.
12. **A summary/totals strip sits above the table**, aggregating PO Value / Dispatched Value / GRN
    value / Rejected / MLOT / Fill Rate % for whatever is currently filtered — extends the existing
    quality-funnel strip pattern with MLOT and Fill Rate, which it doesn't currently show.

---

## 1. Master table

One row per PO, replacing `SalesOrderDispatcherPage.tsx`'s current reconciliation table content
(the page itself already exists at the right URL/nav slot — see "Already shipped").

| Column | Source (mostly exists today) | New work |
|---|---|---|
| Client | `buildDispatchHistory()` + `clientShortName` (shipped) | — |
| PO | `buildDispatchHistory()` | — |
| **PO Received** | `PoDraft.createdAt` (Mongoose timestamp) | **New** — nothing currently surfaces this |
| Dispatch Target | `buildDispatchHistory()` (`dispatchTargetDate`) | — |
| Dispatch Date | `buildDispatchHistory()` (`dispatchedAt`) | — |
| PO Value | `demand` Triple (`/grn-overview`) | GST-inclusive flip (§4) |
| Dispatched Value | `dispatchedValue` / `dispatched` Triple | already GST-inclusive |
| GRN (status + value) | `grnStatus`, `receivedValue`, `accepted`/`rejected` Triples | GST-inclusive flip for Triples (§4) |
| Rejected | `rejected` Triple | GST-inclusive flip (§4) |
| MLOT | `mlotTotal`/`mlotProvisional` (`buildDispatchHistory` via `poCloseout.ts`) | already GST-inclusive; expose as a column (not computed today per-row on this page) |
| Fill Rate % | `tripOf(accepted, basis) / tripOf(demand, basis)` per row — follows the Units/Kg/₹ toggle, same as the existing aggregate fill-rate calc | New (aggregate-only today, via the funnel strip) |
| Dispatch/View | — | **New** — button, not a row-click (decision #8) |

### Summary strip (decision #12)

Above the table: PO Value, Dispatched Value, GRN Value, Rejected, MLOT, Fill Rate % — each totaled
(or, for Fill Rate, averaged) over whatever rows the current filters leave visible. Same
units/kg/₹ toggle as the table. Extends the existing quality-funnel strip (which today only shows
Demand → Dispatched → GRN Recd → Accepted → Rejected) rather than replacing it outright.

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
one ambiguous "period" control.

Units/Kg/₹ toggle carries forward unchanged (applies to PO Value / Dispatched Value / Rejected /
MLOT / the summary strip together, as today).

## 2. Per-PO dispatch — a separate detail page (not an inline expand)

Clicking a row's **Dispatch** (or **View**, once fully shipped) button opens a dedicated page for
that PO — decision #8. It shows:

- **Header**: client, PO, status pill, PO Received / Dispatch Target / Dispatch Date / PO Value /
  MLOT / Fill Rate — the row's own data, laid out for a single record rather than a scan.
- **SKU lines** (table on desktop, cards on mobile — see §7): SKU, Ordered, Dispatched, Remaining,
  and a **Ship now** input **pre-filled with the live-PackTally suggestion** (decision #10), capped
  at Remaining, editable. A short note under the input says where the number came from ("from live
  pack-tally") or flags a partial suggestion ("42 logged, task not yet marked complete").
- **Inline loose-job handling** (decision #11): if the SKU's packing task is still open, a small
  warning line sits under that SKU's own Ship-now cell — not a separate stacked box — with a
  **Cancel job** link (reason required, existing `POST /jobs/:id/cancel` semantics) and, once
  cancelled, a **Reopen** option (existing `reopenCancelledJob`).
- **One consolidated dispatch panel** at the bottom (decision #9): a running list of every SKU with
  a nonzero Ship-now quantity and its total (units + ₹), invoice number (required) + e-way bill
  (optional) fields, and a single **Dispatch** button that books everything entered as one real,
  immediate shipment. Repeatable — decision #5. A "Reset to suggested" action reverts every edited
  quantity back to its pack-tally suggestion without zeroing the page out.

**Suggested-quantity computation**: live `Σ PackTally.count` across every job attributed to this PO
(by `ProductionJob.poNumber` or `sourceAllocations`) for that SKU's packing task, **capped at** (this
PO's ordered qty for that SKU − already dispatched to this PO for that SKU) — decision #4.

## 3. Auto-close + manual close

- **Auto-close**: when a PO's dispatched quantity meets its ordered quantity on every line, close
  it automatically — no button. Cascades exactly like today's `closeMemberPo` (freezes
  `PoCloseout`, cancels any still-open jobs tied solely to this PO, nets AR) — **plus** decision #1's
  warning-before-cascade for the cancel-jobs side effect. Since this path is automatic (not
  operator-initiated), the "warning" here means a **toast/notification after the fact** ("PO-X
  closed; N job(s) cancelled") rather than a blocking confirm — there's no one at a button to
  interrupt.
- **Manual close**: a "Close PO" action on the row/detail page for a PO the business no longer
  plans to fulfil. Confirm dialog: warns how many open jobs will be cancelled, **requires a reason**
  (new field — decision #3), then proceeds through the same `closeMemberPo` cascade.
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
- The per-PO dispatch page's PackTally aggregation is **lazy** — computed only for the one PO an
  operator opens, never bundled into the list query. Its cost never multiplies by table size.
- **Explicitly deferred**: a maintained/incrementally-updated rollup document (updated on
  dispatch/GRN/close events instead of recomputed per read). Revisit if the paginated/indexed
  version is still slow at real scale.

## 6. What this replaces / what stays

- **Replaces**: `SalesOrderDispatcherPage.tsx`'s current reconciliation table content → the new
  master table (§1) + detail page (§2). The page itself, its URL (`/sales-order-dispatcher`), and
  its nav slot already exist (shipped this session) — this is a content/capability upgrade to a
  page already in place, not a new route.
- **Replaces**: `DispatchHistoryPage.tsx`'s "Close" button → manual-close action on the new table
  (with the new reason field). `DispatchHistoryPage.tsx` itself likely becomes redundant once the
  master table ships (same data, better shape) — confirm with the user before removing it outright.
- **Replaces, for PO-based dispatch only**: `CreateChallanPage.tsx` → `DispatchReviewPage.tsx`'s
  two-step flow → the new per-PO detail page (§2).
- **Stays as-is**: the existing two-step flow remains for **PO-less / make-to-stock dispatch** —
  `/challans/eligible`'s "no-PO leg" (jobs with no `poNumber` at all) has no PO row to attach to in
  a PO-atomic table, so it isn't in scope here.
- **Stays as-is**: `frontend/src/jobs/JobsPage.tsx`'s existing per-job cancel/reopen — the new
  detail page surfaces the *same* action for PO-attributed jobs, doesn't replace the Jobs page.
- **Already done**: `GrnUploadFormPage.tsx` split out, `Upload Sales Orders` simplified into
  read-only `Sales Order Analyzer`, client short names — see "Already shipped this session."

## 7. Mobile

A first mobile pass exists as a mockup (not built): the table becomes stacked cards below a
breakpoint (client/PO, status pill, PO value + dispatched value, MLOT if nonzero, a fill-rate bar,
and the Dispatch/View button — everything else lives on the detail page), column-header sorting is
replaced by one "Sort by" dropdown with fixed directions (since taps can't click a column header),
and the detail page's SKU table becomes SKU cards with the same pre-filled Ship-now inputs.

**Open question, not yet resolved**: mobile cards have no room for a *second* per-row action. If a
future feature needs one alongside Dispatch/View (e.g. a quick manual-close shortcut), it'll need
either a card-level overflow menu or to live only on the detail page. Not blocking now.

**Implementation notes worth carrying over from the mockup**:
- A wide desktop table's action column should be `position: sticky; right: 0`, not left to
  horizontal scroll — trackpad panning inside a nested/iframed container is unreliable (can be
  intercepted by OS swipe-navigation), so the fix is "the button never needs scrolling to reach,"
  not "make scrolling work better."
- Column headers should wrap (`white-space: normal`) rather than force single-line widths, with
  explicit per-column `width` percentages under `table-layout: fixed` — otherwise the browser
  distributes width evenly and squeezes the last (action) column off-screen.

## Suggested phasing (for the implementation plan)

Already done (this session, ahead of the rest of the plan): page split/rename, Sales Order
Analyzer simplification, client short names. Remaining work, suggested order:

1. **GST-inclusive fix** (§4) — small, contained, no UI dependency, ships independently.
2. **PO-close reason field** (§3) — small, backend + one dialog.
3. **Master table** (§1) — read-only first: new columns, summary strip, sort/filter, pagination.
   Delivers immediate value (the "understand demand from a client" ask) without touching dispatch
   mechanics.
4. **Per-PO dispatch detail page + auto-close + job cancel/reopen surfacing** (§2, §3) — the
   highest-risk, highest-value piece; do last once the read-side (table) is stable and trusted.
5. **Mobile** (§7) — after desktop is live and validated; a mockup already exists to build from.

## Explicitly out of scope (for now)

- The maintained-rollup performance approach (§5) — documented, not built now.
- PO-less/make-to-stock dispatch (§6) — existing flow unchanged.
- Mobile *implementation* — designed (mockup exists, §7), not scheduled until desktop ships.
