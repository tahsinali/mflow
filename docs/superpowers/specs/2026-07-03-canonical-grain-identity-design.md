# Canonical grain identity: remove `varietyKey`, make `rawMaterialId` the sole link

**Date:** 2026-07-03
**Status:** Design — awaiting review
**Owner:** Tahsin Ali

## Motivation

A Sharbati grain-inspection cart was offering every open lot (sugar, jowar, turmeric…) instead of only
Sharbati lots. Root cause was not the inspection code — it was that the system resolves *"which grain
does this product use?"* two different ways:

- **Explicit:** `ProductConfig.rawMaterialId` (an ObjectId FK) → the exact `RawMaterial`.
- **Implicit:** find the `RawMaterial` whose `varietyKey` **string-equals** the product's key
  (`productKey` / `job.grainVariety`).

Consumption trusts the FK, so it stayed correct. But several other subsystems use the implicit string
match, which breaks whenever the two strings diverge — as they did for wheat, where the grain was keyed
`"Wheat"` while the product key is `"sharbati"`. The dropdown then hit its "never block" fallback and
showed everything.

The data has since been cleaned (grain keys are unique again and happen to match their product keys), so
the acute bug is gone. This spec removes the *structural* fragility so correctness never again depends on
two hand-typed strings staying in sync.

## Principle

One identity, one link, one label — no overloaded strings:

- **`RawMaterial._id` (referenced as `rawMaterialId`) is the sole identity of a grain/material, and the
  sole product→material link.** Everything that means "which material" keys off this.
- **`RawMaterial.name` is the sole human label.**
- **`varietyKey` is removed.** Every current use is either a join that should be an FK, a cosmetic
  duplicate of `name`, or a convenience with a human-review backstop. None is canonical.

## Audit: every `varietyKey` use and its replacement

| Site | Current use | Replacement |
|---|---|---|
| `GrainInspectionForm.tsx`, `IncomingRibbon.tsx` | dropdown scopes lots by `varietyKey === job.grainVariety` | scope by the job's resolved `rawMaterialId`(s) via `resolveMapping()` |
| `services/availability.ts:112` (repack fill gate) | `RawMaterial.findOne({ varietyKey: job.grainVariety })` | resolve material by FK (see Repack below) |
| `services/availability.ts:210` (projectedShort) | demand dict keyed by `productKey`, read by `m.varietyKey` | key demand + lookup by `rawMaterialId` |
| `services/rawConsumption.ts:80–96` | advisory cross-check `lotVarietyKey !== expectedVariety` | compare `lot.rawMaterialId` to the config's resolved material id |
| `routes/productConfig.ts:24–31` (`/unmatched`) | product is "matched" if some material's `varietyKey === productKey` | product is matched iff it has `rawMaterialId` or `grainRecipe` |
| `catalog/SkuCatalogPage.tsx` + repack resolution | repack SKU's `grainVariety` = a bulk material's `varietyKey` | repack SKU carries `rawMaterialId` (see Repack below) |
| dropdown/list display `Name (varietyKey)` (ProductConfig, Intermediate intake, Raw stock, Vendor invoice review) | cosmetic parenthetical | show `name` only |
| `services/shortId.ts` `varietyCode(varietyKey)` → lot prefix | `GRN-`**`WH`**`-004` | derive the short code from `name` (see Lot IDs) |
| `services/rawMaterialDetermination.ts`, `routes/vendorInvoices.ts` | invoice line → material match/upsert keyed by `varietyKey` | match on normalized `name`; resolve to `_id` (see Invoice matching) |
| `RawMaterialsConfigPage.tsx` `VarietyKeyPicker` / `normalizeKey` / uniqueness guard | UI to author `varietyKey` | delete this UI |
| `models/RawMaterial.ts` field + index; `routes/rawMaterials.ts` create/update/`/lots` | the field itself | drop field, index, validation, and `/lots` projection |

## Three replacements that need real (small) design, not just deletion

### 1. Repack / outsourced SKUs → `rawMaterialId` on the SKU

Today a repack SKU's bulk material is found by `RawMaterial.findOne({ varietyKey: job.grainVariety })`.
`ClientSkuMapping.grainVariety` is overloaded: for in-house milled SKUs it's a `productKey`; for repack
SKUs it's a material's `varietyKey`.

