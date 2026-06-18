# Product Config Auto-create Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a manager confirms a PO SKU mapping for a new in-house grain variety, auto-create a `ProductConfig` stub (marked `needsReview`) so jobs schedule and the variety appears in the catalog, without trusting fabricated drum weights.

**Architecture:** A single `ensureProductConfig` service helper (next to the existing `needsProductConfig` predicate) creates an idempotent stub config. Both SKU-confirm code paths call it after the mapping is confirmed. The admin Product Config page surfaces a "Needs review" badge that clears when the admin saves a real `kgPerDrum`.

**Tech Stack:** TypeScript, Express, Mongoose (backend); React + Tailwind (frontend). Tests are standalone `ts-node` scripts chained in the backend `test` npm script.

## Global Constraints

- Stub `kgPerDrum` placeholder value: `70` (matches the standardized catalog default).
- `shortName` derivation: hyphenated variety key → title case (`"mp-wheat"` → `"Mp Wheat"`).
- Only `productionMode === 'in_house'` with a non-null `grainVariety` and no existing config gets a stub — reuse the existing `needsProductConfig(orgId, grainVariety, mode)` predicate.
- The `needs_product_config` flag is NOT auto-resolved (stays a manual manager action).
- Backend verify: `cd backend && npx tsc --noEmit`. Frontend verify: `cd frontend && npx tsc -b` (NOT `--noEmit`). Test suite: `cd backend && npm test`.
- ts-node backend is not hot-reloaded; no server restart is needed for these changes since verification is via the test script and tsc, not a running server.

---

### Task 1: `needsReview` field + `deriveShortName` + `ensureProductConfig` helper

**Files:**
- Modify: `backend/src/models/ProductConfig.ts`
- Modify: `backend/src/services/skuDetermination.ts`
- Create: `backend/src/test-product-config-autocreate.ts`
- Modify: `backend/package.json` (append the new test to the `test` script)

**Interfaces:**
- Consumes: `needsProductConfig(orgId: string, grainVariety: string | null, mode: ProductionMode): Promise<boolean>` (already exists in `skuDetermination.ts`); `ProductConfig` model; `ConfigAuditLog` model.
- Produces:
  - `deriveShortName(variety: string): string` — hyphenated key → title case.
  - `ensureProductConfig(orgId: string, grainVariety: string | null, mode: ProductionMode, byUid: string): Promise<any | null>` — returns the created config doc, or `null` if no stub was created (wrong mode / null variety / already exists / lost a create race).

- [ ] **Step 1: Add `needsReview` to the ProductConfig schema**

In `backend/src/models/ProductConfig.ts`, add the field after `lotSizeDrums`:

```typescript
  lotSizeDrums: { type: Number, default: 2 },
  needsReview: { type: Boolean, default: false },   // true on auto-created stubs until an admin saves real kgPerDrum
  updatedBy: { type: String, required: true },
```

- [ ] **Step 2: Write the failing test**

Create `backend/src/test-product-config-autocreate.ts`:

```typescript
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ConfigAuditLog from './models/ConfigAuditLog'
import { deriveShortName, ensureProductConfig } from './services/skuDetermination'

const ORG = 'millstory-bangalore'
const V = 'qa-autocreate-grain'   // synthetic key (no real variety uses it), cleaned up below

async function main() {
  await connectDB()

  // Pure: shortName derivation
  assert.equal(deriveShortName('ragi'), 'Ragi')
  assert.equal(deriveShortName('mp-wheat'), 'Mp Wheat')
  assert.equal(deriveShortName('foxtail-millet'), 'Foxtail Millet')

  // Clean slate
  await ProductConfig.deleteMany({ orgId: ORG, productKey: V })
  await ConfigAuditLog.deleteMany({ orgId: ORG, key: V })

  // No-ops: wrong mode / null variety
  assert.equal(await ensureProductConfig(ORG, V, 'outsourced', 'tester'), null)
  assert.equal(await ensureProductConfig(ORG, V, 'repack', 'tester'), null)
  assert.equal(await ensureProductConfig(ORG, null, 'in_house', 'tester'), null)
  assert.equal(await ProductConfig.countDocuments({ orgId: ORG, productKey: V }), 0)

  // Creates a stub for a new in_house variety
  const created = await ensureProductConfig(ORG, V, 'in_house', 'tester')
  assert.ok(created, 'expected a config to be created')
  const cfg = await ProductConfig.findOne({ orgId: ORG, productKey: V })
  assert.ok(cfg)
  assert.equal(cfg!.get('kgPerDrum'), 70)
  assert.equal(cfg!.get('shortName'), 'Qa Autocreate Grain')
  assert.equal(cfg!.get('needsReview'), true)
  const audit = await ConfigAuditLog.findOne({ orgId: ORG, key: V, param: 'created' })
  assert.ok(audit, 'expected a created audit entry')

  // Idempotent: second call no-ops (config already exists)
  assert.equal(await ensureProductConfig(ORG, V, 'in_house', 'tester'), null)
  assert.equal(await ProductConfig.countDocuments({ orgId: ORG, productKey: V }), 1)

  // Cleanup
  await ProductConfig.deleteMany({ orgId: ORG, productKey: V })
  await ConfigAuditLog.deleteMany({ orgId: ORG, key: V })

  console.log('test-product-config-autocreate: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd backend && npx ts-node src/test-product-config-autocreate.ts`
