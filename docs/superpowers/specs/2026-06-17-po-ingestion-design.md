# PO Ingestion — Design (parent spec)

**Date:** 2026-06-17
**Status:** Approved (design); decomposed into 4 sub-projects, each to get its own plan.
**Builds on:** backward-scheduling (due dates + rush clamp), intermediate-goods stock, the
outsourced-jobs flow, and the manual `/jobs/new` form (the exceptions path PO ingestion automates).

## Goal

Turn a client **Purchase Order PDF** into the right set of production **jobs**, automatically but
**human-reviewed**. A manager uploads a PO → the system parses it (any format), resolves each line
to an internal product + fulfilment mode via a learning **SKU catalog** → a **review/correction
screen** lets the human fix parsing, dates, and classification → jobs are created via the existing
`POST /jobs` substrate, with backward-scheduling / consolidation / stock all flowing for free.

## Grounding — what the real POs taught us (5 samples: 3 FirstClub, 2 NOICE/Moksh)

- **Formats differ wildly per client.** FirstClub: ISO dates, `SKU Code` like `SKU252911252`,
  1–21 lines, often **same-day** delivery. NOICE/Moksh: `Mon DD, YYYY` dates, `Item Code` like
  `783207`, mangled descriptions ("NOICE Freshly G round Sharbati Atta (Whole Whe at Flour) 5.0 k
  g"), +3-day delivery. → **Parse with the LLM (Claude), not templates/regex.**
- **SKU code is the stable key; description is noisy; HSN lies** (Sharbati atta tagged `910`
  spices / `20081990` nuts). → resolve on `(client, clientSku)`, never HSN.
- **Same internal product spans clients/pack sizes** (FirstClub `SKU252911252` and NOICE `846391`
  are both Sharbati 1 kg) → cross-client per-day **milling consolidation** (already built) just
  works once both map to `grainVariety: sharbati`.
- **Same client, multiple ship-tos** (NOICE BLR vs MBF warehouses, same day, same SKUs) → **one
  packing/dispatch job per PO line**; milling consolidates per product per day across them.
- **Lines span three fulfilment modes:** milled in-house (Sharbati, Khapli, Ragi, Whole Wheat,
  Multigrain…), outsourced spices (Haldi, Chili, Garam Masala…), and bought-and-repacked (Makhana,
  Sattu, Chilla/Pancake mixes).

## Decisions (from brainstorm)

1. **Human-in-the-loop is mandatory** — nothing auto-creates; a review UI lets the user correct
   parsed fields, dates, and classification before jobs are created.
2. **Three production modes** (generalises the shipped `outsourced` boolean):
   `in_house` | `outsourced` | `repack`.
   - `in_house` → full milling→sieving→packing→dispatch (existing flour workflow).
   - `outsourced` → receive → incoming QC → pack → carton → dispatch (existing outsourced workflow).
   - `repack` → **light receive + incoming QC → carton → dispatch** (vendor does pouching/sealing).
3. **Learning SKU catalog**, keyed `(orgId, clientGstin, clientSku)` → internal product + pack +
   mode. Known SKU = lookup; **new SKU = flagged, LLM-proposed, human-confirmed, saved**.
4. **`ProductConfig` reconciliation** — the catalog references the variety; `ProductConfig` stays
   the per-variety process master. Required only for `in_house`; a new in-house variety raises a
   "needs config" flag.
5. **Dates are not trusted** — the review UI makes the PO **delivery/dispatch date** (drives
   scheduling) and **PO expiry** editable before job creation.
6. **Same-day / next-day delivery POs are auto-flagged for review** (and rush-clamp + RUSH via
   existing backward-scheduling).
7. **Flags are bus-ready** — PO flags (rush-PO, new-SKU, untrusted-date, needs-config) and the
   already-built signals (RUSH, low-stock, declared-empty) emit a uniform **system flag/event**
   record, so a future **notification bus + PA/speaker** layer can route them. The bus + PA is a
   **separate later project** (not in scope here).

---

## Architecture & decomposition (build in order)

```
PDF ──upload──▶ Claude parse ──▶ per-line determination (SKU catalog ↔ ProductConfig)
                                          │
                              review/correct UI (dates, mapping, mode, confirm-new)
                                          │
                                  create jobs (POST /jobs) ──▶ scheduling / consolidation / stock
        (flags emitted throughout) ──▶ system flag/event primitive ──▶ [future bus + PA]
```

- **SP-A — System flag/event primitive** (bus-ready). Small, foundational.
- **SP-B — `productionMode` + repack workflow.** Generalise `outsourced`; add carton-first flow.
- **SP-C — Client SKU catalog + determination + `ProductConfig` reconciliation.**
- **SP-D — PO upload + Claude parse + review UI → create jobs.**

Each SP ships independently and gets its own implementation plan. SP-D depends on A–C.

---

## SP-A — System flag/event primitive (bus-ready)

New collection `SystemFlag` — the uniform shape every signal emits, so the future bus just
subscribes:

```ts
{
  orgId: string,
  type: string,        // 'rush_po' | 'new_sku' | 'needs_product_config' | 'untrusted_po_date'
                       //  | 'quality_approval_needed' | 'low_stock' | 'declared_empty' | …
  severity: 'info' | 'warning' | 'critical',
  audience: string[],  // roles that should see/hear it, or ['common'] for the floor PA
  message: string,     // human + PA ready, e.g. "Quality approval needed: Sharbati incoming check"
  source: string,      // 'po_ingestion' | 'stock' | 'scheduling' | …
  payload: object,     // refs: { jobId?, poId?, grainVariety?, clientSku? … }
  status: 'open' | 'acknowledged' | 'resolved',
  createdBy?: string, createdAt, resolvedBy?, resolvedAt?,
}
```
Index `{ orgId, status, type }`. Service `emitFlag(partial)` + `GET /flags` (open, role-filtered) +
`POST /flags/:id/ack|resolve`. **In scope:** the model, emit helper, list/ack. **Out of scope (the
bus):** FCM/WhatsApp push, PA/TTS routing, audience fan-out — built later; this just produces the
events. Existing `StockFlag` (declared-empty) and the L2 low-stock alert can be **retrofitted** to
also `emitFlag` (optional follow-up, not required for SP-A).

---

## SP-B — `productionMode` + repack workflow

- `backend/src/models/ProductionJob.ts`: add
  `productionMode: { type: String, enum: ['in_house','outsourced','repack'], default: 'in_house' }`.
  Keep `outsourced` in sync for back-compat (`outsourced = productionMode === 'outsourced'`); the
  OUTSOURCED badge generalises to show OUTSOURCED / REPACK.
- `backend/src/workflows/flour.ts`: add `repackWorkflow` (reusing inbound + carton + dispatch
  slices), the minimal flow:
  ```
  inventory_receive_goods (inbound, root)
    └─ qm_incoming_goods_check (inbound, GATING)
         └─ packer_box_and_carton (packing)        # rewired to depend on the incoming check
              └─ dispatcher_dispatch (dispatch)
  ```
  (No mill/sieve/grain-inspection, no fill/seal — vendor delivers sealed pouches; we carton + ship.
  `box_and_carton` already rolls up from its own `PackTally`, so it works without a fill step.)
- `backend/src/services/taskEngine.ts` `createTasksForJob`: select template by `productionMode`
  (`in_house→flourWorkflow`, `outsourced→outsourcedWorkflow`, `repack→repackWorkflow`).
- `routes/jobs.ts`: accept `productionMode` (allowlist); default from category until catalog drives
  it (SP-C/D supply it per line).

---

## SP-C — Client SKU catalog + determination + `ProductConfig` reconciliation

New collection `ClientSkuMapping`:

```ts
{
  orgId: string,
  clientGstin: string,   // stable key (FirstClub 29AAGCF0834Q1Z4, Moksh 29AAPCM0407K1Z7)
  clientName: string,    // display brand: 'FirstClub' | 'NOICE'
  clientSku: string,     // 'SKU252911252' | '783207'
  grainVariety: string | null,  // FK → ProductConfig.productKey; null for non-milled
  productLabel: string,  // 'Sharbati 1kg Pouch'
  packSizeGrams: number,
  packForm: 'pouch' | 'jar' | 'carton',
  productionMode: 'in_house' | 'outsourced' | 'repack',
  status: 'confirmed' | 'pending',  // pending = LLM-proposed, awaiting human confirm
  confirmedBy?: string, confirmedAt?: Date,
}
```
Unique `{ orgId, clientGstin, clientSku }`.

**Determination** (`services/skuDetermination.ts`): given a parsed line `{ clientSku, description,
qty }` + `clientGstin`:
- **Known + confirmed** → return mapping (fast path, no LLM).
- **Unknown** → LLM proposes `{ grainVariety, productLabel, packSizeGrams, packForm,
  productionMode }` from the (messy) description; create a **`pending`** mapping; `emitFlag('new_sku')`.

**`ProductConfig` reconciliation** (the layering, no duplication — see the design discussion):
- Catalog `grainVariety` is a **foreign key** into `ProductConfig.productKey`. Many SKUs → one
  config. Process facts (`kgPerDrum`, `psdSpec`, `lotSizeDrums`, variety `shortName`) live **only**
  in `ProductConfig`; pack/mode/client facts live **only** in the catalog.
- If `productionMode === 'in_house'` and no `ProductConfig` exists for the variety →
  `emitFlag('needs_product_config')` so the QM sets kg/drum + PSD before milling.
- If `outsourced` / `repack` → `grainVariety` may be `null`; **no `ProductConfig` required**.

**Admin/catalog UI** (managers): list/search mappings; confirm/edit `pending` ones; edit a
confirmed mapping (changes apply to future POs, not in-flight jobs).

---

## SP-D — PO upload + parse + review UI → create jobs

**Dependency:** Anthropic SDK in the backend (`@anthropic-ai/sdk`) + `ANTHROPIC_API_KEY` in
`backend/.env`. Use the latest Claude model (e.g. `claude-opus-4-8`) for parsing.

- **Upload:** `POST /po/upload` (multipart PDF, manager-only). Extract text (the PDF is text-based;
  scanned PDFs are out of scope for v1 — flag if no text).
- **Parse (Claude):** one structured-output call → `{ poNumber, clientName, clientGstin,
  deliveryDate, poExpiryDate, lines: [{ clientSku, description, qty, hsn }] }`. Tolerant of both
  formats (different column names, date formats, mangled text).
- **Determine:** run each line through SP-C determination → attach mapping (or `pending` proposal).
- **Build a PO draft** (`PoDraft` collection or transient): the parsed header + lines + proposed
  mappings + flags:
  - `rush_po` if `deliveryDate` is today/tomorrow.
  - `new_sku` per unmapped line; `needs_product_config` per new in-house variety.
  - `untrusted_po_date` (always — dates editable).
- **Review/correction UI** (`/po/review/:id`, manager): shows the parsed PO with
  - **editable dates** (delivery/dispatch — drives scheduling; PO expiry),
  - **per-line** editable mapping (product/variety, pack size/form, **productionMode**), with NEW
    badges + confirm,
  - a clear rush banner,
  - then **"Create N jobs"** → for each line, upsert/confirm its `ClientSkuMapping`, then
    `POST /jobs` with `{ product, grainVariety, productCategory, clientName, poNumber,
    deliveryDeadline: deliveryDate, packSizeGrams, targetUnits: qty, packForm, productionMode }`.
- Result: jobs created with backward-scheduled due dates (rush-clamped where same-day),
  per-product milling consolidation, and the right workflow per mode — all existing behaviour.

---

## Data models summary
- **New:** `SystemFlag` (SP-A), `ClientSkuMapping` (SP-C), optional `PoDraft` (SP-D).
- **Changed:** `ProductionJob` += `productionMode` (SP-B). `ProductConfig` unchanged (referenced).

## Out of scope (separate later projects / flagged)
- **Notification bus + PA/TTS** — consumes `SystemFlag`s; FCM/WhatsApp/speaker routing. (The
  roadmap's Week-7 notification gap; this spec only *produces* bus-ready events.)
- **Email auto-forward ingestion** (Gmail → parse) — v1 is manual upload.
- **Scanned/image PDFs (OCR)** — v1 assumes text PDFs.
- **GRN reconciliation, invoice PDF** — already separate backlog items.
- **A separate "internal SKU" master** — unnecessary; `grainVariety` (ProductConfig) + the catalog
  entry's pack fields suffice.

## Testing (per SP, no auto framework — tsc + build + manual + assertion scripts)
- **SP-A:** emit + list flags; tsc.
- **SP-B:** create a `repack` job → tasks are receive → incoming check → carton → dispatch only;
  `outsourced`/`in_house` unchanged. Pure assertion for `workflowFor(mode)`.
- **SP-C:** determination assertion (known→lookup; unknown→pending + flag); reconciliation
  (in-house new variety → needs_product_config; repack → no config needed). Catalog confirm/edit.
- **SP-D:** upload each of the 5 sample POs → parsed lines match; FirstClub same-day → rush flags;
  new SKUs flagged; edit a date; create jobs → correct per-mode workflows + scheduling. Keep the
  sample PDFs in a gitignored `docs/sample-pos/` for repeatable manual testing.

## Build order
SP-A → SP-B → SP-C → SP-D. Each gets its own plan via writing-plans.