**Decision:** add `rawMaterialId?: ObjectId` to `ClientSkuMapping`. For repack/outsourced SKUs it points
directly at the bulk material. `grainVariety` stays as the (optional) product/label key but is no longer
a resolution key. The availability fill gate and the flow-through draw resolve the material from the SKU's
`rawMaterialId` (already stamped onto the job at creation).

- SKU catalog UI: the repack "bulk material" picker selects a material (stores `_id`), instead of picking
  a `varietyKey` string from the non-grain list.
- Backfill: set `rawMaterialId` on existing repack SKUs by matching their current `grainVariety` string to
  the material's `varietyKey` — this match must run **while `varietyKey` still exists**, i.e. before the
  `varietyKey` drop (step 4). `grainVariety` itself is never dropped; the SKU keeps it as a label and
  merely gains the `rawMaterialId` FK (one-shot migration script).

### 2. Lot-ID short code → derived from `name`

`assignLotId()` builds `GRN-<code>-<seq>` where `<code>` came from `varietyCode(varietyKey)`. Replace the
input with `name` (first alphanumerics, upper-cased). Notes:
- Existing lot IDs are frozen strings and are unaffected.
- The code is cosmetic — a lot is always paired with `rawMaterialId`, so two materials sharing a prefix is
  harmless (they just share the `GRN-WH-*` sequence namespace). No uniqueness requirement on the prefix.

### 3. Invoice matching → normalized `name`

Vendor-invoice ingestion proposes a material and upserts it. Replace the `varietyKey` match/upsert key
with a **normalized `name`** (lowercase, collapse whitespace, sort tokens) resolving to an existing `_id`.
This is backed by the existing human review step (`VendorInvoiceReviewPage`), so a near-miss is corrected
by a person, not silently merged. The LLM prompt drops `varietyKey` and returns `{name, category}`.

## Migration / sequencing

The field cannot be dropped until every reader is converted. Sequence:

1. **Add + backfill** `ClientSkuMapping.rawMaterialId` (repack SKUs) via migration script; add the SKU
   catalog material picker.
2. **Reroute all resolution** (dropdown, availability ×2, cross-check, `/unmatched`) through
   `rawMaterialId` / `resolveMapping()`.
3. **Swap lot-ID + invoice matching** onto `name`.
4. **Drop** `RawMaterial.varietyKey` (field, index, validation, `/lots` projection), delete the
   `VarietyKeyPicker` UI and cosmetic parentheticals. Run tsc/build + suite green.

Each step is independently shippable; the field drop (4) is the last and only irreversible one.

## Onboarding guardrail (recurrence prevention)

Because the whole class of bug is "a product went live half-linked," add one hard gate:

- A product config cannot be marked usable / a milled job cannot be created for a `productKey` that has
  **no** `rawMaterialId` and **no** `grainRecipe`. Surface it on the Product Config page (the `/unmatched`
  signal becomes an actionable block, not a silent advisory).

## Testing

- **Unit:** `resolveMapping()` already covered; add tests that the inspection scope and availability gate
  return the config's material for direct, blend, and repack mappings, and empty (not "all") when a product
  is unmapped.
- **Contract:** grain-inspection `/lots`-for-job returns only the job's material lots; `/unmatched` blocks
  an unmapped product.
- **Migration:** assert every existing repack SKU gets a `rawMaterialId` and no repack SKU is left
  unresolved after the field drop.
- **Regression:** a Sharbati job offers only Sharbati lots; an unmapped product offers none (never all).

## Out of scope

- Renaming `ClientSkuMapping.grainVariety` / `ProductionJob.grainVariety` (they remain the product key /
  label; only their use as a *material resolver* is removed).
- Any change to how `ProductConfig.productKey` is chosen.

## Alternative considered (rejected)

**Demote, don't remove:** keep `varietyKey` as a display-only label, just stop joining on it. Lower cost
(no invoice/lot-ID/repack rework), but leaves a non-canonical field that will re-accumulate meaning and
bite later — which is the exact failure mode this work exists to end. Rejected per the "canonical only"
goal; recorded here in case the repack/invoice cost changes the calculus at plan time.
