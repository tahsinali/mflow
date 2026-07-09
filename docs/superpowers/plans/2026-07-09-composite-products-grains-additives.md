# Composite Products: grains milled-to-order, additives as intermediate goods

**Status:** Plan — awaiting approval to build
**Date:** 2026-07-09
**Owner:** Tahsin

## 1. Problem & goal

Composite products (pancakes, chilla, multigrain) are mixtures of **grains** (must be
milled) and **additives** (must not be milled — chocolate, baking soda, sugar…). Today
they are mis-modelled as `productType:'milled'` with a `grainRecipe`, which:

- generates a **milling task for the whole product** (e.g. "mill Chocolate Pancake"), and would
  ask the miller/QM to treat baking soda & cocoa as grain lots to mill;
- doesn't consolidate a composite's grain demand with that grain's own milling;
- leaves additives in **raw-materials** inventory.

**Target behaviour (confirmed with Tahsin):**

1. A composite = **grains + additives**.
2. Each **grain** component's required qty is routed to that grain's **milling run** — draw
   existing intermediate flour stock **first**, mill only the **shortfall** (join the variety's
   run if one exists, else create one).
3. Each **additive** is drawn from its **own lots**, and additive lots are reclassified from
   **raw** to **intermediate-goods** inventory in the backend.
4. **Chilla = composite** (currently wrongly set to `repack`).
5. **Multigrain mapping** will be defined by Tahsin in the web app.
6. **Drums are removed as a unit app-wide** — measure purely in **kg**.

## 2. Confirmed grain/additive classification (migration input)

Reviewed against prod `rawmaterials` (org `millstory-bangalore`, 48 materials). Tahsin
confirmed the full split including borderlines.

**Additives (27 total) → reclassify to intermediate goods; never milled:**

- Already `category:'additive'` (18): Ajwain, Banana Powder, Cane Sugar Powder, Chilli Powder
  (Guntur), Chilli Powder (Kashmiri), Chocochips, Cocoa Powder, Coriander Powder, Cumin Powder,
  Cumin Whole, Dried Coriander Powder, Dried Mint Powder, Jaggery Powder, Kala Jeera, Kasuri
  Methi, Turmeric Powder, Vanilla Essence, Yeast Protein.
- **Re-tag from `grain`→`additive` (6):** Baking Soda, Baking Powder, Salt, Asafoetida (Hing),
  Garam Masala, Dried Mango Powder (Amchur).
- **Re-tag borderlines (3, confirmed):** Arrowroot, Coriander Crushed, Sesame Seeds.

**Grains (21) → stay `grain`; milled:** Amaranth, Bajra, Barley, Barnyard Millet, Bengal Gram
(Chana Dal), Kala Chana, Buckwheat, Foxtail Millet, Jowar, Kesar (MP wheat), Maize, Oats, Pearl
Millet, Ragi, Rice Mini Mogra, Roasted Chana, Soy, Sprouted Green Moong, Sprouted Ragi, Wheat
Khapli, Wheat Sharbati.

> ⚠️ The `category` field is the single signal that will drive "milled vs drawn" — so re-tagging
> the 9 mislabeled additives is **safety-critical**, not cosmetic.

## 3. Target model

### 3.0 Two product shapes — "Milled" vs "Assembled"
The config choice (currently "milling vs blend") is **relabelled "Milled / Assembled"** and means:

