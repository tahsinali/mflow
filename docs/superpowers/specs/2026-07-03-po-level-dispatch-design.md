# PO-level dispatch tracking + Dispatch History (close-out snapshots, GRN, MLOT)

**Date:** 2026-07-03
**Status:** Design — approved; ready for planning
**Owner:** Tahsin Ali
**Supersedes:** the tax-invoice draft and the full-`SalesOrder`-entity draft (see History at bottom).

## Motivation

- **Dispatch is heavier than it needs to be.** It runs through a draft `Challan` with logistics editing +
  two PDFs. By law an **e-way bill** (external, required >₹50k, regularly exceeded) is the document that
  travels with the goods — so MFlow needs to issue **no document at all**.
- **No durable per-PO history.** Reporting wants **one row per PO** with its GRN + MLOT, going back years.
  Today the PO abstraction is per-*consolidated-run* (`PoDraft.poNumber = "A + B"`), not per individual PO.

## What already exists (reuse, don't rebuild)

Recon of the codebase found most of the lifecycle already built:
- **`PoDraft`** is the per-run PO record with a real status: `review → created → completed / expired`.
- **`maybeCompletePo(orgId, jobId)`** (`services/poExpiry.ts`) already flips a run to `completed` when all
  its jobs are dispatched.
- **`sweepExpiredPos()`** already closes a run on `poExpiryDate`, expiring leftover jobs.
- **`summarizeLeftBehind(orgId, po)`** already computes stranded/reusable units for an expired PO — the
  seed of MLOT.
- **Per-PO dispatch + GRN already durable:** dispatch uses `POST /challans/split` → **one `Challan` per
  source PO**, price/tax **snapshotted immutably at dispatch**, with GRN + reconciliation (`valueVariance`)
  stored on it. So "what shipped / what the client received" is already a permanent, per-PO record.
- **`sourceAllocations: [{poNumber, clientGstin, units}]`** on each job attributes consolidated production
  back to individual POs.

## Core principle

**Consolidation is production-only. Dispatch/GRN history already persists durably in `Challan` records.
Add exactly one new durable thing — an immutable per-PO close-out snapshot written when a PO closes — to
guarantee frozen PO/MLOT history. Derive open POs live; never recompute a closed PO's numbers.**

No new from-creation entity, no lifecycle rebuild, no full backfill.

## Decisions (approved in design review)

1. **No document generation.** Delete `invoicePdf.ts`, `challanPdf.ts`, their routes, and the
   draft-challan logistics/PDF flow. E-way bill is external; MFlow records only its number.
2. **Dispatch = a lightweight action.** Select completed job(s) as a **consignment** (1+ jobs, may span
   POs), mark **Dispatched**. Keep the per-PO `Challan` *record* (renamed conceptually to "consignment") as
   the durable dispatch+GRN store — it still splits per source PO and snapshots price/tax — but strip the
   logistics-editing + PDF UX to one click. Add an **optional `ewayBillNo`** (and optional external invoice
   number). Dispatch stays **rolling/partial** across days.
3. **PO auto-closes — no manual button.** Reuse `maybeCompletePo` (all-dispatched) and `sweepExpiredPos`
   (`poExpiryDate`). At either close, **write the close-out snapshot(s)**.
4. **`PoCloseout` — the new durable, immutable record.** Written **per individual PO** (from `sourcePos`)
   at close. Freezes the historical facts; never recomputed. (Schema below.)
5. **"Dispatch History" page** — rename "GRN Reconciliation" (nav + page + route) to **"Dispatch History"**;
   delete the old challan-history page + link. Shows **one row per PO** (never `"A + B"`):
   - **closed** POs read from `PoCloseout` snapshots; **open** POs derived live.
   - every PO ever, default **today**, filters yesterday / 7d / 30d / custom (no 90d).
   - status `open` / `closed`; per-PO GRN 1:1; MLOT on closed rows.
6. **MLOT (₹, snapshotted `unitSellPrice`):**
   - `dispatch_gap = ordered_value − dispatched_value` — **frozen at close** (0 on all-dispatched; the
     stranded remainder on expiry).
   - `recon_gap = dispatched_value − received_value` — read from the PO's durable `Challan.grnReconciliation`
     variance; **shortfalls only** (GRN excess flagged, never credited).
   - `mlot_total = dispatch_gap + recon_gap`. `dispatch_gap` is frozen at close; `recon_gap` fills in when
     the GRN reconciles (which may be after close), then the snapshot is final.
7. **Delete protection.** The delete-PO path must **refuse** to delete a PO that has any dispatched challan
   or a `PoCloseout` — history cannot be erased.

## `PoCloseout` — the snapshot record

One immutable document per (orgId, poNumber, clientGstin), written when the owning run closes. If a
consolidated run had N member POs, closing it writes N snapshots (one per `sourcePos`).

