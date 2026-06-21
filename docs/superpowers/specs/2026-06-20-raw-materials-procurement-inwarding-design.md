# M5 — Raw Materials Procurement + Inwarding + Lot Traceability — Design

**Date:** 2026-06-20 · **Revised:** 2026-06-22 (production-mode-aware consumption — see below)
**Module:** M5 (of the M1–M6 capability roadmap; see `BACKLOG.md` §2). Pairs the existing
"Grain inwarding / inventory module" backlog item (receive side) with a new raw-materials-PO half
(order side), and lands the **procurement-side price catalogue**.
**Status:** Design approved; Slice 1 (catalog + procurement PO) BUILT + merged to `main`. Slices 2–5 pending.
**2026-06-22 revision:** consumption/deduction is now **production-mode-aware** — the debit point moves
with `ProductionJob.productionMode`: `in_house` debits at milling (grain-in), `repack` at pouch-fill,
`outsourced` at dispatch; `repack`/`outsourced` use a 1:1 `ProductConfig.rawMaterialId` link (no
recipe, no yield) vs the grain variety/recipe path. Threads through Decisions, data model, the
consumption hook, Slice 4, and Verification.
**Scope:** Backend (parallel raw-material models + lots + ledger, generalized PO, **vendor-invoice
ingestion** (Claude-parsed, primary catalog+inwarding path), inwarding, **production-mode-aware
consumption hooks** (milled/repack/outsourced), yield reconciliation) and frontend (invoice
upload/review, catalog config, product→raw-material editor, raw-material PO, inwarding, grain-lots
view, yield report, grain-inspection lot capture).
**Depends on:** M1 (nav), M2 (low-stock flags), M3 (stock-flag → action-item auto-capture), M4
(reusable `PhotoUpload` for grain QC photos); **reuses the PO-ingestion stack** (`poParse`/Anthropic
SDK, `PoDraft`, `determineLine`, `PoUploadPage`/`PoReviewPage`).

## Problem

Grain and other process inputs are **unmodeled** — `ProductionJob.grainVariety` is a bare string;
there's no raw-material catalog, no procurement PO for grain, no record of what was *received* or its
quality, no stock that milling draws down, and no grain→flour traceability. The packing-materials
engine solves the analogous problem for pouches/labels; M5 mirrors it for raw materials and adds the
lot/traceability + yield reconciliation that grain needs (HACCP).

## Decisions (locked this session)

- **Engine:** **parallel** raw-material models (reuse `Vendor`; **generalize `MaterialPO` with a
  `kind`**; reuse `poPdf.ts`). No refactor of the shipped packing models → zero regression risk.
- **Two layers:** **`RawMaterial`** (catalog/type, slow-changing, holds price + thresholds) vs
  **`GrainLot`** (a delivery, fast-changing, holds qty + QC + status). On-hand is derived.
- **Product → raw-material mapping (per production mode):** how a job resolves *which* raw material(s)
  to debit depends on `ProductionJob.productionMode`:
  - **`in_house` single-grain** (e.g. Sharbati wheat → flour): implicit link
    `RawMaterial.varietyKey ↔ ProductionJob.grainVariety` (no table).
  - **`in_house` blend** (multigrain/mix): a **recipe on `ProductConfig`** (`grainRecipe: [{ rawMaterial,
    fraction }]`, fractions sum to 1) → milling deducts each component proportionally.
  - **`repack` / `outsourced`** (e.g. spices repacked; makhana bought finished & resold): **1:1 explicit
    link** `ProductConfig.rawMaterialId` (no variety, no recipe) → the whole consumed quantity debits
    that one material's lot.
