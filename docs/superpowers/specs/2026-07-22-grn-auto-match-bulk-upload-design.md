# GRN Auto-Match & Bulk Upload — Design

**Date:** 2026-07-22
**Branch:** `feat/upload-grn`
**Status:** Design — approved to proceed to plan

## Problem

Uploading a client's GRN (Goods Receipt Note) today is a manual, one-at-a-time chore.
On **Dispatch History** the operator finds the PO row, clicks its **Upload GRN** button,
and the file is routed under the hood to that PO's *last* challan
(`DispatchHistoryPage.tsx:132,160` → `POST /challans/:id/grn`). The parsed `poNumber` is
used only as a guard that rejects a mismatch. Two limitations:

1. **No auto-matching.** The operator must already know which PO/row the GRN belongs to.
2. **No bulk.** One file, one row, one click at a time.

We want: drop **any** GRN — one or many at once — let the system read the PO number off
each and route it to the right PO by itself, fall back to manual PO entry when it can't,
and keep nagging (with escalation) when a dispatched PO's GRN never arrives.

## Goals

- Upload one or many GRN PDFs from a single surface, no pre-selection of a PO.
- Auto-resolve each GRN to its PO from parsed data (PO number, plus client to break ties).
- A review pass before anything is written; manual PO entry for the ones that don't resolve.
- Reconcile **at the PO level** (across all of a PO's dispatch challans), not per-challan.
- Archive the uploaded PDF so it can be re-opened later.
- Escalating email reminders when a dispatched PO has no GRN (extend the existing sweep).

## Non-Goals

- The inbound vendor-receipt flow (Flow A, `/po/:id/receive`) is untouched.
- No change to how dispatch/challans are created or invoiced.
- No new notification channel — reuse the existing `services/escalation.ts` ladder + email.
- Auto-cleanup of orphaned Storage uploads (uploaded-but-never-committed) — out of scope.

## Current State (what we build on)

- **Reconcile engine** `services/grnReconcile.ts`: `reconcile(lines, grnLines, mode, matchBy)`
  matches GRN lines to dispatched lines by `PO + clientSku (+ batchCode)`; `aggregateReceived`
  sums multiple GRNs; `grnMatchStrategy(gstin)` picks SKU-only vs SKU+batch per client
  (NOICE/Moksh `29AAPCM0407K1Z7` is SKU-only). This logic is line-list agnostic and is
  **reused as-is** — we simply feed it *all* of a PO's dispatched lines instead of one challan's.
- **Parser** `services/grnParse.ts`: hands the PDF to Claude (`claude-opus-4-8`, native PDF),
  returns `{ poNumber, lines[] }`. **Extended** here to also return the client identity.
- **PO-level aggregation already exists**: `services/dispatchHistory.ts` +
  `services/poCloseout.ts::dispatchedForPo(orgId, poNumber, clientGstin)` returns
  `{ value, receivedValue, challanIds }` — the PO row's received value is already summed
  across challans; closed POs freeze it into a `PoCloseout` snapshot.
- **Storage today discards the file** — only `fileHash` + parsed lines are kept on the challan.
- **The reminder sweep already exists**: `services/receiptReminderSweep.ts` has a
  `challan_no_grn` case (challan stuck in `dispatched` → daily nag, escalates responsible→ops→
  plant via `services/escalation.ts`, cron `receipt-reminder-daily` 09:00 IST). We **re-key it
  to the PO**, not rebuild it.

## Design

### 1. New storage: PO-level `GrnReceipt`

GRN uploads and reconciliation move from the challan to a per-PO document.

**Model `backend/src/models/GrnReceipt.ts`** — keyed by `(orgId, poNumber, clientGstin)`:

```
orgId: string
poNumber: string
clientGstin: string
clientName?: string
grns: [{
  uploadedAt: Date
  uploadedBy: string          // res.locals.uid
  uploadedByName?: string
  fileHash: string            // sha256 of PDF bytes — dedupe key within this PO
  fileUrl: string             // Firebase Storage URL of the archived PDF
  parsedPoNumber?: string     // what the parser read (may differ in casing)
  parsedLines: [{ clientSku, batchCode?, receivedQty, damagedQty?, rejectedQty? }]
}]
reconciliation: {             // PO-level, recomputed on every append
  lines: [{ clientSku, dispatchedUnits, receivedUnits,
            qtyStatus, invoicedValue, receivedValue, valueVariance }]
  totalInvoiced, totalReceivedValue, totalValueVariance, hasDiscrepancy
}
status: 'awaiting' | 'reconciled' | 'discrepancy'
isTest: boolean               // mirrors the PO's challans (see Test-data section)
createdAt, updatedAt
```

- Unique compound index on `(orgId, poNumber, clientGstin)`.
- `reconciliation.lines` are keyed by `clientSku` at the PO level (a PO's dispatched lines are
  unioned across challans and summed per SKU before matching) — the challan is no longer the unit,
  so the per-challan `challanLineIndex` used by the old shape is gone.

### 2. Upload → parse → match → review → commit

A two-phase flow so nothing is written until the operator confirms, and so the parse the
operator reviewed is exactly what commits (deterministic — we parse once).

**Phase 1 — resolve (advisory, no writes to `GrnReceipt`):**

- Client uploads each PDF **client-side** to Firebase Storage at
  `grn/{orgId}/{fileHash}.pdf` (mirrors the receipt-photo convention where the backend never
  touches Storage), obtaining `fileUrl`.
- `POST /grn/resolve` with `[{ fileUrl, dataBase64 }]`. For each file the backend:
  1. hashes the bytes (`fileHash`),
  2. `parseGrnPdf` → `{ poNumber, client, lines }`,
  3. resolves candidate PO (algorithm below),
  4. writes the parse result to a short-lived **`GrnParseCache`** doc keyed by
     `(orgId, fileHash)` (parsedLines, parsedPoNumber, parsedClient, fileUrl), TTL ~2h via a
     Mongo TTL index — this makes commit **server-authoritative** (the client cannot tamper
     with received quantities between review and commit).
- Response: one preview row per file:
  `{ fileHash, fileName, parsedPoNumber, parsedClient, resolution, matchedPo?, candidatePos? }`
  where `resolution ∈ { matched, no_po, ambiguous, duplicate }`.

**Phase 2 — commit (authoritative, writes):**

- `POST /grn/commit` with `[{ fileHash, poNumber, clientGstin }]` (poNumber/clientGstin filled
  by the operator for the manual rows). For each entry the backend:
  1. loads the cached parse by `(orgId, fileHash)`; **cache miss → `parse_expired`** for that
     row (operator re-uploads it),
  2. appends `{ ...cached parse, fileUrl, uploadedBy }` to the PO's `GrnReceipt.grns[]`
     (re-checking the `fileHash` dedupe),
  3. recomputes PO-level reconciliation (§3) and sets `status`,
  4. deletes the cache doc.
- Returns per-row `{ fileHash, ok, error? }` so the UI can mark each committed/failed.

### 3. PO-level reconciliation

On every append to a `GrnReceipt`:

1. Load all challans for `(orgId, poNumber, clientGstin)` in status
   `{ dispatched, reconciled, discrepancy }`.
2. Union their `lines[]`, tag each with `po = poNumber`, and reuse the existing per-line
   value math. (Same-SKU lines across challans are summed by `reconcile()`’s matching.)
3. `matchBy = grnMatchStrategy(clientGstin)`.
4. `received = aggregateReceived(all GRN parsedLines for this PO, matchBy)`.
5. `reconciliation = reconcile(unionedDispatchedLines, received, gstMode, matchBy)`.
6. `status = reconciliation.hasDiscrepancy ? 'discrepancy' : 'reconciled'`.
7. **Back-flip challan status** for continuity: set each of the PO's challans to
   `reconciled`/`discrepancy` to match, so anything still keyed on challan status behaves.
8. If the PO is closed, refresh the `PoCloseout` snapshot's `receivedValue`/recon (replaces
   `refreshCloseoutReconForChallan` with a PO-scoped `refreshCloseoutReconForPo`).

