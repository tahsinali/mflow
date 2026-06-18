# Auto-create Product Config on PO SKU confirm

**Date:** 2026-06-18
**Status:** Approved (design)

## Problem

`ProductConfig` is the source of truth for a grain variety: its `kgPerDrum` (drum
fill weight, required for drum/scheduling math), `psdSpec`, `lotSizeDrums`, and its
`shortName` — which is exactly what populates the "Grain variety" dropdown on the
Create-Job page and the floor feed.

Today a brand-new variety arriving on a purchase order does **not** create a config.
`determineLine()` (PO ingestion) resolves the variety via Claude, upserts a *pending*
`ClientSkuMapping`, and emits a `needs_product_config` flag when a new in-house
variety has no `ProductConfig` — but it only *flags*. An admin must hand-create the
config before in-house jobs for that variety schedule correctly. New varieties never
self-populate the catalog/dropdown.

## Goal

When a PO references an unknown in-house grain variety, materialize a `ProductConfig`
stub automatically so ingestion never stalls and the variety appears in the catalog —
**without** silently trusting fabricated drum weights.

## Decisions (settled)

- **Trigger: confirm time, not ingestion time.** The variety string is LLM-proposed
  and unverified until a human confirms the SKU mapping (Claude can return
  `"sharbatti"`, `"ragi-flour"`, or a hallucinated name). Creating at confirm time is
  the only point where the variety is trustworthy, and confirm always precedes job
  creation, so the config exists by the time scheduling needs it.
- **Stub is functional but marked unverified.** It schedules and shows in the dropdown,
  but its `kgPerDrum` (70) and derived `shortName` are guesses, so it carries
  `needsReview: true` until an admin saves real values.
- **The `needs_product_config` flag stays open** as the real-time nudge; its meaning
  shifts from "create this config" to "verify the auto-created stub."
- **UI surface is minimal:** a "Needs review" indicator on the admin Product Config
  page only. The flag is the alert; the config page is where the fix happens. No badges
  on floor cards / stock views (operators can't act on them).

## Behavior

On SKU-mapping **confirm**, if the confirmed line is:

- `productionMode === 'in_house'`, **and**
- `grainVariety` is non-null, **and**
- no `ProductConfig` exists for `(orgId, grainVariety)`

then create a stub config for that variety. Outsourced/repack lines and null varieties
are skipped — this reuses the existing `needsProductConfig(orgId, grainVariety, mode)`
predicate. Idempotent: a second line or later PO with the same variety finds the
existing config and does nothing.

If a confirm **corrects** the variety to one that already has a config (e.g.
`"sharbatti"` → `"sharbati"`), `needsProductConfig` returns false and no stub is created.

## The stub

| Field          | Value                                              |
| -------------- | -------------------------------------------------- |
| `orgId`        | confirming org                                     |
| `productKey`   | confirmed `grainVariety`                           |
| `kgPerDrum`    | `70` (placeholder — same default as the catalog)   |
| `shortName`    | title-cased variety key (`"mp-wheat"` → `"Mp Wheat"`) |
| `psdSpec`      | `PSD_DEFAULT_SPEC` (model default)                 |
| `lotSizeDrums` | `2` (model default)                                |
| `updatedBy`    | confirming user uid                                |
| `needsReview`  | **`true`** (new field)                             |

Written with `findOneAndUpdate({orgId, productKey}, {$setOnInsert: {...}}, {upsert})`
for idempotency, followed by a `ConfigAuditLog` entry (`scope: 'product_config'`,
`param: 'created'`, `oldValue: null`, `newValue: 70`, `changedBy: <confirming user>`)
to match the existing audit pattern in the manual config route.

## Lifecycle

1. PO ingestion → `determineLine` emits `needs_product_config` flag (unchanged).
2. Manager confirms the mapping → stub config created with `needsReview: true`; flag
   remains open.
3. Admin opens the Product Config page (prompted by the flag), sees the "Needs review"
   indicator, and saves the real `kgPerDrum` via `POST /product-config/:productKey`.
4. That save sets `needsReview: false`. The manager resolves the open flag via the
   existing flag-resolution action (unchanged).

## Code shape

- **Model** (`backend/src/models/ProductConfig.ts`): add
  `needsReview: { type: Boolean, default: false }`.
- **Helper** (`backend/src/services/skuDetermination.ts`): new
  `ensureProductConfig(orgId, grainVariety, mode, byUid)` next to `needsProductConfig`.
  No-ops unless `needsProductConfig` is true; otherwise creates the stub + audit log.
  **Implementation note:** uses `ProductConfig.create()` guarded by a `code === 11000`
  (duplicate-key) catch rather than an `$setOnInsert` upsert. The `.create()` path gives
  a clean "did I just create it?" signal so the `created` audit entry is written exactly
  once; an upsert would log a spurious `created` entry on every re-confirm. The unique
  `(orgId, productKey)` index + the 11000 catch handle the concurrent-confirm race.
  Also export a pure `deriveShortName(variety: string): string` helper (hyphenated key
  → title case) so the derivation is unit-testable.
- **Confirm paths** — call `ensureProductConfig` after the mapping is set to
  `confirmed`:
  - `backend/src/routes/skuCatalog.ts` — `POST /:id/confirm`
  - `backend/src/routes/po.ts` — `PATCH /:id/line/:idx`
- **Verified-clear** (`backend/src/routes/productConfig.ts`): the `POST /:productKey`
  handler (kgPerDrum save) additionally sets `needsReview: false`.
- **API** (`backend/src/routes/productConfig.ts`): `GET /` includes `needsReview`.

## UI (minimal)

- Admin Product Config page renders a "Needs review" indicator on rows where
  `needsReview === true`. The existing save action clears it. No other UI changes.

## Testing

- **`deriveShortName`** (pure): `"mp-wheat"` → `"Mp Wheat"`, `"ragi"` → `"Ragi"`,
  `"foxtail-millet"` → `"Foxtail Millet"`.
- **Decision logic**: `ensureProductConfig` no-ops for `outsourced`, `repack`, and
  null variety; no-ops (idempotent) when a config already exists; creates exactly one
  stub with `needsReview: true` for a new in-house variety.

## Out of scope

- Auto-resolving the `needs_product_config` flag (stays a manual manager action).
- Backfilling configs for varieties already on historical POs.
- Badges anywhere besides the admin Product Config page.
- Per-grain default drum weights (single 70 placeholder; admin tunes).
