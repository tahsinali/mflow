# Dispatch workflow rebuild — per-PO editable draft, partial dispatch, explicit close

**Date:** 2026-07-04
**Status:** Design — awaiting review
**Owner:** Tahsin Ali
**Branch:** `feature/dispatch-rebuild` (off `main`, which has Phase 2/3 live in prod)

## Motivation

The current dispatch never truly *closes a consolidated job*. A job's "fully dispatched" flag is set only
when a **single challan's** units ≥ the job's packed units — but a consolidated job is split into one
challan **per component PO**, so no single per-PO challan is ever "full." Result: the job stays
`partially_dispatched`, keeps appearing in Create Dispatch, and gets **re-dispatched** — prod already has
14 challans (10 drafts + a duplicate dispatched one) for one 3-job run, inflating dispatched/received
totals. We need an explicit, guarded dispatch flow with a real close action.

## The flow

1. **Prepare Dispatch** (nav) → **Create Dispatch** page → **checkbox-select** completed jobs (with
   remaining undispatched units).
2. **Create draft** → the system creates a **draft dispatch** and shows the selected work **grouped and
   expanded per component PO**, each line an **editable quantity form pre-filled** from that PO's attributed
   (`sourceAllocations`) **remaining** quantity.
3. Live **validation** (both caps, below). Finalize is blocked until valid.
4. Three actions: **Discard** · **Dispatch (keep PO open)** · **Close and Dispatch**.

## Decisions (from review)

### Validation — both caps
- **Per-PO cap:** each PO's entered qty ≤ that PO's **remaining ordered** qty (ordered − already dispatched
  to that PO). Can't over-ship a client's order.
- **Production cap:** for each job/SKU, the **sum across its POs** of entered qty ≤ the job's **remaining
  packed** units (packedUnits − already dispatched). Can't ship more than produced.
- On violation, highlight the offending line(s) and **block** Dispatch/Close until corrected.

### Partial dispatch — allowed
- Quantities are editable **down**, so a job can be **partially** dispatched (ship some now, the rest in a
  later dispatch). Pre-fill always reflects the **remaining** attribution, so successive dispatches don't
  double-count.
- **Job state:** `dispatchState = 'dispatched'` only when **cumulative dispatched across ALL the job's
  dispatched challans ≥ packedUnits** (fixes the per-single-challan bug); otherwise `partially_dispatched`.
  `status` flips to `dispatched` on the same cumulative condition. A fully-dispatched job **leaves** the
  eligible list.

### PO close — explicit or expiry only (behavior change)
- **Remove auto-close-on-all-dispatched** (`maybeCompletePo`). A PO closes **only** when the user hits
  **Close and Dispatch** for it, or when the **`poExpiryDate` sweep** lapses it.
- **Dispatch (keep PO open)** ships the entered units and marks jobs (dispatched/partial) but leaves the
  Sales Order **open** for more dispatches.
- **Close and Dispatch** ships the entered units **and** closes the PO(s) on the draft: `PoDraft.status →
  completed`, writes the `PoCloseout` snapshot (undispatched remainder → MLOT, as today).

### Re-dispatch guards
- Fully-dispatched jobs (cumulative ≥ packed) are excluded from **eligible** → can't be re-selected.
- Pre-fill and the caps use **remaining** (not original ordered), so you can never dispatch more than
  ordered/produced across repeated dispatches.
- A **closed** PO (status completed/expired) cannot be dispatched against again (its jobs are dispatched or
  expired; guard the finalize path too).

## Backend

- **Draft build** (`POST /dispatch/draft`, or rework `/challans/split`): from selected jobIds, create **one
  draft challan per component PO**, each line's `dispatchedUnits` pre-filled = min(remaining ordered for
  that PO for the SKU, remaining packed share). Reuse the `Challan` model (draft status).
- **Edit** draft lines (`PATCH /challans/:id`) — already exists (line pricing/qty); extend to accept the
  per-line dispatched qty edits from the review form.