`gstMode` is taken from the PO's challans (they share it); if challans disagree, use the most
common (they won't in practice — one PO, one client, one GST treatment).

### 4. Matching algorithm (`services/grnMatch.ts`)

Candidate POs = dispatch-history rows for the org (open **and** closed — GRNs routinely arrive
after a PO closes; a late GRN updates the snapshot recon, as today).

1. Exact, case-insensitive match of `parsedPoNumber` against candidate `poNumber`:
   - **0** → `no_po` (manual PO entry).
   - **1** → `matched`.
   - **>1** (same PO number, different clients) → narrow by `parsedClient` (GSTIN first, then
     name contains). Narrows to 1 → `matched`; else `ambiguous` (operator picks the client/PO).
2. `duplicate` if this PO's `GrnReceipt.grns[]` already holds the `fileHash`.

Manual fallback is just an editable PO-number (and, when ambiguous, client) cell on the review
row; the operator's value flows into `commit`.

### 5. Parser change (`services/grnParse.ts`)

Extend the returned object to `{ poNumber, client: { name?, gstin? }, lines[] }` by adding
client name / GSTIN to the extraction prompt. Purely additive; existing callers ignore the new
field. Used only to disambiguate a repeated PO number across clients.

### 6. Read-path + status consumers to switch to `GrnReceipt`

| Consumer | Change |
|---|---|
| `services/dispatchHistory.ts` / `poCloseout.ts::dispatchedForPo` | `receivedValue` & `grnUploaded` from the PO's `GrnReceipt` (fallback: none uploaded → `null`). |
| `PoCloseout` snapshot on close | freeze `receivedValue`/recon from `GrnReceipt`; `refreshCloseoutReconForPo`. |
| `routes/challans.ts` `/grn-list` | list per PO (one row per `GrnReceipt`), search by PO/client; keep dispatched-value vs received-value vs variance columns. |
| `routes/challans.ts` `/discrepancies` + `DiscrepanciesPage.tsx` | source rows from `GrnReceipt` with `status: 'discrepancy'`. |
| `ChallanDetailPage.tsx` | show the PO-level reconciliation (link to the PO's GRN detail) instead of per-challan. |
| `routes/challans.ts` `POST /:id/grn` | **removed** (superseded); the per-PO button now calls `/grn/commit` for a single already-resolved file. |

### 7. Sweep re-key (`services/receiptReminderSweep.ts`)

`challanNoGrnItems` → `poNoGrnItems`: a PO with ≥1 dispatched challan and **no** `GrnReceipt`
(or `status: 'awaiting'`), aged from the PO's **latest** dispatch date (a partially-shipped PO
isn't nagged before its most recent load), owner = the dispatcher(s) of the PO's challans (role
fallback `dispatcher`/`ops_manager`). Everything else — the ladder, the daily digest, the cron —
is unchanged. `source` label becomes `po_no_grn`.

### 8. Frontend

- **New page** `frontend/src/challans/GrnUploadPage.tsx`: a multi-file dropzone → client-side
  Storage upload → `POST /grn/resolve` → review table (✅ matched / ⚠️ no-PO → editable PO cell /
  ⚠️ ambiguous → client+PO picker / ⚠️ duplicate → skipped) → **Commit all** → `POST /grn/commit`,
  then per-row committed/failed marks. Route registered in the nav (near Dispatch History).
- **`DispatchHistoryPage.tsx`**: the per-PO **Upload GRN** button uploads one file, calls
  `/grn/resolve` for that single file scoped to the row's PO, then `/grn/commit` — same PO-level
  path, no more `lastChallanId` routing.
- **`DiscrepanciesPage.tsx`** / grn-list view: PO-keyed data, otherwise unchanged.

### 9. Migration (`backend/src/migrate-grn-to-po.ts`)

One-time, idempotent, org-scoped: for every challan carrying `grns[]` (or legacy `grn`), group
by `(poNumber, clientGstin)`, create/populate the `GrnReceipt`, dedupe by `fileHash`, recompute
PO-level reconciliation, and set challan/closeout status from it. Existing per-challan
`grns`/`grnReconciliation` fields are left in place (read-only legacy) — not deleted, so the
migration is reversible. Re-runnable: skips a `(fileHash)` already present in the PO's receipt.

Pre-migration challan GRNs have no archived `fileUrl` (files were discarded) — those entries
carry `fileUrl: null` and the UI shows "no file" for them.

## Test-data (`isTest`) handling

`GrnReceipt.isTest` **mirrors its PO's challans** (set on first create from the sourcing
challans' `isTest`). Per `services/testData.ts`, the purge scope is test jobs + their
operational children including test-job challans. Add `GrnReceipt` to the purge: delete receipts
whose `(poNumber, clientGstin)` belongs to a purged test challan, so a test PO's GRN data is
cleaned with it. `GrnParseCache` is ephemeral (TTL) and needs no purge handling. **Footgun to
avoid:** any new code path creating a `GrnReceipt` must set `isTest` explicitly from the challan,
never rely on a default.

## Security

- `orgId` from `res.locals.orgId`; `uploadedBy` from `res.locals.uid` — never from the body.
- Explicit field allowlist on `GrnReceipt` writes (no `...req.body`).
- Role gate on both `/grn/resolve` and `/grn/commit` (`canOperate` — same as today's upload).
- `poNumber`/`clientGstin` on commit are validated to resolve to a real PO in the caller's org
  before any write.
- Commit reads parsed quantities from the server-side cache, not the request body, so received
  quantities can't be tampered with between review and commit.
- Client-uploaded `fileUrl` is validated to live under the `grn/{orgId}/` prefix.

## Testing

Route-contract tests (supertest + firebase-auth mock + factories), plus service unit tests:

- **Match resolution**: matched (unique PO) · no_po (unparseable/unknown) · ambiguous (repeated
  PO across clients, narrowed and not-narrowed by client) · duplicate (same fileHash).
- **PO-level reconcile across split challans**: a PO shipped on two challans, GRN covering SKUs
  from both, matches correctly by SKU/batch; multi-GRN accumulation; SKU-only client strategy.
- **Commit authority**: tampered body quantities are ignored (cache wins); `parse_expired` on
  cache miss.
- **Migration**: idempotent, groups per PO, dedupes by fileHash, sets status; legacy `grn`
  single-slot folds in.
- **Sweep**: `po_no_grn` aging from latest dispatch, escalation tiers, no nag on a reconciled PO.

## Rollout

1. Ship model + services + endpoints (dark — no nav entry yet), with tests green.
2. Run the migration on `millstory-bangalore` (prod db `mflow`); verify Dispatch History
   received values are unchanged vs. pre-migration.
3. Flip `receiptReminderSweep` to `po_no_grn`.
4. Enable the new **Upload GRNs** page in the nav.
5. `verifier-ui` smoke: upload a matched GRN, a manual-PO GRN, and a duplicate; confirm the PO
   row's received value and status update.

## Open Questions

None outstanding — resolved during design:
- **PDF archived?** Yes (Firebase Storage, `grn/{orgId}/`).
- **Split-PO reconcile?** True PO-level (union all challans), not per-challan.
- **Scope?** PO-level refactor + migration accepted.