- **Milled** = grains milled **together in one pass** into the finished flour; consumption deducts
  the **constituent grain raw materials** per the recipe at the milling step. Covers single-grain
  attas **and multi-grain-milled-together products like multigrain**. Recipe components must be
  **grains only** (additives can't be milled). This is `productType:'milled'` + `grainRecipe` — the
  *existing* machinery (`consumeInHouseMilling` → `splitBlend` across declared grain lots) plus the
  already-shipped grain-inspection **auto-seed** (one lot row per grain ingredient).
- **Assembled** = built from separately-prepared components: grain flours milled in **their own
  per-grain runs** (pool-first, mill the shortfall) **plus additives** drawn from lots. Assembled at
  the `blender_blend_mix` step. This is `productType:'blend'` + `blendRecipe`.

**Selections for the products in question:**

| Product | Shape | Why |
|---|---|---|
| **Multigrain** | **Milled** | Grains milled together in one pass; deducts constituent grain raws. Needs only its `grainRecipe` defined in-app — works with shipped auto-seed + existing consumption. |
| **Chilla Mix** | **Assembled** | Grains (per-grain runs) + additives (cumin, chilli, salt…). |
| **Thalipeeth** | **Assembled** | Multi-grain + spices. |
| **Pancakes** | **Assembled** | Grains + cocoa/sugar/baking soda. |
| **2× Protein Atta** | **Assembled** | Wheat flour + yeast protein additive. |

So the composite/grain-routing work in §3.1–3.3 targets **Assembled** products. **Milled** products
(incl. multigrain) need no new code — just their recipe configured (§Phase 3, Tahsin in-app).

> **UI validation:** a **Milled** recipe rejects additive-category components; an **Assembled** recipe
> allows both (typed grain vs additive).

### 3.1 Recipe representation (Assembled products)
An Assembled product is `productType:'blend'` with `blendRecipe[]`, extending the `kind` enum in
`models/ProductConfig.ts:28-36`:

- `kind:'grain'` — **new.** `ref` = grain variety (productKey / rawMaterial varietyKey). Milled to
  order: draw the variety's intermediate flour pool first, provision a milling-only job for the
  shortfall. Consumption of the drawn flour is the existing intermediate draw.
- `kind:'additive'` — `ref` = additive `rawMaterialId`. Drawn FEFO from its lots (now classified
  intermediate). Operator can declare the exact lot at the mix step (already shipped).
- `kind:'intermediate'` — retained for back-compat (draw pool, no provisioning).

`fraction` = share of output kg (Σ ≈ 1.0), unchanged.

### 3.2 Workflow
Composites run the existing `blendWorkflow` (`workflows/flour.ts:142-149`) — `blender_blend_mix`
(no milling/sieving task on the composite) → moisture gate → pack. Selected at
`taskEngine.ts:71-73` by `productType==='blend'`. **No new workflow template needed.**

### 3.3 Grain routing (the core new behaviour)
Extend `services/provisionMilling.ts:11-44` (`provisionBlendComponents`), which today only
provisions `kind:'intermediate'` and already implements "draw pool first, mill shortfall"
(`:27-30`):
- Add a `kind:'grain'` branch using the same shortfall math.
- **Consolidation:** each grain component provisions a `millingOnly` job for its variety; the
  existing completion-time merged-run machinery already pools **same-`grainVariety`** jobs onto one
  run card and apportions milled kg pro-rata (`taskEngine.ts:590-667`). So "add to the Jowar run"
  is satisfied by the run-card consolidation — **provided we relax the current dedupe**
  (`provisionMilling.ts:31-33`) which *skips* creating a second same-variety milling job. See Open
  Decision D1.

### 3.4 Additives → intermediate-goods inventory (D2: move fully to intermediate intake)
Additives move **fully** into the intermediate-goods flow — receiving, stock, display, valuation —
not just a display reclassification. The underlying lot storage (`GrainLot` +
`RawMaterialLedger`) can be reused so `drawAdditiveFefo` (`rawConsumption.ts:248-268`) and blend
availability (`availability.ts:283-285`) keep working, but everything user-facing routes through
intermediate:
- **Receiving:** additives are received via the **intermediate intake flow**
  (`routes/intermediateMaterials.ts`, `intake/IntermediateIntakePage.tsx`) — the non-grain path that
  already exists — not the raw inwarding / raw vendor-invoice path.
- **Display:** filter `category:'additive'` **out** of the Raw Materials stock query
  (`routes/rawMaterials.ts:23-41`); show additives on the intermediate materials stock view.
- **Valuation:** re-bucket additives `raw`→`intermediate` in `services/inventoryValuation.ts:49-78`
  (implement the currently-stubbed `intermediate` bucket).
- **CSV exports & any raw-materials pickers** (PO builder, etc.): additives no longer appear under raw.

### 3.5 Drums → kg (app-wide)
`subLotKg()` (`services/subLotKg.ts:3-7`) already returns stored `kg` when present; drums are a
fallback. Regular flour milling is already kg-native (`hopperLoads.kg`). So:
- **Backfill** every legacy `SubLot` with `kg = drumCount × kgPerDrum` before removing the factor.
- Make `ProductConfig.kgPerDrum` optional (drop `required:true` at `models/ProductConfig.ts:7`);
  remove the three `$setOnInsert:{kgPerDrum ?? 0}` crutches and the `=70` stub
  (`skuDetermination.ts:172`).
- **Rewrite `BlendRunForm.tsx` to kg entry** (it currently posts `drumCount` and 400s against the
  kg-only `/sublots` route — already broken). Mirror `SieveRunForm.tsx` which is kg-native.
- Fix drum-only readers: `LogChokerForm.tsx:20`, `TracePage.tsx:263` (show kg), `tracePdf.ts:117`
  (kg-first already).
- Remove `lotSizeDrums` outright (**no kg-default replacement** — decided) incl. `LotSizeEditor.tsx`
  + `POST /:productKey/lot-size` route; drop kg/drum inputs & copy from `ProductConfigPage.tsx`;
  clean UI strings (QCGate1, traceLabels, StockAdjustment/Flag comments, `Organization.drumVolumeLitres`
  if confirmed unused).

## 4. Phases

**Phase 0 — Drums→kg foundation** (prerequisite; low risk)
- Backfill migration `SubLot.kg`; make `kgPerDrum` optional; rewrite `BlendRunForm` to kg; fix
  drum readers; strip `lotSizeDrums`/drum UI. Ship + verify independently.

**Phase 1 — Recipe model + grain routing**
- Add `kind:'grain'` to `blendRecipe`; extend `provisionMilling` grain branch (pool-first
  shortfall) + relax dedupe (D1); make composites select `blendWorkflow`.
- TDD: composite with grains → creates/joins per-variety milling-only jobs for the shortfall only;
  additives drawn at mix.

**Phase 2 — Additives raw→intermediate**
- Migration: re-tag 9 materials to `category:'additive'`; move additive display/valuation to
  intermediate; update raw stock query + intermediate view + valuation bucket + CSV exports.
- TDD: additive stock no longer on raw page, appears on intermediate; valuation buckets correctly;
  draws still succeed.

**Phase 3 — Config UI + live-data migration**
- **Config editor** (`ProductConfigPage.tsx`): relabel the choice **"Milled / Assembled"**; for
  Assembled, the recipe editor gets a per-component **grain vs additive** kind selector; enforce the
  §3.0 validation (Milled rejects additive components).
- **Assembled configs** (Pancakes ×3, Chilla, Thalipeeth, 2× Protein): set `productType:'blend'` +
  `blendRecipe` with each component typed grain/additive per the confirmed classification. For
  chilla, fix the `grainVariety`↔`productKey` naming ("Chilla Mix" vs "Sp_Moong_Chilla").
- **Multigrain (Milled):** Tahsin defines its grain-only `grainRecipe` in-app; no blend path. Once
  set, the shipped auto-seed + existing `consumeInHouseMilling` handle it — no code.
- **Live pending jobs (delete+recreate, D3):** drop MG-1 (recreate as Milled multigrain once its
  recipe exists) and CH-2 (recreate as Assembled chilla, off `repack`).

## 5. Decisions (resolved with Tahsin)

- **D1 — Grain-run consolidation:** ✅ **(b)** a separate `millingOnly` job per composite-grain,
  pooled on the run card by `grainVariety` at completion (existing merged-run machinery). Relax the
  `provisionMilling.ts:31-33` dedupe from skip→allow.
- **D2 — Additive inventory:** ✅ **move additives FULLY to the intermediate intake flow**
  (receiving + stock + display + valuation), per §3.4 — not just a display reclassification.
- **D3 — Live-job migration:** ✅ **delete + recreate** the 2 pending jobs (MG-1, CH-2).
- **Config label:** ✅ rename the choice to **"Milled / Assembled"** (§3.0).
- **Multigrain:** ✅ **Milled** (milled together, deducts constituent grain raws) — needs only its
  `grainRecipe` defined in-app; no blend/assembled path.

## 6. Test strategy
- Backend TDD per phase (mongodb-memory-server), targeted suites: `test-blend-consume`,
  `test-provision-blend`, `test-raw-consumption*`, `test-stock`, `test-inventory-valuation`, plus new
  composite provisioning + additive-reclassification tests. Scale the full-suite gate to phase size.
- Frontend: `npm run build`; hand off browser verification (no headless browser here).
- Prod migrations: dry-run counts first, scope by `orgId`, explicit id lists, one-org (`millstory-bangalore`).

## 7. Risks
- **Data loss** if `kgPerDrum` removed before `SubLot.kg` backfill → Phase 0 backfill is mandatory
  and verified first.
- **Mis-tag → mis-mill:** a grain left tagged additive (or vice-versa) mills the wrong thing or
  skips milling — the Phase 2 re-tag list is the guardrail; verify post-migration counts.
- **Merged-run apportionment** already pro-rata by qty — confirm composite grain jobs apportion
  sensibly when pooled with standalone flour jobs of the same variety.
- **Availability/valuation** repointing for additives — keep storage stable to avoid touching the
  draw path.