- **Finalize** (`POST /dispatch/finalize` or `/challans/:id/dispatch` reworked): body `{ close: boolean }`.
  1. **Validate** both caps across the draft's challans for this batch; 409 with the offending lines if invalid.
  2. Mark the batch's challans `dispatched` (assign numbers, FG effects, GRN unaffected).
  3. For each job on the batch: recompute **cumulative** dispatched across all its dispatched challans;
     set `dispatchState`/`status` = `dispatched` when ≥ packed, else `partially_dispatched`.
  4. If `close`: for each PO on the batch, set `PoDraft.status = completed` + write `PoCloseout`. If
     `!close`: leave the PO(s) open.
- **Eligible** (`GET /challans/eligible`): keep `status:'completed'`, but base "still has work" on
  **remaining units > 0** (so partially-dispatched jobs with a remainder still show; fully-dispatched drop
  off once step 3 flips them).
- **Remove/retire `maybeCompletePo`** call from the dispatch/task path (closure is now explicit/expiry).

## Frontend

- **Create Dispatch** page: checkbox list of eligible jobs (show remaining units), "Create draft dispatch".
- **Draft Review** page (new / reworked `ChallanDetailPage`): the batch's per-PO challans **expanded**, each
  with editable qty inputs pre-filled; **live validation** banners for the two caps; three buttons —
  **Discard** (delete drafts → back to Prepare Dispatch), **Dispatch (keep PO open)** (`close:false`),
  **Close and Dispatch** (`close:true`). No PDF, no logistics (unchanged from Phase 2).

## GRN — multiple uploads per PO (a consequence of partial/repeated dispatch)

Because a PO is now dispatched over **multiple events** (each event = a challan), a PO accumulates **multiple
GRNs** over time — one (or more) per dispatch as each shipment is received. The system must allow this.

- **Remove the one-GRN-per-challan block** (`grn_exists`) in `POST /:id/grn`. Keep the same-file dedup
  (`duplicate_grn`). The multi-GRN infrastructure already exists — `Challan.grns[]` + `aggregateReceived`
  sum received across several GRNs — the route just needs to stop rejecting the 2nd upload.
- **Per-PO received already aggregates correctly:** `buildDispatchHistory`/`dispatchedForPo` sum received
  across **all** of a PO's dispatched challans (via the per-PO reconcile fix already shipped). So a PO with
  three dispatch challans, each with its own GRN, shows the summed received.
- **Upload UX (Dispatch History):** the per-PO row must support uploading GRNs for a PO that has **more than
  one** dispatch challan (today it targets only the first). Plan-time choice: expand the row into its
  dispatch events (one GRN upload/status per challan), or accept a GRN at the PO level and route it to the
  matching challan(s) by its `poNumber` + content. Either way, `Received` on the row = the PO-wide sum.
- **Re-reconcile on each upload:** each new GRN re-runs the per-PO reconciliation for its challan (summing
  that challan's GRNs), and the PO's received/MLOT recompute from the aggregate.

## Prod data cleanup (one-time, authorized separately)

- Delete the **stray draft** challans and the **duplicate dispatched** challans for the affected run(s)
  (e.g. the 14 for `MBFPO151601 + BLRPO119702`), keeping one correct dispatched challan per PO.
- Recompute `dispatchState`/`status` for the affected jobs from the surviving challans (cumulative rule).
- Re-run the GRN re-reconcile on any challan whose lines changed.

## Testing

- Validation: per-PO over-order blocked; total over-packed blocked; valid passes.
- Cumulative close: a consolidated job dispatched across both its POs flips to `dispatched` and leaves
  eligible; dispatched to one PO only stays `partially_dispatched` and still shows (remaining).
- Keep-open vs close: `close:false` leaves PoDraft open; `close:true` closes + writes snapshot; neither
  auto-closes on all-dispatched without the button.
- Re-dispatch guard: a fully-dispatched job can't be re-selected; finalize rejects over-remaining qty.

## Out of scope / open

- Which endpoint shape (new `/dispatch/*` vs reworked `/challans/*`) — decide at plan time; behavior is
  what matters.
- The prod cleanup is a separate authorized step after the code lands + is browser-tested.