Fields (indicative):
- Identity: `orgId`, `poNumber`, `clientGstin`, `clientName`.
- `closeReason: 'all_dispatched' | 'expired'`, `closedAt`, `runPoLabel` (the `"A + B"` it came from),
  `sourceRunDraftId` (ref PoDraft).
- **Ordered snapshot:** `orderedUnits`, `orderedValue` (from that PO's `sourcePos.lines`).
- **Dispatched snapshot:** `dispatchedUnits`, `dispatchedValue` (that PO's share via `sourceAllocations`,
  summed over its dispatched challans).
- **GRN/MLOT:** `receivedValue`, `dispatchGap`, `reconGap` (null until GRN in), `mlotTotal`,
  `challanIds: [ObjectId]` (the per-PO challans, for drill-down).
- Index: unique `(orgId, poNumber, clientGstin)`.

## Write-at-close hooks

- **All-dispatched close** — extend `maybeCompletePo`: when it flips a run to `completed`, for each member
  PO write a `PoCloseout` with `closeReason:'all_dispatched'`, `dispatchGap = 0` (fully shipped),
  `reconGap` from its challans.
- **Expiry close** — extend `sweepExpiredPos`: when it expires a run, for each member PO write a
  `PoCloseout` with `closeReason:'expired'`, `dispatchGap = orderedValue − dispatchedValue` (the stranded
  remainder), `reconGap` from its challans.
- **GRN after close** — when `POST /challans/:id/grn` reconciles a challan whose PO already has a
  `PoCloseout`, update that snapshot's `reconGap` + `mlotTotal` (the one post-close fill-in).
- Idempotent: re-closing / re-sweeping must not duplicate snapshots (`upsert` on the unique key).

## Optional one-time backfill

The app is weeks old, so "3-year history" is forward-looking. To seed history for **already-closed** runs
(`status ∈ {completed, expired}`) that predate this feature, a one-shot idempotent script generates their
`PoCloseout` snapshots from existing jobs/challans. Small (weeks of data); safe to skip and let history
accrue from deploy if preferred.

## Deletions / renames summary

- Delete `invoicePdf.ts`, `challanPdf.ts`, their routes (`GET /:id/challan.pdf`, `/:id/invoice.pdf`,
  `/combined.pdf`) and all "Download PDF" affordances.
- Simplify the dispatch UX: one-click mark-dispatched + `ewayBillNo`; no logistics editing screen.
- Rename "GRN Reconciliation" → **"Dispatch History"** (nav + page + route); delete the old
  `ChallanViewerPage` "Challan History" page + its nav entry.

## Suggested phasing (each ships independently)

1. **`PoCloseout` snapshot + write-at-close hooks + MLOT + delete-protection** (the durable-history
   foundation). ← planned in detail first.
2. **Dispatch flow simplification** — drop PDFs/logistics, one-click dispatch + `ewayBillNo`.
3. **Dispatch History page** — per-PO rows (closed=snapshot, open=derived), rename, drop old page.

## Testing

- **Model/unit:** `dispatch_gap` = 0 on all-dispatched vs `ordered − dispatched` on expiry; `recon_gap`
  shortfall-only (excess flagged); snapshot written once per member PO; idempotent on re-close.
- **Hooks:** `maybeCompletePo` and `sweepExpiredPos` each write correct snapshots; a post-close GRN updates
  `reconGap`; delete-PO refuses when a dispatched challan / closeout exists.
- **Dispatch History:** one row per PO (never merged), date filters (today default), open (derived) vs
  closed (snapshot), MLOT only on closed, per-PO GRN 1:1.
- **Backfill:** each already-closed run yields exactly one snapshot per member PO with correct frozen values.

## Out of scope

- Any document generation (tax invoice, delivery challan, e-way bill) — record the external e-way number only.
- A durable per-PO record from creation-time (rejected: snapshot-at-close is sufficient and lighter).
- `varietyKey` removal — separate spec (`2026-07-03-canonical-grain-identity-design.md`).
- Renaming `ProductionJob.grainVariety` / `ClientSkuMapping.grainVariety`.

## Open items to confirm at plan time

- Whether to run the optional backfill on deploy or let history accrue forward.
- Whether the simplified dispatch keeps `Challan` as the record name or renames the collection (leaning
  keep-the-collection, rename only in UI/nav to avoid a data migration).

## History

- v1 (`...-tax-invoice-design.md`, removed): per-PO tax invoice + PDF. Dropped — e-way bill is external.
- v2 (full `SalesOrder` entity + backfill): rejected as redundant with `PoDraft`/`Challan`.
- v3 (this): snapshot-at-close — reuse existing lifecycle, add one immutable close-out record for durable
  history.