Expected: FAIL — `deriveShortName`/`ensureProductConfig` are not exported (compile error: "has no exported member 'deriveShortName'").

- [ ] **Step 4: Implement `deriveShortName` and `ensureProductConfig`**

In `backend/src/services/skuDetermination.ts`, add `import ConfigAuditLog from '../models/ConfigAuditLog'` near the other model imports, then append these exports at the end of the file (after `determineLine`):

```typescript
// "mp-wheat" -> "Mp Wheat". Rough auto-name for a stub config; an admin refines it on review.
export function deriveShortName(variety: string): string {
  return variety.split('-').map(w => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ')
}

// Auto-create a stub ProductConfig for a newly-confirmed in-house variety so jobs schedule and the
// variety shows in the catalog. Marked needsReview until an admin saves the real kg/drum. Idempotent;
// returns the created doc, or null when nothing was created (wrong mode / null variety / already exists).
export async function ensureProductConfig(
  orgId: string, grainVariety: string | null, mode: ProductionMode, byUid: string,
): Promise<any | null> {
  if (!(await needsProductConfig(orgId, grainVariety, mode))) return null
  if (!grainVariety) return null   // guaranteed by needsProductConfig, narrows the type
  try {
    const cfg = await ProductConfig.create({
      orgId, productKey: grainVariety, kgPerDrum: 70,
      shortName: deriveShortName(grainVariety), needsReview: true, updatedBy: byUid,
    })
    await ConfigAuditLog.create({
      orgId, scope: 'product_config', key: grainVariety, param: 'created',
      oldValue: null, newValue: 70, changedBy: byUid,
    })
    return cfg
  } catch (e: any) {
    if (e?.code === 11000) return null   // unique (orgId, productKey) race — another path created it
    throw e
  }
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd backend && npx ts-node src/test-product-config-autocreate.ts`
Expected: PASS — prints `test-product-config-autocreate: PASS`.

- [ ] **Step 6: Wire the test into `npm test`**

In `backend/package.json`, append to the end of the `test` script value:

```
 && ts-node src/test-product-config-autocreate.ts
```

So it becomes `... && ts-node src/test-materials.ts && ts-node src/test-product-config-autocreate.ts`.

- [ ] **Step 7: Run the full suite and typecheck**

Run: `cd backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all 9 test scripts pass (the 8 existing + the new one).

- [ ] **Step 8: Commit**

```bash
git add backend/src/models/ProductConfig.ts backend/src/services/skuDetermination.ts backend/src/test-product-config-autocreate.ts backend/package.json
git commit -m "feat(product-config): ensureProductConfig stub helper + needsReview field

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: Call `ensureProductConfig` from both confirm paths; clear `needsReview` on real save

**Files:**
- Modify: `backend/src/routes/skuCatalog.ts` (the `POST /:id/confirm` handler)
- Modify: `backend/src/routes/po.ts` (the `PATCH /:id/line/:idx` handler)
- Modify: `backend/src/routes/productConfig.ts` (the `POST /:productKey` handler)

**Interfaces:**
- Consumes: `ensureProductConfig(orgId, grainVariety, mode, byUid)` from Task 1.
- Produces: no new exports — wires the helper into the two confirm routes and clears `needsReview` on the kgPerDrum save.

