# M5 — Raw Materials Procurement + Inwarding + Lot Traceability — Design

**Date:** 2026-06-20
**Module:** M5 (of the M1–M6 capability roadmap; see `BACKLOG.md` §2). Pairs the existing
"Grain inwarding / inventory module" backlog item (receive side) with a new raw-materials-PO half
(order side), and lands the **procurement-side price catalogue**.
**Status:** Design approved; ready for implementation plan.
**Scope:** Backend (parallel raw-material models + lots + ledger, generalized PO, inwarding,
milling-consumption hook, yield reconciliation) and frontend (catalog config, raw-material PO,
inwarding, grain-lots view, yield report, grain-inspection lot capture).
**Depends on:** M1 (nav), M2 (low-stock flags), M3 (stock-flag → action-item auto-capture), M4
(reusable `PhotoUpload` for grain QC photos).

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
- **Catalog population:** seeded from the known variety set (`shortId.ts`), manual add on a config
  page, **and auto-create on first inwarding** (a never-seen grain can be received without pre-config).
- **Lot traceability:** **full lot-level**, captured at the existing **`qm_grain_inspection`** gate —
  the QM picks from a dropdown of **active** lots (or **creates one inline**, the inspection readings
  becoming the lot's QC). Auto-debit at **`miller_milling`** completion against the declared lot(s).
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

### Generalize `MaterialPO` (additive, back-compat)
- Add `kind: { type: String, enum: ['packing','raw'], default: 'packing' }` (existing rows stay
  `packing`). For `kind:'raw'`, `lines[].materialId` refs `RawMaterial`. Same lifecycle
  (`draft→approved→sent→partially_received→received→closed`), same approval, same `poPdf.ts` — now
  emitting **real totals/tax** from `RawMaterial` cost/HSN/GST (the price-catalogue payoff).

## Backend services & hooks

- **`services/rawMaterials.ts`** — on-hand + lot-remaining derivation (mirrors `materials.ts`);
  par/threshold check → emits `low_stock` `SystemFlag` (→ M3 auto-creates a reorder action item).
- **Inwarding — `services/inwarding.ts`** — record a delivery: pick `RawMaterial` (auto-create if
  new), vendor, qty, supplier batch ref, QC (moisture/foreign + `PhotoUpload`), result pass/hold →
  creates a `GrainLot` (lotId via `shortId.ts`) + a `receipt` ledger row. **PO-linked** (updates the
  PO line `qtyReceived`, advances PO status) **or standalone**. QC `hold` → lot `quarantined`.
- **Lot capture — `qm_grain_inspection`** (`routes/tasks.ts` completion allowlist + `GrainInspectionForm`):
  completionData gains `grainLotIds: [...]`; QM selects active (`open`, QC-passed) lots of the job's
  variety (FEFO-ordered) **or creates one inline** (lightweight: supplier + qty + ref; the inspection
  readings populate the lot QC). Establishes the job→lot link.
- **Consumption — `miller_milling` completion** (`applyCompletionEffects`, `taskEngine.ts:175`):
  the existing `milledTotalKg` rollup debits the declared lot(s) **FEFO** → `consumption` ledger rows
  (`lotId`, `jobId`); recompute remaining → auto-`exhausted` at ~0; if it would go negative, **flag**
  (`stock_discrepancy` SystemFlag) instead of allowing it.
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
- Catalog CRUD (inventory_manager, plant_manager).
- Inwarding create (inventory_manager); PO-receiving path reused/generalized for `kind:'raw'`.
- Raw-material PO draft/approve/send/receive (managers approve) — mirrors the packing PO routes.
- Grain-lots list + close + quarantine disposition.
- Yield report read.

## Frontend — `frontend/src/rawmaterials/`

- **Raw Materials config** (catalog CRUD: price/HSN/GST/COO, thresholds, preferred vendor).
- **Inwarding** page (record delivery + QC + photo; PO receiving).
- **Raw-material PO** (draft → approve → send → PDF → receive) — mirrors `/materials/po`.
- **Grain Lots** view (active/remaining/status, FEFO, close/disposition).
- **Yield / reconciliation** report (period + per-variety; yield %, variance).
- **Grain inspection form**: lot dropdown + inline-create.
- **Nav (M1):** under the **Inventory** section (+ inwarding accessible to inventory_manager).

## Reuse

`Vendor`, `poPdf.ts`, `MaterialPO` (generalized), the `MaterialLedger` derive-on-read pattern,
`shortId.ts` (lot ids), `services/scheduling.ts` not needed, M4 `PhotoUpload` (grain QC), M2 flags,
M3 stock→action-item. The ledger/derivation patterns are copied, not abstracted (parallel by choice).

## Suggested build slices (one module)

1. **Catalog + procurement PO:** `RawMaterial` + price fields + generalized `MaterialPO(kind:'raw')`
   + `poPdf` real totals/tax.
2. **Inwarding + lots + stock:** `GrainLot` + `RawMaterialLedger` + inwarding (PO-linked + standalone)
   + on-hand/par alerts + lot lifecycle (exhaust/close/quarantine).
3. **Lot capture + consumption + traceability:** grain-inspection lot pick/inline + milling auto-debit
   + forward/backward recall queries.
4. **Yield reconciliation:** period + per-variety mass-balance view.

## Error handling

- Append-only ledger; remaining/on-hand derived (no drift). Atomic PO state transitions + lot debits.
- Org-scoped everywhere; photo paths validated under the caller's org (per M4).
- Negative-remainder and milled-without-inwarding conditions **flag** rather than silently proceed.
- Quarantined lots excluded from the inspection dropdown.
- New-grain auto-create on inwarding is allowlisted (no arbitrary catalog injection).

## Boundaries (isolation check)

`RawMaterial`/`GrainLot`/`RawMaterialLedger` (models) · `rawMaterials`/`inwarding`/`yield` (services) ·
`routes/rawMaterials`+`grainLots` (API) · generalized `MaterialPO`+`poPdf` (shared procurement) ·
`rawmaterials/*` (FE). Milling/sieving coupling is two narrow hooks (inspection lot capture, milling
debit); everything else stands alone.

## Verification

Backend assertion suites (add to `npm test`):
1. **Inwarding** creates a lot + receipt; on-hand = Σ ledger; QC hold → quarantined (not selectable).
2. **PO (raw):** draft→approve→send→receive advances status; receiving creates the lot + receipt and
   updates the line; `poPdf` shows real totals/tax from the price fields.
3. **Lot capture + debit:** QM declares a lot at inspection; `miller_milling` completion debits
   `milledTotalKg` FEFO; remaining drops; auto-`exhausted` at ~0; over-consumption flags.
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