- **Consumption trigger (per production mode) — the deduction point moves with the mode:**
  | Mode | Example | Debit when | Task hook | Quantity basis |
  |------|---------|-----------|-----------|----------------|
  | `in_house` | Sharbati → flour | grain into hopper | `miller_milling` complete | `milledTotalKg` (grain in) |
  | `repack` | spices → pouches | filled into pouches | `packer_fill_pouches` complete | packed weight (units × pack size) |
  | `outsourced` | makhana (packed outside) | dispatch | `dispatcher_dispatch` complete | dispatched weight |
  Note the **quantity semantics differ**: only `in_house` is a milled-down input (grain-in ≠ flour-out,
  drives yield); `repack`/`outsourced` are **1:1** (consumed ≈ shipped — no choker, no recipe split).
- **Catalog population:** the **primary path is vendor-invoice ingestion** (upload → Claude parse →
  review → confirm; mirrors the PO-ingestion pipeline) — one invoice **creates/updates the
  RawMaterial(s) + their price, AND creates the received lot(s)** (see "Vendor-invoice ingestion").
  Manual add on a config page, seed-from-variety-set, and auto-create-on-inwarding remain as fallbacks.
- **Lot traceability & lot-capture point (per mode):** **full lot-level** always, but *where the lot
  is declared* tracks the mode. **`in_house`** captures the lot at the existing **`qm_grain_inspection`**
  gate (QM picks an **active** lot from a dropdown, or **creates one inline**, the inspection readings
  becoming the lot's QC). **`repack`/`outsourced`** have no milling inspection, so their lot is captured
  at **inwarding/GRN** (the receiving step), and the job→lot link is established at the debit hook
  (FEFO-default, overridable). Auto-debit fires at the mode's trigger task (table above) against the
  declared lot(s).
- **Lot lifecycle:** `open` → auto-`exhausted` at ~0 remaining; manual **`closed`** with
  write-off-of-remainder (inventory manager); **`quarantined`** on QC hold (not selectable) until
  release/reject; **flag** a would-be-negative remainder (data error / unrecorded delivery).
- **Reconciliation:** **period + per-variety** yield (grain in vs flour+choker out) in M5; **per-job**
  reconciliation stays the separate "Ops-manager reconciliation" backlog item (cross-linked).

## Data model (new — `backend/src/models/`)

### `RawMaterial.ts` (catalog)
```
{ orgId, name, varietyKey,                 // varietyKey ↔ ProductionJob.grainVariety / shortId varietyCode
  category: 'grain'|'additive'|'other' (default 'grain'),
  unit (default 'kg'),
  unitCost, hsn, gstRate, countryOfOrigin, // price catalogue → fills the PO PDF totals/tax
  preferredVendorId, parLevel, amberThreshold, redThreshold, orderMultiple,
  active, createdBy, isTest, (timestamps) }
```

### `GrainLot.ts` (a received batch — "lot")
```
{ orgId, rawMaterialId (ref, index),
  lotId,                                    // internal, e.g. 'GRN-WH-001' (Counter via shortId.ts)
  supplierBatchRef, vendorId,
  qtyReceived,                              // remaining is DERIVED from the ledger (Σ delta for lotId)
  status: 'open'|'exhausted'|'closed'|'quarantined' (default per QC),
  qc: { moisture, foreignMatter, …readings, result: 'pass'|'hold', photoPath },
  poId?, receivedAt, receivedBy, closedReason?, closedBy?, isTest, (timestamps) }
```

### `RawMaterialLedger.ts` (append-only, mirrors `MaterialLedger`)
```
{ orgId, rawMaterialId (index), lotId,
  delta,                                    // +receipt/stock_in, −consumption/write_off
  reason: 'receipt'|'consumption'|'write_off'|'stock_in'|'adjustment',
  jobId?, poId?, note, createdBy, isTest, (timestamps) }
```
On-hand(material) = Σ delta over its lots; **lot remaining = Σ delta for that `lotId`**. Indexes
`{orgId,rawMaterialId}`, `{orgId,lotId}`.

### Extend `ProductConfig` (raw-material link — additive)
The config carries **whichever mapping its production mode needs** (at most one is populated):
- `grainRecipe: [{ rawMaterialId (ref) | varietyKey, fraction }]` (fractions sum to 1) — **`in_house`
  blends only**. Populated for multigrain/mix; milling deducts each component proportionally.
- `rawMaterialId (ref)` — **`repack`/`outsourced` 1:1 link**. The single material whose lot the
  packing/dispatch hook debits by the consumed quantity.
- **Both absent** = **`in_house` single-grain**, resolved implicitly by `RawMaterial.varietyKey ===
  job.grainVariety` (no config row needed).

All editable on the product-config / Raw Materials admin. Resolution precedence at the debit hook:
`grainRecipe` (blend) → `rawMaterialId` (repack/outsourced 1:1) → variety match (single-grain). A
`repack`/`outsourced` job with **no `rawMaterialId`** set is a config gap → **flag** rather than
silently skip the deduction.

### Generalize `MaterialPO` (additive, back-compat)
- Add `kind: { type: String, enum: ['packing','raw'], default: 'packing' }` (existing rows stay
  `packing`). For `kind:'raw'`, `lines[].materialId` refs `RawMaterial`. Same lifecycle
  (`draft→approved→sent→partially_received→received→closed`), same approval, same `poPdf.ts` — now
  emitting **real totals/tax** from `RawMaterial` cost/HSN/GST (the price-catalogue payoff).

## Vendor-invoice ingestion (primary catalog + inwarding path)

Mirrors the shipped PO-ingestion pipeline (`services/poParse.ts`, `PoDraft`, `determineLine`,
`PoUploadPage`/`PoReviewPage`) for the procurement side:

- **`services/vendorInvoiceParse.ts`** — `parseVendorInvoice(base64)` → Claude (`@anthropic-ai/sdk`,
  same model as `poParse`) → `{ vendor{name,gstin}, invoiceNumber, date, lines:[{ description, qty,
  unit, unitCost, hsn, gstRate, amount, batchRef? }] }`.
- **`models/VendorInvoiceDraft.ts`** — parsed invoice held for human review (mirrors `PoDraft`):
  header + lines, each line carrying its **determined RawMaterial match**, `contentHash` duplicate
  guard, `status: review|confirmed`.
- **Matching — `services/rawMaterialDetermination.ts`** — `determineRawMaterialLine(orgId, vendor,
  description)`: Claude proposes a match to an existing `RawMaterial` (or "new"), human confirms;
  learns on first sight (mirrors `determineLine`/`proposeMapping`). Also matches/creates the `Vendor`.
- **Review UI** — upload → correct vendor/material matches, qty, **unit cost/HSN/GST**, batch ref,
  optional **link to an open raw-material PO** (auto-suggested when vendor/material match).
- **On confirm:**
  1. **Upsert `RawMaterial`(s)** + write the **price** fields (unit cost/HSN/GST/COO) — builds the
     catalog + price catalogue.
  2. **Create `GrainLot`(s)** for the delivered qty (lotId via `shortId.ts`, supplierBatchRef from the
     line) **in `quarantined` (pending-QC)** state + a `receipt` ledger row.
  3. **If linked to an open raw PO**, advance that line's `qtyReceived` + PO status (light
     reconciliation; full 3-way match deferred).
