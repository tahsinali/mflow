# Lot Expiry — raw materials, additives, intermediate goods

**Branch:** `feat/lot-expiry` · **Created:** 2026-07-29

## Goal
Give every consumable lot an expiry date, across three domains, and **hard-block**
expired stock from being consumed. Origin: the `/raw-materials` page shows no
inwarded/inspected dates, vendor, inspector, or expiry — expiry didn't exist at all.

## Decisions (from Tahsin, 2026-07-29)
1. **Hard block** expired lots from consumption (not soft/flag-only).
2. **Global** "expiring soon" window — one org-level default (14 days), not per-material.
3. **Grain best-before is computed** from a configured shelf-life; manual entry allowed
   when a supplier gives a printed date (additives). One `expiresAt` field, two feeders.
4. **No backfill** (beta; breaking past data is fine). Expiry computes going forward;
   existing lots show "—" until they cycle out.

## Enforcement model
**Expired = not available stock.** Filter expired lots out of every draw pool so the
existing hard gates 409 naturally, plus a distinct `lot_expired` rejection where an
operator explicitly picks a lot.

## Domain map (verified in code)
| Domain | Lot model | Production/receipt date | Expiry source |
|---|---|---|---|
| Raw grain | `GrainLot` | `receivedAt` (default now) | enter OR `receivedAt + RawMaterial.shelfLifeDays` |
| Additives | `GrainLot` (same model, `RawMaterial.category:'additive'`) | `receivedAt` | same as grain (printed date usually entered) |
| Intermediate flour | `SubLot` | `createdAt` (no explicit prod date) | compute `createdAt + ProductConfig.shelfLifeDays` |

Additives inward through the same `recordInwarding` path as grain, so domains 1 & 3
are one code path. Finished-goods expiry already exists (`ProductionJob.expiryDate` =
`packingDate + shelfLifeDays`, QM-entered) — out of scope, reference only.

## Build slices

### 1. Config fields (new, all optional)
- `RawMaterial.shelfLifeDays?: Number` (models/RawMaterial.ts) — covers grain + additives.
  - Add to POST `/raw-materials` allowlist and PATCH `/:id` numeric allowlist
    (routes/rawMaterials.ts ~L83, L173).
- `ProductConfig.shelfLifeDays?: Number` (models/ProductConfig.ts) — intermediate flour.
  - Add to the product-config save route allowlist.
- `Organization.settings.expiryWarnDays: Number` default 14 (models/Organization.ts settings).
  - Editable on System Admin page.
- Frontend: raw-material edit form, product-config form, System Admin page inputs.

### 2. Store expiry on lots
- `GrainLot.expiresAt?: Date` (models/GrainLot.ts).
  - In `recordInwarding` (services/rawInwarding.ts:42): `expiresAt` = manual input if
    provided (add `expiresAt?` to `InwardingInput` + parse in POST `/inwarding` and
    PO-receive path), else `receivedAt + material.shelfLifeDays` (material already loaded
    at L27), else undefined. Manual wins.
  - The `/:id/adjust` seed-lot path (L540) creates qtyReceived:0 lots — leave expiresAt null.
- `SubLot.expiresAt?: Date` (models/SubLot.ts).
  - Set where sub-lots are created (siever sub-lot creation, taskEngine). Look up
    `ProductConfig.shelfLifeDays` for the job's variety; `createdAt + shelfLifeDays`.
    Note createdAt isn't known pre-insert — set via post-create update or compute from
    `new Date()` at insert time (acceptable; createdAt == now).

### 3. Hard block — exclude expired from draws
Add a shared helper, e.g. `notExpiredFilter(now)` → `{ $or: [{ expiresAt: null },
{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] }`.
- `drawAdditiveFefo` (services/rawConsumption.ts:249) — add notExpired to the `find`.
- `consumeInHouseMilling` + `consumeDeclaredForRun` (rawConsumption.ts) — when validating
  declared lots (lotById checks, L94/L158), treat an expired lot as invalid: skip + a
  `stock_discrepancy` flag "Declared lot X is expired — skipped (no deduction)". Pull
  `expiresAt` into the `.select(...)`.
- `drawIntermediateFefo` (services/intermediateConsumption.ts:39) — exclude expired
  SubLots AND change sort `{ createdAt: 1 }` → `{ expiresAt: 1, createdAt: 1, _id: 1 }`
  so FEFO = first-expiry-out (nulls sort first / fall back to createdAt).
- `availability.ts` flour pool (the hard fill/pack gate) — the drawable-flour computation
  must exclude expired SubLots so the gate 409s on expired stock. Trace where the pool
  reads SubLots (computeStock / drawableFlour) and apply notExpired.
- Declaration points: reject an expired lot with a distinct `lot_expired` 409 for a clear
  operator message (grain-inspection lot declaration + blend lot declaration, wherever the
  server first accepts declaredLots — likely task completion validation in taskEngine /
  qualitySpec.ts:118). Optional but nicer than a downstream shortfall.

### 4. Surface it (+ fold in the original /raw-materials gap)
- `/raw-materials/lots` already ships the whole lot doc; add `expiresAt` to the frontend
  `GrainLot` type (frontend/src/rawmaterials/api.ts) and render on the lot row.
- Row styling: red if `expiresAt < now`, amber if within `expiryWarnDays` (fetch org
  setting or thread it into the lots payload).
- **Also render the already-shipped-but-unused fields** the original question flagged:
  vendorName, receivedAt (inwarded), inspectedAt, inspectedByName — same JSX in
  RawMaterialsStockPage.tsx (lots list ~L141-162). receivedBy is uid-only (no name field);
  either add `receivedByName` at inwarding or resolve uid→name (small, optional).
- Same treatment on the intermediate-goods stock page for SubLot expiry.

### 5. Tests (backend/src/test-*.ts, ts-node)
- expiry compute: manual-wins, shelf-life fallback, null when neither.
- FEFO-by-expiry ordering (earlier expiry drawn first; null falls back to createdAt).
- expired lot excluded from drawAdditiveFefo / drawIntermediateFefo.
- availability gate 409s when only expired flour exists.
- declared expired grain lot → skipped + flag (no deduction).

## Gate before deploy
- `backend: npx tsc --noEmit` + targeted `npx ts-node src/test-<...>.ts`.
- `frontend: npm run build` (tsc -b, stricter than --noEmit).
- Rebase onto origin/main often; integrate + deploy from the primary `~/code/mflow`
  checkout after merge (never deploy from the worktree).

## Out of scope (v2 candidates)
- Near-expiry `SystemFlag` + notification-bus wiring.
- Defaulting finished-goods QM shelf-life entry from `ProductConfig.shelfLifeDays`.
- Retro-backfill script for existing open lots.