- [ ] **Step 1: Wire into the skuCatalog confirm route**

In `backend/src/routes/skuCatalog.ts`, update the import line and the confirm handler.

Change the import:

```typescript
import ClientSkuMapping from '../models/ClientSkuMapping'
import { ensureProductConfig } from '../services/skuDetermination'
import { requireAuth } from '../middleware/auth'
```

In the `POST /:id/confirm` handler, after the `if (!m) return res.status(404)...` line and before `res.json(m)`, add:

```typescript
  if (!m) return res.status(404).json({ error: 'not_found' })
  await ensureProductConfig(res.locals.orgId, m.get('grainVariety'), m.get('productionMode'), res.locals.uid)
  res.json(m)
```

- [ ] **Step 2: Wire into the po line-patch route**

In `backend/src/routes/po.ts`, change the existing `determineLine` import to also pull in the helper:

```typescript
import { determineLine, ensureProductConfig } from '../services/skuDetermination'
```

In the `PATCH /:id/line/:idx` handler, inside the existing `if (line.mappingId) { ... }` block, after the `ClientSkuMapping.findOneAndUpdate(...)` call that sets `status: 'confirmed'` completes, add the helper call (still inside that `if` block, before `res.json(draft)`):

```typescript
      )
      await ensureProductConfig(res.locals.orgId, line.grainVariety, line.productionMode, res.locals.uid)
    }
    res.json(draft)
```

- [ ] **Step 3: Clear `needsReview` when an admin saves the real kgPerDrum**

In `backend/src/routes/productConfig.ts`, in the `POST /:productKey` handler, change the update to also clear `needsReview`:

```typescript
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { kgPerDrum, needsReview: false, updatedBy: res.locals.uid } },
      { upsert: true }
    )
```

- [ ] **Step 4: Typecheck and run the suite**

Run: `cd backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all 9 test scripts pass. (The confirm-route wiring is glue exercised end-to-end via the browser by the maintainer; the helper itself is covered by Task 1's test.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/skuCatalog.ts backend/src/routes/po.ts backend/src/routes/productConfig.ts
git commit -m "feat(po): auto-create ProductConfig stub on SKU confirm; clear needsReview on kg save

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: "Needs review" badge on the admin Product Config page

**Files:**
- Modify: `frontend/src/config/ProductConfigPage.tsx`

**Interfaces:**
- Consumes: `GET /product-config` response (already returns full docs, so `needsReview` is present without an API change).
- Produces: no new exports — UI-only change.

- [ ] **Step 1: Add `needsReview` to the `Cfg` interface**

In `frontend/src/config/ProductConfigPage.tsx`, extend the `Cfg` interface (line 8):

```typescript
interface Cfg { _id: string; productKey: string; kgPerDrum: number; updatedBy: string; psdSpec?: PsdSpec; lotSizeDrums?: number; needsReview?: boolean }
```

- [ ] **Step 2: Render the badge in the configured-products list**

In the `configs.map(...)` row, change the product-key line (line 60) to show a badge when `needsReview` is set:

```tsx
              <span>
                {c.productKey} · <b>{c.kgPerDrum} kg/drum</b>
                {c.needsReview && (
                  <span className="ml-2 inline-block rounded bg-amber-100 text-amber-800 text-[10px] font-medium px-1.5 py-0.5 align-middle">
                    Needs review
                  </span>
                )}
              </span>
```

- [ ] **Step 3: Typecheck the frontend**

Run: `cd frontend && npx tsc -b`
Expected: clean build, no errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/config/ProductConfigPage.tsx
git commit -m "feat(config-ui): show Needs review badge for auto-created product configs

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Notes for the maintainer (manual verification)

Tahsin tests confirm flows in-browser himself. After Task 2, a good end-to-end check:

1. Ingest a PO whose line resolves to a brand-new in-house variety (one with no existing `ProductConfig`).
2. Confirm that line (via the SKU catalog confirm, or by editing the line in PO review).
3. Verify a new config appears on the Product Config page with `70 kg/drum`, a title-cased name, and the **Needs review** badge.
4. Save a real kg/drum on that config → the badge disappears; the open `needs_product_config` flag remains until manually resolved.