- **QC then happens** at the grain-inspection gate (inline) or a receiving QC step → releases the lot
  `open`. So invoice-created grain is **not millable until inspected** (no-mill-without-QC discipline).
- `npm run check:anthropic` already gates the SDK (reused).

## Backend services & hooks

- **`services/rawMaterials.ts`** — on-hand + lot-remaining derivation (mirrors `materials.ts`);
  par/threshold check → emits `low_stock` `SystemFlag` (→ M3 auto-creates a reorder action item).
- **Inwarding — `services/inwarding.ts`** — record a delivery: pick `RawMaterial` (auto-create if
  new), vendor, qty, supplier batch ref, QC (moisture/foreign + `PhotoUpload`), result pass/hold →
  creates a `GrainLot` (lotId via `shortId.ts`) + a `receipt` ledger row. **PO-linked** (updates the
  PO line `qtyReceived`, advances PO status) **or standalone**. QC `hold` → lot `quarantined`.
- **Lot capture (`in_house`) — `qm_grain_inspection`** (`routes/tasks.ts` completion allowlist +
  `GrainInspectionForm`): completionData gains `grainLotIds: [...]`. The form resolves the job's
  **components** (single-grain = the one matching variety; blend = the `ProductConfig.grainRecipe`
  components) and the QM declares an active (`open`, QC-passed) lot **per component** (FEFO-ordered)
  **or creates one inline** (supplier + qty + ref; inspection readings populate the lot QC). Establishes
  the job→lot(s) link. **`repack`/`outsourced` skip this gate** — their lot is the one captured at
  inwarding/GRN; the debit hook resolves it FEFO from the `ProductConfig.rawMaterialId` material (no
  per-job declaration step, since there's no milling inspection in their workflow).
- **Consumption — production-mode-aware debit** (`services/rawConsumption.ts`, invoked from
  `applyCompletionEffects` in `taskEngine.ts`). A single dispatcher keyed off `ProductionJob.productionMode`
  picks the trigger task + quantity source + mapping, then writes `consumption` ledger rows (`lotId`,
  `jobId`), recomputes remaining → auto-`exhausted` at ~0. Three hooks:
  - **`in_house` → `miller_milling` completion**, quantity = `milledTotalKg` (grain in hopper):
    - **single-grain** (no recipe) → the whole `milledTotalKg` debits the one declared lot.
    - **blend** → split `milledTotalKg × fraction` per `grainRecipe` component, debiting each declared lot.
  - **`repack` → `packer_fill_pouches` completion**, quantity = packed weight (units × pack size):
    1:1 debit of the `ProductConfig.rawMaterialId` lot (FEFO if undeclared).
  - **`outsourced` → `dispatcher_dispatch` completion**, quantity = dispatched weight: 1:1 debit of the
    `ProductConfig.rawMaterialId` lot (FEFO if undeclared).
  Idempotent per `(job, hook)` so a re-completed task can't double-debit. **Failure modes flag, never
  silently proceed** (`stock_discrepancy`): negative remainder; missing catalog match / undeclared
  blend component; a `repack`/`outsourced` job with no `rawMaterialId` configured.
  > Caveat: `outsourced` jobs may not run `miller`/`siever` tasks — confirm the workflow graph for
  > each mode actually emits its trigger task (esp. that outsourced jobs reach `dispatcher_dispatch`),
  > or the debit never fires. Validate against `taskEngine` task generation per `productCategory`/mode.
- **Lot lifecycle — `routes/grainLots.ts`** — list (filter active/exhausted/closed/quarantined),
  manual **close** (writes a `write_off` row for the remainder + `closedReason`), quarantine
  **release/reject**.
- **Yield reconciliation — `services/yield.ts`** — over a date range, by variety:
  `Σ grain consumed` (ledger `consumption`) vs `Σ (flourKg + chokerKg)` (from `siever_log_choker`
  completionData) → **yield %**, loss, variance vs an org tolerance. (Per-job reconciliation =
  separate backlog item.)

## Traceability (the payoff)

- **Forward (bad lot → where it went):** `GrainLot.lotId` → ledger `consumption` rows → `jobId`(s) →
  existing `Job → MillRun → SubLot → PackTally → batch code → Dispatch` chain.
- **Backward (complaint → which grain):** batch code → job → `grainLotIds` → `GrainLot` → supplier +
  supplier batch ref. **Caveat (documented):** accuracy depends on physical lot segregation; the QM
  grain-inspection declaration is the authoritative capture point.

## Routes — `routes/rawMaterials.ts`, `routes/grainLots.ts` (+ extend `routes/po.ts`/`materials` PO)

`requireAuth`; `orgId`/`createdBy` from `res.locals`; allowlists; opaque codes; org-scoped (IDOR-safe).
- **Vendor-invoice ingestion** (`routes/vendorInvoices.ts`): `POST /upload` (parse + dedupe + match →
  hold draft), `GET /:id` (review), `POST /:id/confirm` (upsert materials+price, create lots, link PO).
- Catalog CRUD (inventory_manager, plant_manager).
- Inwarding create (inventory_manager); PO-receiving path reused/generalized for `kind:'raw'`.
- Raw-material PO draft/approve/send/receive (managers approve) — mirrors the packing PO routes.
- Grain-lots list + close + quarantine disposition.
- Yield report read.

## Frontend — `frontend/src/rawmaterials/`

- **Vendor-invoice ingestion** (`VendorInvoiceUploadPage` → `VendorInvoiceReviewPage`) — upload →
  review/correct material matches + price + qty + batch ref + optional PO link → confirm. Mirrors
  `PoUploadPage`/`PoReviewPage`. The **primary** way to build the catalog + receive stock.
- **Raw Materials config** (catalog CRUD: price/HSN/GST/COO, thresholds, preferred vendor) — fallback;
  plus a **product → raw-material editor** on `ProductConfig`: a **grain-recipe** editor for `in_house`
  blends (variety → component materials + proportions) **and** a **1:1 `rawMaterialId` picker** for
  `repack`/`outsourced` products (which material this product consumes).
- **Inwarding** page (manual delivery + QC + photo; PO receiving) — fallback to invoice ingestion.
- **Raw-material PO** (draft → approve → send → PDF → receive) — mirrors `/materials/po`.
- **Grain Lots** view (active/remaining/status, FEFO, close/disposition).
- **Yield / reconciliation** report (period + per-variety; yield %, variance).
- **Grain inspection form**: lot dropdown + inline-create.
- **Nav (M1):** under the **Inventory** section (+ inwarding accessible to inventory_manager).

## Reuse

`Vendor`, `poPdf.ts`, `MaterialPO` (generalized), the `MaterialLedger` derive-on-read pattern,
`shortId.ts` (lot ids), M4 `PhotoUpload` (grain QC), M2 flags, M3 stock→action-item. **Vendor-invoice
ingestion reuses the PO-ingestion stack**: `poParse.ts`/Anthropic SDK, `PoDraft` (→ `VendorInvoiceDraft`),
`determineLine`/`proposeMapping` (→ `rawMaterialDetermination`), `PoUploadPage`/`PoReviewPage` UI,
`contentHash` dedupe, `check:anthropic`. Patterns copied, not abstracted (parallel by choice).

## Suggested build slices (one module)

1. **Catalog + procurement PO:** `RawMaterial` + price fields + generalized `MaterialPO(kind:'raw')`
   + `poPdf` real totals/tax.
2. **Inwarding + lots + stock:** `GrainLot` + `RawMaterialLedger` + inwarding (PO-linked + standalone)
   + on-hand/par alerts + lot lifecycle (exhaust/close/quarantine).
3. **Vendor-invoice ingestion:** parse → review → confirm (upsert material+price, create pending-QC
   lots, optional PO link) — the primary catalog + inwarding UI.
4. **Lot capture + mode-aware consumption + traceability:** `ProductConfig.grainRecipe` **and 1:1
   `rawMaterialId`** + product→raw editor + grain-inspection per-component lot pick/inline +
   **production-mode-aware auto-debit** (`services/rawConsumption.ts`) at the three hooks —
   `in_house`/`miller_milling` (single + blend), `repack`/`packer_fill_pouches`, `outsourced`/
   `dispatcher_dispatch` — + forward/backward recall queries. *(Largest slice — consider splitting
   per mode: 4a `in_house` milling debit, 4b `repack`+`outsourced` 1:1 debit.)*
5. **Yield reconciliation:** period + per-variety mass-balance view (`in_house` only — `repack`/
   `outsourced` are 1:1, no yield).

## Error handling

- Append-only ledger; remaining/on-hand derived (no drift). Atomic PO state transitions + lot debits.
- Org-scoped everywhere; photo paths validated under the caller's org (per M4).
- Negative-remainder, consumed-without-inwarding, and a `repack`/`outsourced` job with **no
  `ProductConfig.rawMaterialId`** configured all **flag** (`stock_discrepancy`) rather than silently proceed.
- Quarantined lots excluded from the inspection dropdown.
- New-grain auto-create on inwarding is allowlisted (no arbitrary catalog injection).

## Boundaries (isolation check)

`RawMaterial`/`GrainLot`/`RawMaterialLedger` (models) · `rawMaterials`/`inwarding`/`yield` (services) ·
`routes/rawMaterials`+`grainLots` (API) · generalized `MaterialPO`+`poPdf` (shared procurement) ·
`rawmaterials/*` (FE). Workflow coupling is a small set of narrow hooks: `in_house` lot capture
(`qm_grain_inspection`) + three mode-keyed debit hooks (`miller_milling` / `packer_fill_pouches` /
`dispatcher_dispatch`) routed through one `services/rawConsumption.ts` dispatcher; everything else
stands alone.

## Verification

Backend assertion suites (add to `npm test`):
1. **Inwarding** creates a lot + receipt; on-hand = Σ ledger; QC hold → quarantined (not selectable).
1b. **Invoice ingest:** an uploaded vendor invoice parses → review → confirm upserts the
   RawMaterial(s) + price, creates **pending-QC (quarantined)** lot(s) + receipt, and (if matched)
   advances an open raw PO; a duplicate file is caught by `contentHash`.
2. **PO (raw):** draft→approve→send→receive advances status; receiving creates the lot + receipt and
   updates the line; `poPdf` shows real totals/tax from the price fields.
3. **Lot capture + debit (single-grain):** QM declares a lot at inspection; `miller_milling`
   completion debits the whole `milledTotalKg`; remaining drops; auto-`exhausted` at ~0; over-consumption flags.
3b. **Blend debit (`in_house`):** a multigrain job with a `grainRecipe` (e.g. 40/30/30) declares a lot
   per component; milling splits `milledTotalKg` by fraction and debits each component lot; a missing
   component declaration/catalog match flags `stock_discrepancy`.
3c. **Repack debit:** a `repack` job (spice, `ProductConfig.rawMaterialId` set) debits the linked
   material's lot by **packed weight** at `packer_fill_pouches` completion (FEFO); `miller_milling`
   does **not** fire a debit for it; a `repack` job with no `rawMaterialId` flags `stock_discrepancy`.
3d. **Outsourced debit:** an `outsourced` job (makhana) debits its `rawMaterialId` lot by **dispatched
   weight** at `dispatcher_dispatch` completion; no milling/packing debit fires; re-completing the
   dispatch task does **not** double-debit (idempotent per `(job, hook)`).
4. **Lifecycle:** manual close writes a `write_off` remainder + `closedReason`; quarantine
   release/reject.
5. **Traceability:** lot → jobs/batch codes (forward) and batch code → lot/supplier (backward).
6. **Yield:** period/variety reconciliation = grain-in vs flour+choker-out, yield % + variance.
7. **Tenancy** isolation; auto-create-on-inwarding stays allowlisted.

Manual / live:
8. Receive a grain delivery (+QC photo) → lot appears active; raise + approve a raw PO → PDF has
   prices; mill a job → its declared lot draws down and exhausts; pull a yield report for the week.
9. Frontend `npm run build` clean; backend `npx tsc --noEmit` clean.

## Out of scope (later / other modules)

- **Per-job** reconciliation/retrospective (separate "Ops-manager reconciliation" backlog item).
- Strict lot-level consumption when grain is physically commingled (model assumes the QM declaration
  is authoritative).
- Adopting the price catalogue on the **packing** side; multi-currency; landed-cost/freight.
- Supplier scorecards, grain-quality trend analytics.
