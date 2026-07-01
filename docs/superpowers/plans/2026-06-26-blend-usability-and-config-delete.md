# Blend Usability + Config Delete Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make the assembly-blend feature usable end-to-end on the floor (configure a blend recipe in the UI, log blend output, draw it through packing), and add guarded delete/deactivate to all four config pages so erroneous/deprecated items can be cleaned up without orphaning data.

**Architecture:** Builds on `feat/assembly-blend-recipes` (blend engine already merged on this branch: schema, consumeBlend, computeStock term, evaluateBlend, blendWorkflow, completion hook + start gate). Two parts: **(A) blend usability** — Product Config blend-recipe editor + a `blender_blend_mix` drum-log form + opening the SubLot write-path to the blend role; **(B) guarded delete** — replicate the existing PackingMaterial guarded-delete pattern (`backend/src/routes/materials.ts:88`) for ProductConfig, RawMaterial, ClientSkuMapping, with `active` added to the two models that lack it, and inactive items filtered from downstream pickers.

**Tech Stack:** Express 5 + Mongoose backend; React 19 + Vite + Tailwind v4 frontend; vitest (backend) / `npm run build` (frontend gate).

## Global Constraints

- Backend: `cd backend && npx tsc --noEmit` clean before every commit. Frontend: `cd frontend && npm run build` clean (the build's `tsc -b` is stricter than `tsc --noEmit`).
- `orgId` from `res.locals.orgId`; `createdBy`/`updatedBy` from `res.locals.uid`; never from `req.body`. Explicit field allowlists, no `...req.body` spreads.
- **Guarded delete = the canonical pattern at `materials.ts:88`:** hard-`deleteOne` ONLY when the item has zero references; otherwise set `active:false` and return `{ ok:true, deactivated:true, refs:{...} }`. NEVER hard-delete a referenced item (localhost hits the shared prod Atlas db — an orphaning delete corrupts prod history).
- Deactivated items must be EXCLUDED from downstream pickers (job-creation variety dropdown, blend-recipe component picker, SKU/material selectors) but still VISIBLE (greyed, with reactivate) on their own config page.
- Role gates: config mutations use the same role set the page's existing mutations use (e.g. ProductConfig kg/drum = `KG_DRUM_ROLES` plant/ops; raw materials/packing = inventory roles; SKU catalog = its existing confirm roles). Match the file's existing handlers.
- Blend tasks run as role `miller` (the blend step's `roleRequired`). Tests use isolated synthetic orgs (`org-*`) and clean up.

---

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `backend/src/models/ProductConfig.ts` | Modify | Add `active: { type: Boolean, default: true }`. |
| `backend/src/models/ClientSkuMapping.ts` | Modify | Add `active: { type: Boolean, default: true }`. |
| `backend/src/routes/sublots.ts` | Modify | Allow the blend role (`miller`) to create/edit/delete SubLots for blend jobs; siever otherwise. |
| `backend/src/routes/productConfig.ts` | Modify | Guarded `DELETE /:productKey` + `POST /:productKey/reactivate`; exclude inactive from list default. |
| `backend/src/routes/rawMaterials.ts` | Modify | Guarded `DELETE /:id` + reactivate (RawMaterial already has `active`). |
| `backend/src/routes/skuCatalog.ts` | Modify | Guarded `DELETE /:id` + reactivate. |
| `frontend/src/config/ProductConfigPage.tsx` | Modify | `milled`/`blend` toggle + blend-recipe editor; delete/deactivate button. |
| `frontend/src/tasks/forms/BlendRunForm.tsx` | Create | Drum-log form for `blender_blend_mix` (mirror `SieveRunForm.tsx`). |
| `frontend/src/tasks/taskForms.tsx` | Modify | Register `blender_blend_mix: BlendRunForm`. |
| `frontend/src/catalog/SkuCatalogPage.tsx` | Modify | Delete/deactivate button. |
| `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx` | Modify | Delete/deactivate button. |
| `frontend/src/.../CreateJobPage + blend picker` | Modify | Filter out inactive varieties/SKUs from pickers. |
| `backend/src/test-*.ts` | Create | Reference-guard + role tests per task. |

**Canonical patterns to read and follow:** guarded delete → `backend/src/routes/materials.ts:88` + `backend/src/test-materials-delete.ts`; drum-log form → `frontend/src/tasks/forms/SieveRunForm.tsx`; blend-recipe save shape → the existing `POST /product-config/:productKey/blend-recipe` route + the "Set mapping" editor in `ProductConfigPage.tsx`.

---

### Task 1: Open the SubLot write-path to the blend role (C1 fix)

**Files:** Modify `backend/src/routes/sublots.ts` · Test `backend/src/test-sublots-blend-role.ts`

**Interfaces:** Produces: SubLot create/edit/delete accept the blend role for blend jobs. Rule: resolve the job's variety `ProductConfig.productType`; if `'blend'` require role `miller`, else require `siever`. (PATCH/DELETE resolve the job via the SubLot's `jobId`.)

- [ ] **Step 1 — failing test.** Create `test-sublots-blend-role.ts`. Seed (synthetic org): a blend `ProductConfig` (`productType:'blend'`, kgPerDrum 50) + a ProductionJob with that `grainVariety`; and a milled `ProductConfig` + job. Using `as()` from `./test/http`:
  - a `miller` POSTs `/api/sublots` (jobId = blend job, drumCount 2, quality 'normal') → expect **200** and a SubLot created.
  - a `miller` POSTs for the MILLED job → expect **403** (`forbidden`).
  - a `siever` POSTs for the MILLED job → expect **200**.
  - a `siever` POSTs for the BLEND job → expect **403**.
  Run `cd backend && npx vitest run src/test-sublots-blend-role.ts` → FAIL (miller currently always 403).

- [ ] **Step 2 — implement.** In `sublots.ts`, replace the unconditional `hasRole(res,'siever')` gate in POST/PATCH/DELETE with a job-type gate. POST: validate body, fetch the job (`ProductionJob.findOne({_id, orgId})`), look up `ProductConfig.findOne({orgId, productKey: job.grainVariety}).select('productType').lean()`, set `requiredRole = cfg?.productType === 'blend' ? 'miller' : 'siever'`, `if (!hasRole(res, requiredRole)) return 403`. PATCH/DELETE: fetch the SubLot first (scoped by `_id`+`orgId`), then its job + productType, same gate; keep the existing `status:'pending'` guard. Preserve all other behavior (index assignment, validation, 404s).

- [ ] **Step 3 — pass.** Run the focused test → PASS. Then regression: `cd backend && npx vitest run src/test-stage-job.ts` (any sieve/sublot coverage) and `npx tsc --noEmit`. Commit `feat(blend): SubLot write-path accepts blend role for blend jobs`.

---

### Task 2: ProductConfig guarded delete + `active` + reactivate

**Files:** Modify `backend/src/models/ProductConfig.ts`, `backend/src/routes/productConfig.ts` · Test `backend/src/test-product-config-delete.ts`

**Pattern:** follow `materials.ts:88` (guarded delete) exactly in shape/response.

**Interfaces:** Produces: `DELETE /product-config/:productKey` and `POST /product-config/:productKey/reactivate`. Reference check for variety `V` (= productKey) — unreferenced iff ALL zero:
- `ProductionJob.countDocuments({ orgId, grainVariety: V })`
- `StockAdjustment.countDocuments({ orgId, grainVariety: V })`
- `ProductConfig.countDocuments({ orgId, blendRecipe: { $elemMatch: { kind: 'intermediate', ref: V } } })` (used as a blend component elsewhere)
Unreferenced → `deleteOne` → `{ ok:true, deleted:true }`. Referenced → `active:false` → `{ ok:true, deactivated:true, refs:{ jobs, adjustments, blendUses } }`. Role gate: `KG_DRUM_ROLES`. List route (`GET /`) excludes `active:false` by default (add `?includeInactive=1` to return all, for the config page).

- [ ] **Step 1 — failing test.** `test-product-config-delete.ts`, synthetic org, `as({roles:['ops_manager'],...})`:
  - unused variety (config only, no jobs) → DELETE → 200 `{deleted:true}`; `ProductConfig.findOne` returns null.
  - referenced variety (create a ProductionJob with that grainVariety) → DELETE → 200 `{deactivated:true}`; config still exists with `active:false`.
  - variety used as an intermediate component in another config's `blendRecipe` → DELETE → `{deactivated:true}`.
  - `POST /:productKey/reactivate` on the deactivated one → 200; `active:true`.
  - non-manager (`roles:['packer']`) DELETE → 403.
  Run → FAIL (routes/field absent).

- [ ] **Step 2 — implement.** Add `active: { type: Boolean, default: true }` to the ProductConfig schema. Add the guarded `DELETE` + `reactivate` routes (place with the other `/:productKey/...` handlers, after `blend-recipe`; remember the `/:productKey` shadowing note — these are fine as `DELETE`/two-segment). Write a `ConfigAuditLog` row (param `'delete'`/`'reactivate'`) like sibling handlers. Update `GET /` to filter `active:{ $ne:false }` unless `req.query.includeInactive`.

- [ ] **Step 3 — pass + regression.** Focused test PASS; `npx vitest run src/test-product-config-autocreate.ts src/test-product-config-raw-mapping-route.ts`; `npx tsc --noEmit`. Commit `feat(config): guarded delete/deactivate + active for ProductConfig`.

---

### Task 3: RawMaterial guarded delete + reactivate

**Files:** Modify `backend/src/routes/rawMaterials.ts` · Test `backend/src/test-raw-material-delete.ts`

**Pattern:** `materials.ts:88`. RawMaterial already has `active`.

**Interfaces:** `DELETE /raw-materials/:id` + `POST /raw-materials/:id/reactivate`. Unreferenced iff ALL zero:
- `GrainLot.countDocuments({ orgId, rawMaterialId: id })`
- `RawMaterialLedger.countDocuments({ orgId, rawMaterialId: id })`
- `ProductConfig.countDocuments({ orgId, $or: [ { rawMaterialId: id }, { 'grainRecipe.rawMaterialId': id }, { blendRecipe: { $elemMatch: { kind:'additive', ref: String(id) } } } ] })`
Unreferenced → delete; else `active:false`. Role gate: the inventory role set this file already uses for raw-material mutations (match the existing create/patch handlers). List route excludes inactive unless `?includeInactive=1`.

- [ ] **Step 1 — failing test.** `test-raw-material-delete.ts`: unused RawMaterial → DELETE 200 `{deleted:true}`; one with a GrainLot → `{deactivated:true}` + `active:false`; one referenced by a `grainRecipe.rawMaterialId` → `{deactivated:true}`; reactivate → `active:true`; wrong role → 403. Run → FAIL.

- [ ] **Step 2 — implement.** Add the two routes following `materials.ts:88` shape. Audit log if the file's other mutations audit (match existing). Filter inactive from the list route unless `includeInactive`.

- [ ] **Step 3 — pass + regression.** Focused PASS; `npx vitest run src/test-raw-lots-role.ts`; `npx tsc --noEmit`. Commit `feat(config): guarded delete/deactivate for RawMaterial`.

---

### Task 4: ClientSkuMapping guarded delete + `active` + reactivate

**Files:** Modify `backend/src/models/ClientSkuMapping.ts`, `backend/src/routes/skuCatalog.ts` · Test `backend/src/test-sku-catalog-delete.ts`

**Pattern:** `materials.ts:88`.

**Interfaces:** `DELETE /sku-catalog/:id` + `POST /sku-catalog/:id/reactivate`. For the mapping's `clientSku`, unreferenced iff ALL zero:
- `ProductionJob.countDocuments({ orgId, clientSku })`
- `FinishedGoodsLot.countDocuments({ orgId, clientSku })`
- `MaterialBom.countDocuments({ orgId, productSku: clientSku })`
Unreferenced → delete; else `active:false`. Role gate: the role set `skuCatalog.ts` uses for its confirm/edit handlers. List route excludes inactive unless `?includeInactive=1`.

- [ ] **Step 1 — failing test.** `test-sku-catalog-delete.ts`: unused mapping → DELETE 200 `{deleted:true}`; one with a ProductionJob on its clientSku → `{deactivated:true}`; one with a MaterialBom → `{deactivated:true}`; reactivate → `active:true`; wrong role → 403. Run → FAIL.

- [ ] **Step 2 — implement.** Add `active: { type: Boolean, default: true }` to ClientSkuMapping. Add the two routes following the pattern. Filter inactive from the list route unless `includeInactive`.

- [ ] **Step 3 — pass + regression.** Focused PASS; `npx vitest run src/test-sku-shortlabel.ts`; `npx tsc --noEmit`. Commit `feat(config): guarded delete/deactivate + active for ClientSkuMapping`.

---

### Task 5: Product Config page — blend-recipe editor + delete/deactivate

**Files:** Modify `frontend/src/config/ProductConfigPage.tsx`. **Gate:** `cd frontend && npm run build` clean. (No FE unit tests in this repo; acceptance = build clean + the behavior below. Verify manually in localhost against `millstory-demo`.)

**Read first:** the existing "Set mapping" editor in this file (the `milled` raw-material single/blend editor) and the `POST /product-config/:productKey/blend-recipe` backend route (component shape `{ kind:'intermediate'|'additive', ref, fraction }`, Σ≈1.0).

**Behavior to add:**
1. **Product-type toggle** per config row: `Milled` (default) vs `Blend`. On switching to `Blend`, show the blend-recipe editor and hide "Set mapping"; on `Milled`, show "Set mapping" and hide the blend editor. (Persist `productType` — when the blend recipe is saved via `/blend-recipe` the backend already sets `productType:'blend'`; for switching back to milled, the existing `/raw-mapping` defines a milled mapping. A row's current type is read from `cfg.productType`.)
2. **Blend-recipe editor:** rows of `{ kind, ref, fraction }`. `kind` is a select (Intermediate flour / Additive). When `kind==='intermediate'`, the `ref` select lists **other product configs** (the variety list already loaded on this page, excluding this row's own productKey and inactive ones). When `kind==='additive'`, the `ref` select lists **raw materials** (fetch `/raw-materials`, the active ones). `fraction` is a number input. Show a live sum and block save unless `Math.abs(sum-1) <= 0.01` and every row has a ref + fraction>0 (mirror the existing blend-mapping validation). Save → `POST /product-config/${productKey}/blend-recipe` with `{ blendRecipe: rows }`; reload on success.
3. **Delete/deactivate button** per config row: confirm, then `DELETE /product-config/${productKey}`. On `{deleted:true}` remove the row; on `{deactivated:true}` show it greyed with a "Deactivated — N jobs / N adjustments reference it" note and a **Reactivate** button (`POST /product-config/${productKey}/reactivate`). Load the page with `?includeInactive=1` so deactivated rows remain visible here. Inactive rows must NOT appear in the blend editor's intermediate-component picker.

- [ ] **Step 1:** Add the product-type toggle + blend-recipe editor (component rows, kind/ref/fraction, sum gate, save to `/blend-recipe`).
- [ ] **Step 2:** Add the delete/deactivate + reactivate controls; switch the page's config fetch to `includeInactive=1` and grey inactive rows.
- [ ] **Step 3:** `cd frontend && npm run build` clean. Commit `feat(config): blend-recipe editor + delete/deactivate on Product Config page`.

---

### Task 6: BlendRunForm — drum-log for `blender_blend_mix`

**Files:** Create `frontend/src/tasks/forms/BlendRunForm.tsx`; Modify `frontend/src/tasks/taskForms.tsx`. **Gate:** `npm run build` clean.

**Read first:** `frontend/src/tasks/forms/SieveRunForm.tsx` (the canonical drum-logging form — it POSTs SubLots to `/sublots` with `{ jobId, drumCount, quality }`, lists existing lots, lets you add/edit/delete pending ones) and how `TASK_FORMS` maps taskType→component in `taskForms.tsx`.

**Behavior:** A near-copy of `SieveRunForm` for the blend step: log how many drums of the blend mix were produced (drumCount + quality), POSTing to the same `/sublots` endpoint for this job (Task 1 now permits the blend role). Wording adjusted to "Blend output" / "drums of mix". It is the output-logging step; completing the task then triggers `consumeBlend` (additives) and the derived component draw. Register it: `blender_blend_mix: BlendRunForm` in `TASK_FORMS`.

- [ ] **Step 1:** Create `BlendRunForm.tsx` (mirror SieveRunForm; relabel; same `/sublots` calls).
- [ ] **Step 2:** Register `blender_blend_mix: BlendRunForm` in `taskForms.tsx`.
- [ ] **Step 3:** `npm run build` clean. Commit `feat(blend): BlendRunForm drum-logging for the blend step`.

---

### Task 7: Delete/deactivate on SKU Catalog + Raw Materials pages, and picker filtering

**Files:** Modify `frontend/src/catalog/SkuCatalogPage.tsx`, `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`, and the job-creation variety/SKU pickers (find them — `CreateJobPage` and any blend component picker). **Gate:** `npm run build` clean.

**Read first:** how `MaterialsConfigPage.tsx` surfaces its existing delete/deactivate button for PackingMaterial (the FE counterpart of `materials.ts:88`) — mirror that UX on the other two pages.

**Behavior:**
1. **SkuCatalogPage:** per-mapping delete button → `DELETE /sku-catalog/:id`; handle `{deleted}` vs `{deactivated}` (grey + reason + Reactivate via `/sku-catalog/:id/reactivate`); fetch with `includeInactive=1`.
2. **RawMaterialsConfigPage:** per-material delete button → `DELETE /raw-materials/:id`; same deleted/deactivated handling + reactivate; fetch with `includeInactive=1`.
3. **Picker filtering:** anywhere a variety or SKU is selected for NEW work (job creation variety dropdown, the blend editor's intermediate picker from Task 5, SKU pickers), exclude inactive items. (Lists that fetch without `includeInactive` already exclude them after the backend list-filter change; verify each picker does NOT pass `includeInactive`.)

- [ ] **Step 1:** SkuCatalogPage delete/deactivate/reactivate.
- [ ] **Step 2:** RawMaterialsConfigPage delete/deactivate/reactivate.
- [ ] **Step 3:** Audit the variety/SKU pickers; ensure inactive excluded. `npm run build` clean. Commit `feat(config): delete/deactivate on SKU Catalog + Raw Materials; exclude inactive from pickers`.

---

## Self-Review
- **Coverage:** C1 fix (T1) → pancakes can record output; blend config UI (T5) + drum form (T6) → configurable & operable end-to-end; guarded delete on all 4 pages (PackingMaterial already done; T2 ProductConfig, T3 RawMaterial, T4 ClientSkuMapping) + FE buttons (T5,T7) + picker filtering (T7). Matches the two answered decisions (guarded semantics; all four pages).
- **Data safety:** every delete is reference-guarded (never orphans referenced data); deactivation preserves history; pickers hide inactive. localhost==prod-db risk respected.
- **Consistency:** all deletes follow the one canonical pattern (`materials.ts:88`); `active` added only where missing (ProductConfig, ClientSkuMapping).
- **Carried from blend-engine final review (still open, triage at end):** zero-additive idempotency edge (plan-mandated, follow-up); additive shortage `name` shows ObjectId (cosmetic); minor test-coverage gaps. None blocked by this plan.

## Out of scope
- Reassigning the blend step away from the `miller` role (kept as-is).
- Bulk delete / archive views; Vendor/Driver/Truck delete (not requested).
