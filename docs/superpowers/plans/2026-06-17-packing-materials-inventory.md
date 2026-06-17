# Packing Materials Inventory & Procurement — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a closed packing-materials procurement loop — track on-hand, alert when low, raise a vendor PO as a PDF, receive goods, and make them available to packing.

**Architecture:** PM is its own backend module, separate from flour stock. On-hand is computed from a single append-only signed `MaterialLedger` (no stored balance). Pure logic lives in `src/services/materials.ts` (tested via `src/test-materials.ts` assertions); routes in `src/routes/materials.ts` wire DB + service; React pages under `/materials*`. Alerts reuse the existing `SystemFlag` primitive; the planned-demand projection reuses `walkProjection` from `services/stock.ts`.

**Tech Stack:** Express 5 + TypeScript + Mongoose; React 19 + Vite + Tailwind v4; Firebase Auth claims for role gating; `pdfkit` (new) for PO PDFs.

## Global Constraints

- `orgId` always from `res.locals.orgId`; `createdBy`/`uid` always from `res.locals.uid` — NEVER from `req.body`.
- Explicit field allowlists on all `Model.create()` — no `...req.body` spreads.
- Role check inside every route handler (`if (!ROLES.includes(res.locals.role)) return res.status(403)...`).
- Opaque error codes to client (`materials_*`); details logged server-side only.
- Firebase Admin v14 modular imports only; Mongoose models `export default mongoose.model(...)`.
- Backend verify: `cd backend && npx tsc --noEmit`. Frontend verify: `cd frontend && npx tsc -b`. Tests: `cd backend && npm test`.
- New test scripts MUST be appended to the `test` script chain in `backend/package.json`.
- Tailwind v4 only (`@import "tailwindcss"`, no v3 config).
- PM purchasing/receiving gated by role `inventory_manager`; PO approval additionally allows `plant_manager`. Forward-compatible with future multi-role.
- Spec: `docs/superpowers/specs/2026-06-17-packing-materials-inventory-design.md`.

---

## Phase 1 — Catalog, vendors, ledger, on-hand, config UI

### Task 1: On-hand & status pure logic (`services/materials.ts`)

**Files:**
- Create: `backend/src/services/materials.ts`
- Test: `backend/src/test-materials.ts`
- Modify: `backend/package.json` (append to `test` chain)

**Interfaces:**
- Produces:
  - `type LedgerDelta = { materialId: string; delta: number }`
  - `computeOnHand(deltas: LedgerDelta[]): Record<string, number>`
  - `type StockStatus = 'ok' | 'amber' | 'red' | 'out'`
  - `evaluateStatus(onHand: number, amber: number, red: number): StockStatus`
  - `severityForStatus(s: StockStatus): 'info' | 'warning' | 'critical' | null`

- [ ] **Step 1: Write the failing test** — create `backend/src/test-materials.ts`:

```typescript
import assert from 'assert'
import { computeOnHand, evaluateStatus, severityForStatus } from './services/materials'

// computeOnHand: sum signed deltas per material.
const oh = computeOnHand([
  { materialId: 'a', delta: 1000 },   // receipt
  { materialId: 'a', delta: -200 },   // consumption
  { materialId: 'a', delta: -5 },     // misprint
  { materialId: 'b', delta: 50 },
])
assert.equal(oh.a, 795)
assert.equal(oh.b, 50)

// evaluateStatus: out at/below 0, then red, then amber, else ok.
assert.equal(evaluateStatus(0, 100, 30), 'out')
assert.equal(evaluateStatus(-3, 100, 30), 'out')
assert.equal(evaluateStatus(30, 100, 30), 'red')   // <= red
assert.equal(evaluateStatus(80, 100, 30), 'amber') // <= amber
assert.equal(evaluateStatus(120, 100, 30), 'ok')

// severityForStatus: amber=info, red=warning, out=critical, ok=null.
assert.equal(severityForStatus('amber'), 'info')
assert.equal(severityForStatus('red'), 'warning')
assert.equal(severityForStatus('out'), 'critical')
assert.equal(severityForStatus('ok'), null)

console.log('✓ materials pure-function assertions passed')
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: FAIL — `Cannot find module './services/materials'`.

- [ ] **Step 3: Write minimal implementation** — create `backend/src/services/materials.ts`:

```typescript
export type LedgerDelta = { materialId: string; delta: number }
export type StockStatus = 'ok' | 'amber' | 'red' | 'out'

// On-hand per material = sum of signed ledger deltas. Single source of truth.
export function computeOnHand(deltas: LedgerDelta[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.materialId] = (out[d.materialId] ?? 0) + d.delta
  return out
}

// out at/below 0; red when <= redThreshold; amber when <= amberThreshold; else ok.
export function evaluateStatus(onHand: number, amber: number, red: number): StockStatus {
  if (onHand <= 0) return 'out'
  if (onHand <= red) return 'red'
  if (onHand <= amber) return 'amber'
  return 'ok'
}

export function severityForStatus(s: StockStatus): 'info' | 'warning' | 'critical' | null {
  if (s === 'amber') return 'info'
  if (s === 'red') return 'warning'
  if (s === 'out') return 'critical'
  return null
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: `✓ materials pure-function assertions passed`.

- [ ] **Step 5: Append to the test chain** — in `backend/package.json`, change the `test` script to add ` && ts-node src/test-materials.ts` at the end of the chain.

- [ ] **Step 6: Run full suite + tsc**

Run: `cd backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all suites including the new one pass.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials.ts backend/package.json
git commit -m "feat(materials): on-hand + threshold-status pure logic"
```

### Task 2: Models — PackingMaterial, Vendor, MaterialLedger, MaterialBom

**Files:**
- Create: `backend/src/models/PackingMaterial.ts`, `backend/src/models/Vendor.ts`, `backend/src/models/MaterialLedger.ts`, `backend/src/models/MaterialBom.ts`

**Interfaces:**
- Produces: four Mongoose models (default exports) consumed by routes in Tasks 3, 6, 9, 12, 15, 17.

- [ ] **Step 1: Create `PackingMaterial.ts`**

```typescript
import mongoose from 'mongoose'

// One stock-keeping packing material (pouch/label/consumable). On-hand is derived
// from MaterialLedger, not stored here. Config (vendor/thresholds/par) lives on the item.
const PackingMaterialSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  category: { type: String, required: true,
    enum: ['printed_pouch', 'blank_pouch', 'front_label', 'back_label', 'consumable'] },
  name: { type: String, required: true },
  size: { type: String },          // pouches: '500g'|'1kg'|'5kg'
  productSku: { type: String },    // printed_pouch + labels link to a product-SKU
  tracking: { type: String, enum: ['derived', 'manual'], required: true },
  unit: { type: String, default: 'pieces' },
  preferredVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  parLevel: { type: Number, default: 0 },
  amberThreshold: { type: Number, default: 0 },
  redThreshold: { type: Number, default: 0 },
  orderMultiple: { type: Number, default: 1 },
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

PackingMaterialSchema.index({ orgId: 1, active: 1 })
export default mongoose.model('PackingMaterial', PackingMaterialSchema)
```

- [ ] **Step 2: Create `Vendor.ts`**

```typescript
import mongoose from 'mongoose'

const VendorSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  address: { type: String },
  gstin: { type: String },
  contact: { type: String },   // phone/email free text
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('Vendor', VendorSchema)
```

- [ ] **Step 3: Create `MaterialLedger.ts`**

```typescript
import mongoose from 'mongoose'

// Append-only signed movements. On-hand(material) = Σ delta. Never updated/deleted.
const MaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true, index: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/misprint/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'misprint', 'stock_in', 'write_off'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  note: { type: String },
  createdBy: { type: String, required: true },
}, { timestamps: true })

MaterialLedgerSchema.index({ orgId: 1, materialId: 1 })
export default mongoose.model('MaterialLedger', MaterialLedgerSchema)
```

- [ ] **Step 4: Create `MaterialBom.ts`**

```typescript
import mongoose from 'mongoose'

// Default materials a product-SKU consumes. Packer may substitute at pack time;
// actual consumption records what was picked, not these defaults.
const MaterialBomSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productSku: { type: String, required: true },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
    qty: { type: Number, required: true },     // per unit packed
    isDefault: { type: Boolean, default: true },
  }],
  updatedBy: { type: String, required: true },
}, { timestamps: true })

MaterialBomSchema.index({ orgId: 1, productSku: 1 }, { unique: true })
export default mongoose.model('MaterialBom', MaterialBomSchema)
```

- [ ] **Step 5: Verify tsc**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/models/PackingMaterial.ts backend/src/models/Vendor.ts backend/src/models/MaterialLedger.ts backend/src/models/MaterialBom.ts
git commit -m "feat(materials): PackingMaterial, Vendor, MaterialLedger, MaterialBom models"
```

### Task 3: Materials catalog + vendor + on-hand routes

**Files:**
- Create: `backend/src/routes/materials.ts`
- Modify: `backend/src/index.ts` (mount router)

**Interfaces:**
- Consumes: models from Task 2; `computeOnHand`, `evaluateStatus` from Task 1.
- Produces REST: `GET /api/materials` (catalog + on-hand + status), `POST /api/materials`, `PATCH /api/materials/:id`, `GET /api/materials/vendors`, `POST /api/materials/vendors`.

- [ ] **Step 1: Create `backend/src/routes/materials.ts`**

```typescript
import { Router } from 'express'
import PackingMaterial from '../models/PackingMaterial'
import Vendor from '../models/Vendor'
import MaterialLedger from '../models/MaterialLedger'
import { requireAuth } from '../middleware/auth'
import { computeOnHand, evaluateStatus } from '../services/materials'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager', 'packer']

// Catalog with live on-hand + amber/red/out status.
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, deltas] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const onHand = computeOnHand(deltas.map(d => ({ materialId: String(d.materialId), delta: d.delta })))
    const items = materials.map(m => {
      const oh = onHand[String(m._id)] ?? 0
      return { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold, m.redThreshold) }
    })
    res.json({ items })
  } catch (err) {
    console.error('[materials get]', err)
    res.status(400).json({ error: 'materials_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const m = await PackingMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      category: b.category, name: b.name, size: b.size, productSku: b.productSku,
      tracking: b.tracking, unit: b.unit, preferredVendorId: b.preferredVendorId || undefined,
      parLevel: b.parLevel, amberThreshold: b.amberThreshold, redThreshold: b.redThreshold,
      orderMultiple: b.orderMultiple ?? 1,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[materials create]', err)
    res.status(400).json({ error: 'materials_create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const allow: Record<string, unknown> = {}
    for (const k of ['name', 'preferredVendorId', 'parLevel', 'amberThreshold',
      'redThreshold', 'orderMultiple', 'active', 'unit'])
      if (k in b) allow[k] = b[k]
    await PackingMaterial.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId }, allow)
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials patch]', err)
    res.status(400).json({ error: 'materials_update_failed' })
  }
})

router.get('/vendors', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const vendors = await Vendor.find({ orgId: res.locals.orgId, active: true }).lean()
  res.json({ vendors })
})

router.post('/vendors', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body
    const v = await Vendor.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: b.name, address: b.address, gstin: b.gstin, contact: b.contact,
    })
    res.json({ id: v._id })
  } catch (err) {
    console.error('[vendor create]', err)
    res.status(400).json({ error: 'vendor_create_failed' })
  }
})

export default router
```

- [ ] **Step 2: Mount in `backend/src/index.ts`** — add the import near the other route imports and `app.use('/api/materials', materialsRouter)` alongside the existing `app.use('/api/...')` block (after the `pack-tally` line).

```typescript
import materialsRouter from './routes/materials'
// ...
app.use('/api/materials', materialsRouter)
```

- [ ] **Step 3: Verify tsc**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/materials.ts backend/src/index.ts
git commit -m "feat(materials): catalog + vendor + on-hand REST routes"
```

### Task 4: Frontend `/materials` view + `/materials/config` page

**Files:**
- Create: `frontend/src/pages/MaterialsView.tsx`, `frontend/src/pages/MaterialsConfigPage.tsx`
- Modify: `frontend/src/App.tsx` (routes), `frontend/src/pages/SystemAdminPage.tsx` (add links)

**Interfaces:**
- Consumes: `GET /api/materials`, `POST/PATCH /api/materials`, `GET/POST /api/materials/vendors`.

- [ ] **Step 1: Create `MaterialsView.tsx`** — fetch `GET /api/materials`, render a table of `name / category / onHand / unit / status` with a colored status pill (`ok`=gray, `amber`=amber, `red`=red, `out`=red-bold). Follow the fetch/auth-token pattern in `frontend/src/pages/StockView.tsx` (read it first for the `getIdToken()` + `fetch` header pattern and Tailwind classes). Include a "Flag low" button per `manual`-tracking row (wired in Task 9).

- [ ] **Step 2: Create `MaterialsConfigPage.tsx`** — forms to (a) add/edit a `PackingMaterial` (all config fields incl. `parLevel`, `amber/redThreshold`, `orderMultiple`, `preferredVendorId` from a vendor dropdown), and (b) add a `Vendor`. Mirror `frontend/src/pages/ProductConfigPage.tsx` structure.

- [ ] **Step 3: Add routes in `App.tsx`** — alongside the existing routes:

```tsx
<Route path="/materials" element={<ProtectedRoute><MaterialsView /></ProtectedRoute>} />
<Route path="/materials/config" element={<ProtectedRoute><MaterialsConfigPage /></ProtectedRoute>} />
```
(plus the two imports at the top).

- [ ] **Step 4: Add links in `SystemAdminPage.tsx`** — add "Packing Materials" → `/materials` and "Material Config" → `/materials/config` to the existing admin link list (match the existing link markup).

- [ ] **Step 5: Verify frontend tsc**

Run: `cd frontend && npx tsc -b`
Expected: clean.

- [ ] **Step 6: Manual browser check** (Tahsin drives) — log in as plant_manager, open `/materials/config`, add a vendor + a pouch item; open `/materials`, confirm it lists with status `out` (no ledger yet). Then commit.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/pages/MaterialsView.tsx frontend/src/pages/MaterialsConfigPage.tsx frontend/src/App.tsx frontend/src/pages/SystemAdminPage.tsx
git commit -m "feat(materials): /materials catalog view + /materials/config UI"
```

---

## Phase 2 — Consumption from packing

### Task 5: BOM-default + consumption pure logic

**Files:**
- Modify: `backend/src/services/materials.ts`, `backend/src/test-materials.ts`

**Interfaces:**
- Produces:
  - `type BomLine = { materialId: string; qty: number; isDefault: boolean }`
  - `defaultLines(lines: BomLine[]): BomLine[]` — filter `isDefault`.
  - `consumptionDeltas(picked: { materialId: string; qtyPerUnit: number }[], units: number): LedgerDelta[]` — negative deltas = `qtyPerUnit * units`, rounded to integer.

- [ ] **Step 1: Add failing assertions** to `backend/src/test-materials.ts` (before the final `console.log`):

```typescript
import { defaultLines, consumptionDeltas } from './services/materials'

const dl = defaultLines([
  { materialId: 'printed', qty: 1, isDefault: true },
  { materialId: 'blank', qty: 1, isDefault: false },
])
assert.equal(dl.length, 1)
assert.equal(dl[0].materialId, 'printed')

const cd = consumptionDeltas([
  { materialId: 'pouch', qtyPerUnit: 1 },
  { materialId: 'frontlabel', qtyPerUnit: 1 },
], 200)
assert.deepEqual(cd, [
  { materialId: 'pouch', delta: -200 },
  { materialId: 'frontlabel', delta: -200 },
])
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: FAIL — `defaultLines is not a function` / import error.

- [ ] **Step 3: Implement** — append to `backend/src/services/materials.ts`:

```typescript
export type BomLine = { materialId: string; qty: number; isDefault: boolean }

export function defaultLines(lines: BomLine[]): BomLine[] {
  return lines.filter(l => l.isDefault)
}

// Negative ledger deltas for what the packer actually used on `units` packed.
export function consumptionDeltas(
  picked: { materialId: string; qtyPerUnit: number }[], units: number,
): LedgerDelta[] {
  return picked.map(p => ({ materialId: p.materialId, delta: -Math.round(p.qtyPerUnit * units) }))
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: `✓ materials pure-function assertions passed`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials.ts
git commit -m "feat(materials): BOM-default + consumption-delta pure logic"
```

### Task 6: PackTally material capture + misprint scrap route

**Files:**
- Modify: `backend/src/models/PackTally.ts` (add `materialsUsed`), `backend/src/routes/packTally.ts` (write consumption ledger on fill/seal entry)
- Modify: `backend/src/routes/materials.ts` (add `POST /api/materials/scrap`)

**Interfaces:**
- Consumes: `consumptionDeltas` (Task 5), `MaterialLedger` (Task 2).
- Produces: PackTally entries write `consumption` ledger rows; `POST /api/materials/scrap` writes a `misprint` row.

- [ ] **Step 1: Extend `PackTally.ts`** — add to the schema:

```typescript
  materialsUsed: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
    qtyPerUnit: { type: Number, required: true },
  }],
```

- [ ] **Step 2: Write consumption ledger in `packTally.ts`** — in the handler that creates a fill/seal `PackTally` entry, after the entry is saved, when `req.body.materialsUsed?.length`, insert ledger rows:

```typescript
import MaterialLedger from '../models/MaterialLedger'
import { consumptionDeltas } from '../services/materials'
// ... after creating the tally entry `entry`:
const used = Array.isArray(req.body.materialsUsed) ? req.body.materialsUsed : []
if (used.length && entry.count > 0) {
  const deltas = consumptionDeltas(used.map((u: any) =>
    ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), entry.count)
  await MaterialLedger.insertMany(deltas.map(d => ({
    orgId: res.locals.orgId, materialId: d.materialId, delta: d.delta,
    reason: 'consumption', jobId: entry.jobId, createdBy: res.locals.uid,
  })))
}
```

- [ ] **Step 3: Add scrap route to `materials.ts`**

```typescript
router.post('/scrap', requireAuth, async (req, res) => {
  if (!['packer', 'supervisor', 'plant_manager', 'inventory_manager'].includes(res.locals.role))
    return res.status(403).json({ error: 'forbidden' })
  try {
    const qty = Math.abs(Number(req.body.qty)) || 0
    if (!req.body.materialId || qty <= 0) return res.status(400).json({ error: 'materials_scrap_invalid' })
    await MaterialLedger.create({
      orgId: res.locals.orgId, materialId: req.body.materialId, delta: -qty,
      reason: 'misprint', jobId: req.body.jobId || undefined, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials scrap]', err)
    res.status(400).json({ error: 'materials_scrap_failed' })
  }
})
```

- [ ] **Step 4: Verify tsc**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/PackTally.ts backend/src/routes/packTally.ts backend/src/routes/materials.ts
git commit -m "feat(materials): consume on fill/seal + misprint scrap endpoint"
```

### Task 7: Packing UI — material confirm + scrap action

**Files:**
- Modify: the fill/seal packing component (find via `grep -rn "pack-tally" frontend/src` — likely `frontend/src/pages/PackStation*.tsx` or a packing task component)

**Interfaces:**
- Consumes: `GET /api/materials` (pick list), BOM default for the job's SKU (fetch via a new `GET /api/materials/bom/:sku` — add it to `materials.ts` returning `{ lines }` from `MaterialBom`).

- [ ] **Step 1: Add `GET /api/materials/bom/:sku`** to `backend/src/routes/materials.ts`:

```typescript
import MaterialBom from '../models/MaterialBom'
router.get('/bom/:sku', requireAuth, async (req, res) => {
  if (!READ_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const bom = await MaterialBom.findOne({ orgId: res.locals.orgId, productSku: req.params.sku }).lean()
  res.json({ lines: bom?.lines ?? [] })
})
```

- [ ] **Step 2: In the packing fill/seal component** — when logging a count entry, pre-fill `materialsUsed` from the BOM default (`GET /api/materials/bom/:sku` filtered to defaults), render the picked materials with a dropdown (from `GET /api/materials`) so the packer can swap an item, and include `materialsUsed: [{materialId, qtyPerUnit}]` in the existing pack-tally POST body. Add a small "Scrap back labels" control posting `POST /api/materials/scrap`.

- [ ] **Step 3: Verify frontend tsc**

Run: `cd frontend && npx tsc -b`
Expected: clean.

- [ ] **Step 4: Manual browser check** (Tahsin) — pack a few units with default material, confirm `/materials` on-hand decrements; scrap a back label, confirm a further decrement. Then commit.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/materials.ts frontend/src/pages/<packing-component>.tsx
git commit -m "feat(materials): packer material-confirm + scrap UI"
```

---

## Phase 3 — Alerts

### Task 8: Threshold→flag + demand-projection pure logic

**Files:**
- Modify: `backend/src/services/materials.ts`, `backend/src/test-materials.ts`

**Interfaces:**
- Produces:
  - `type MaterialFlag = { materialId: string; status: StockStatus; severity: 'info'|'warning'|'critical' }`
  - `flagsForOnHand(items: { id: string; onHand: number; amber: number; red: number }[]): MaterialFlag[]` — one flag per item whose status is not `ok`.
  - `expandBomDemand(boms: { sku: string; lines: BomLine[] }[], jobs: { sku: string; units: number }[]): Record<string, number>` — total material qty demanded across scheduled jobs (default lines only).

- [ ] **Step 1: Add failing assertions** to `test-materials.ts`:

```typescript
import { flagsForOnHand, expandBomDemand } from './services/materials'

const flags = flagsForOnHand([
  { id: 'x', onHand: 0, amber: 100, red: 30 },   // out -> critical
  { id: 'y', onHand: 25, amber: 100, red: 30 },  // red -> warning
  { id: 'z', onHand: 500, amber: 100, red: 30 }, // ok -> no flag
])
assert.equal(flags.length, 2)
assert.deepEqual(flags.find(f => f.id === undefined), undefined)
assert.equal(flags.find(f => f.materialId === 'x')!.severity, 'critical')
assert.equal(flags.find(f => f.materialId === 'y')!.severity, 'warning')

const demand = expandBomDemand(
  [{ sku: 'ragi-1kg', lines: [
      { materialId: 'pouch', qty: 1, isDefault: true },
      { materialId: 'fl', qty: 1, isDefault: true },
      { materialId: 'blank', qty: 1, isDefault: false }] }],
  [{ sku: 'ragi-1kg', units: 300 }, { sku: 'ragi-1kg', units: 200 }],
)
assert.equal(demand.pouch, 500)
assert.equal(demand.fl, 500)
assert.equal(demand.blank, undefined)  // non-default ignored
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: FAIL — `flagsForOnHand is not a function`.

- [ ] **Step 3: Implement** — append to `services/materials.ts`:

```typescript
export type MaterialFlag = { materialId: string; status: StockStatus; severity: 'info'|'warning'|'critical' }

export function flagsForOnHand(
  items: { id: string; onHand: number; amber: number; red: number }[],
): MaterialFlag[] {
  const out: MaterialFlag[] = []
  for (const it of items) {
    const status = evaluateStatus(it.onHand, it.amber, it.red)
    const severity = severityForStatus(status)
    if (severity) out.push({ materialId: it.id, status, severity })
  }
  return out
}

// Total demanded qty per material across scheduled jobs (default BOM lines only).
export function expandBomDemand(
  boms: { sku: string; lines: BomLine[] }[],
  jobs: { sku: string; units: number }[],
): Record<string, number> {
  const bySku = new Map(boms.map(b => [b.sku, defaultLines(b.lines)]))
  const out: Record<string, number> = {}
  for (const job of jobs) {
    for (const line of bySku.get(job.sku) ?? [])
      out[line.materialId] = (out[line.materialId] ?? 0) + line.qty * job.units
  }
  return out
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: `✓ materials pure-function assertions passed`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials.ts
git commit -m "feat(materials): flag-emission + planned-demand expansion pure logic"
```

### Task 9: Alert routes — SystemFlag emission, manual flagging, shortfall projection

**Files:**
- Modify: `backend/src/routes/materials.ts`
- Read for pattern: `backend/src/routes/flags.ts`, `backend/src/services/stock.ts` (`walkProjection`), `backend/src/routes/stock.ts` (`projectShortfall`, horizon read).

**Interfaces:**
- Consumes: `flagsForOnHand`, `expandBomDemand` (Task 8); `walkProjection` from `services/stock.ts`; `SystemFlag` model; `computeOnHand`.
- Produces: `POST /api/materials/refresh-flags` (emit/dedupe low_stock SystemFlags), `POST /api/materials/flag-low` (manual consumable), `GET /api/materials/alerts` (reactive + projected shortfall).

- [ ] **Step 1: Add `POST /api/materials/flag-low`** (any staff) to `materials.ts`:

```typescript
import SystemFlag from '../models/SystemFlag'
router.post('/flag-low', requireAuth, async (req, res) => {
  try {
    const m = await PackingMaterial.findOne({ _id: req.body.materialId, orgId: res.locals.orgId }).lean()
    if (!m) return res.status(404).json({ error: 'materials_not_found' })
    await SystemFlag.create({
      orgId: res.locals.orgId, type: 'low_stock', severity: 'warning',
      audience: ['inventory_manager', 'plant_manager'],
      message: `Low stock flagged: ${m.name}`, source: 'packing_materials',
      payload: { materialId: String(m._id) }, createdBy: res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials flag-low]', err)
    res.status(400).json({ error: 'materials_flag_failed' })
  }
})
```

- [ ] **Step 2: Add `GET /api/materials/alerts`** — compute on-hand, reactive flags via `flagsForOnHand`, plus projected shortfall: load `MaterialBom`s + scheduled jobs over `org.settings.stockHorizonDays`, build per-material `expandBomDemand`, and for each material run `walkProjection(onHand, [{day, supply:0, demand}])` to find a `shortfallDay`. Return `{ reactive, projected }`. Use the horizon-read pattern from `routes/stock.ts`.

```typescript
import { walkProjection } from '../services/stock'
import MaterialBom from '../models/MaterialBom'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import { flagsForOnHand, expandBomDemand } from '../services/materials'

router.get('/alerts', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const org = await Organization.findOne({ slug: orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const [materials, deltas, boms] = await Promise.all([
      PackingMaterial.find({ orgId, active: true }).lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
      MaterialBom.find({ orgId }).lean(),
    ])
    const onHand = computeOnHand(deltas.map(d => ({ materialId: String(d.materialId), delta: d.delta })))
    const reactive = flagsForOnHand(materials.map(m => ({
      id: String(m._id), onHand: onHand[String(m._id)] ?? 0,
      amber: m.amberThreshold, red: m.redThreshold,
    })))
    // Projected: jobs with a packing dueDate inside the horizon, grouped by SKU.
    const until = new Date(); until.setDate(until.getDate() + horizonDays)
    const jobs = await ProductionJob.find({
      orgId, packingDueDate: { $lte: until }, status: { $nin: ['done', 'cancelled'] },
    }).select('clientSku quantity packingDueDate').lean()
    const demand = expandBomDemand(
      boms.map(b => ({ sku: b.productSku, lines: b.lines as any })),
      jobs.map(j => ({ sku: String((j as any).clientSku), units: Number((j as any).quantity) || 0 })),
    )
    const projected = Object.entries(demand).map(([materialId, d]) => {
      const p = walkProjection(onHand[materialId] ?? 0, [{ day: until.toISOString().slice(0, 10), supply: 0, demand: d }])
      return { materialId, demand: d, shortfall: p.shortfallDay !== null }
    }).filter(x => x.shortfall)
    res.json({ horizonDays, reactive, projected })
  } catch (err) {
    console.error('[materials alerts]', err)
    res.status(400).json({ error: 'materials_alerts_failed' })
  }
})
```

> NOTE for implementer: confirm the real field names on `ProductionJob` for SKU (`clientSku`), pack quantity (`quantity`), and packing due date (`packingDueDate`) by reading `backend/src/models/ProductionJob.ts` first; adjust the `.select(...)`/mapping to match. This is the one task that depends on existing job field names.

- [ ] **Step 3: Wire `flag-low` button** in `MaterialsView.tsx` (Task 4) to `POST /api/materials/flag-low`; add an alerts banner reading `GET /api/materials/alerts`.

- [ ] **Step 4: Verify tsc both ends**

Run: `cd backend && npx tsc --noEmit && cd ../frontend && npx tsc -b`
Expected: clean.

- [ ] **Step 5: Manual browser check** (Tahsin) — drive on-hand below amber/red, confirm the alert banner + a SystemFlag; flag a consumable low; create a near-term packing job and confirm projected shortfall appears.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/materials.ts frontend/src/pages/MaterialsView.tsx
git commit -m "feat(materials): reactive + projected low-stock alerts via SystemFlag"
```

---

## Phase 4 — Procurement (draft → approve → PDF)

### Task 10: Order-qty + vendor-grouping pure logic

**Files:**
- Modify: `backend/src/services/materials.ts`, `backend/src/test-materials.ts`

**Interfaces:**
- Produces:
  - `suggestOrderQty(par: number, onHand: number, orderMultiple: number): number` — `0` if `onHand >= par`, else `ceil((par-onHand)/mult)*mult`.
  - `groupLowByVendor(items: { materialId: string; vendorId: string; qty: number }[]): Record<string, { materialId: string; qty: number }[]>`

- [ ] **Step 1: Add failing assertions** to `test-materials.ts`:

```typescript
import { suggestOrderQty, groupLowByVendor } from './services/materials'

assert.equal(suggestOrderQty(1000, 300, 1), 700)
assert.equal(suggestOrderQty(1000, 300, 500), 1000)  // ceil(700/500)=2 -> 1000
assert.equal(suggestOrderQty(1000, 1200, 100), 0)    // above par
assert.equal(suggestOrderQty(1000, 1000, 100), 0)

const g = groupLowByVendor([
  { materialId: 'a', vendorId: 'v1', qty: 700 },
  { materialId: 'b', vendorId: 'v1', qty: 200 },
  { materialId: 'c', vendorId: 'v2', qty: 50 },
])
assert.equal(g.v1.length, 2)
assert.equal(g.v2.length, 1)
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: FAIL — `suggestOrderQty is not a function`.

- [ ] **Step 3: Implement** — append to `services/materials.ts`:

```typescript
export function suggestOrderQty(par: number, onHand: number, orderMultiple: number): number {
  const need = par - onHand
  if (need <= 0) return 0
  const mult = orderMultiple > 0 ? orderMultiple : 1
  return Math.ceil(need / mult) * mult
}

export function groupLowByVendor(
  items: { materialId: string; vendorId: string; qty: number }[],
): Record<string, { materialId: string; qty: number }[]> {
  const out: Record<string, { materialId: string; qty: number }[]> = {}
  for (const it of items) {
    (out[it.vendorId] ??= []).push({ materialId: it.materialId, qty: it.qty })
  }
  return out
}
```

- [ ] **Step 4: Run to verify it passes** — `cd backend && npx ts-node src/test-materials.ts` → `✓ ...passed`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials.ts
git commit -m "feat(materials): order-qty suggestion + vendor grouping logic"
```

### Task 11: MaterialPO model + draft/approve routes

**Files:**
- Create: `backend/src/models/MaterialPO.ts`
- Modify: `backend/src/routes/materials.ts`

**Interfaces:**
- Consumes: `suggestOrderQty`, `groupLowByVendor` (Task 10); `PackingMaterial`, `Vendor`, `MaterialLedger` (on-hand).
- Produces: `POST /api/materials/po/draft` (build per-vendor drafts from low items), `GET /api/materials/po`, `PATCH /api/materials/po/:id` (edit qty, draft only), `POST /api/materials/po/:id/approve` (plant_manager).

- [ ] **Step 1: Create `MaterialPO.ts`**

```typescript
import mongoose from 'mongoose'

const MaterialPOSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
  poNumber: { type: String, required: true },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
    qtyOrdered: { type: Number, required: true },
    qtyReceived: { type: Number, default: 0 },
  }],
  status: { type: String, required: true,
    enum: ['draft', 'approved', 'sent', 'partially_received', 'received', 'closed'],
    default: 'draft' },
  createdBy: { type: String, required: true },
  approvedBy: { type: String },
  approvedAt: { type: Date },
  pdfGeneratedAt: { type: Date },
}, { timestamps: true })

MaterialPOSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('MaterialPO', MaterialPOSchema)
```

- [ ] **Step 2: Add PO routes to `materials.ts`** — `draft` computes on-hand, picks items below par with a `preferredVendorId`, suggests qty via `suggestOrderQty`, groups via `groupLowByVendor`, and creates one `MaterialPO{status:'draft'}` per vendor with `poNumber = \`PM-${Date.now()}-${vendorSeq}\``. `approve` is `plant_manager`-only and sets `status:'approved'`, `approvedBy/At`.

```typescript
import MaterialPO from '../models/MaterialPO'
import { suggestOrderQty, groupLowByVendor } from '../services/materials'

router.post('/po/draft', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, deltas] = await Promise.all([
      PackingMaterial.find({ orgId, active: true, preferredVendorId: { $ne: null } }).lean(),
      MaterialLedger.find({ orgId }).select('materialId delta').lean(),
    ])
    const onHand = computeOnHand(deltas.map(d => ({ materialId: String(d.materialId), delta: d.delta })))
    const low = materials.map(m => ({
      materialId: String(m._id), vendorId: String(m.preferredVendorId),
      qty: suggestOrderQty(m.parLevel, onHand[String(m._id)] ?? 0, m.orderMultiple),
    })).filter(x => x.qty > 0)
    const grouped = groupLowByVendor(low)
    const created: string[] = []
    let seq = 0
    for (const [vendorId, lines] of Object.entries(grouped)) {
      const po = await MaterialPO.create({
        orgId, vendorId, createdBy: res.locals.uid, status: 'draft',
        poNumber: `PM-${Date.now()}-${++seq}`,
        lines: lines.map(l => ({ materialId: l.materialId, qtyOrdered: l.qty })),
      })
      created.push(String(po._id))
    }
    res.json({ created })
  } catch (err) {
    console.error('[material po draft]', err)
    res.status(400).json({ error: 'materials_po_draft_failed' })
  }
})

router.get('/po', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const pos = await MaterialPO.find({ orgId: res.locals.orgId })
    .sort({ createdAt: -1 }).populate('vendorId', 'name').lean()
  res.json({ pos })
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!po || po.get('status') !== 'draft') return res.status(409).json({ error: 'materials_po_locked' })
    if (Array.isArray(req.body.lines)) po.set('lines', req.body.lines.map((l: any) =>
      ({ materialId: l.materialId, qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) })))
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[material po patch]', err)
    res.status(400).json({ error: 'materials_po_update_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (res.locals.role !== 'plant_manager') return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await MaterialPO.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'draft' },
      { status: 'approved', approvedBy: res.locals.uid, approvedAt: new Date() })
    if (!r) return res.status(409).json({ error: 'materials_po_not_draft' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[material po approve]', err)
    res.status(400).json({ error: 'materials_po_approve_failed' })
  }
})
```

- [ ] **Step 3: Verify tsc** — `cd backend && npx tsc --noEmit` → clean.

- [ ] **Step 4: Commit**

```bash
git add backend/src/models/MaterialPO.ts backend/src/routes/materials.ts
git commit -m "feat(materials): MaterialPO model + draft/approve routes"
```

### Task 12: PO PDF generation (`pdfkit`)

**Files:**
- Create: `backend/src/services/poPdf.ts`
- Modify: `backend/src/routes/materials.ts` (add `GET /api/materials/po/:id/pdf`), `backend/package.json` (dep)

**Interfaces:**
- Produces: `streamPoPdf(res, data): void` where `data = { poNumber, date, vendor, lines, orgName }`, `lines: { name, qtyOrdered, unit }[]`.

- [ ] **Step 1: Install pdfkit**

Run: `cd backend && npm i pdfkit && npm i -D @types/pdfkit`
Expected: added to `package.json`/`package-lock.json`.

- [ ] **Step 2: Create `backend/src/services/poPdf.ts`**

```typescript
import PDFDocument from 'pdfkit'
import type { Response } from 'express'

export type PoPdfData = {
  poNumber: string; date: string; orgName: string
  vendor: { name: string; address?: string; gstin?: string; contact?: string }
  lines: { name: string; qtyOrdered: number; unit: string }[]
}

// Stream a one-page purchase-order PDF to the HTTP response.
export function streamPoPdf(res: Response, d: PoPdfData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 50 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${d.poNumber}.pdf"`)
  doc.pipe(res)

  doc.fontSize(18).text(d.orgName, { align: 'left' })
  doc.fontSize(14).text('Purchase Order', { align: 'right' })
  doc.moveDown(0.5).fontSize(10)
  doc.text(`PO Number: ${d.poNumber}`)
  doc.text(`Date: ${d.date}`)
  doc.moveDown()

  doc.fontSize(11).text('Vendor', { underline: true })
  doc.fontSize(10).text(d.vendor.name)
  if (d.vendor.address) doc.text(d.vendor.address)
  if (d.vendor.gstin) doc.text(`GSTIN: ${d.vendor.gstin}`)
  if (d.vendor.contact) doc.text(`Contact: ${d.vendor.contact}`)
  doc.moveDown()

  doc.fontSize(11).text('Items', { underline: true })
  doc.moveDown(0.3).fontSize(10)
  d.lines.forEach((l, i) => doc.text(`${i + 1}. ${l.name} — ${l.qtyOrdered} ${l.unit}`))

  doc.end()
}
```

- [ ] **Step 3: Add `GET /api/materials/po/:id/pdf`** to `materials.ts` — `INV_ROLES`, only when `status !== 'draft'`; load PO + vendor + line material names; mark `pdfGeneratedAt` and set `status:'sent'` if currently `approved`; then `streamPoPdf(res, ...)`.

```typescript
import { streamPoPdf } from '../services/poPdf'
import Organization from '../models/Organization'  // if not already imported
router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId }).populate('vendorId').lean()
    if (!po || po.status === 'draft') return res.status(409).json({ error: 'materials_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    const mats = await PackingMaterial.find({ _id: { $in: po.lines.map((l: any) => l.materialId) } })
      .select('name unit').lean()
    const nameOf = new Map(mats.map(m => [String(m._id), m]))
    await MaterialPO.updateOne({ _id: po._id },
      { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    streamPoPdf(res, {
      poNumber: po.poNumber, date: new Date().toISOString().slice(0, 10),
      orgName: (org as any)?.name ?? 'MillStory',
      vendor: po.vendorId as any,
      lines: po.lines.map((l: any) => ({
        name: nameOf.get(String(l.materialId))?.name ?? 'Item',
        qtyOrdered: l.qtyOrdered, unit: nameOf.get(String(l.materialId))?.unit ?? 'pieces',
      })),
    })
  } catch (err) {
    console.error('[material po pdf]', err)
    res.status(400).json({ error: 'materials_po_pdf_failed' })
  }
})
```

- [ ] **Step 4: Verify tsc** — `cd backend && npx tsc --noEmit` → clean.

- [ ] **Step 5: Smoke-test the PDF** — with the backend running and an approved PO id, run:

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:4000/api/materials/po/<id>/pdf -o /tmp/po.pdf && file /tmp/po.pdf
```
Expected: `/tmp/po.pdf: PDF document, version 1.3`. (Tahsin can also open it in the browser.)

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/poPdf.ts backend/src/routes/materials.ts backend/package.json backend/package-lock.json
git commit -m "feat(materials): pdfkit PO PDF generation + download route"
```

### Task 13: Procurement UI (`/materials/po`)

**Files:**
- Create: `frontend/src/pages/MaterialPoPage.tsx`
- Modify: `frontend/src/App.tsx` (route), `frontend/src/pages/SystemAdminPage.tsx` (link)

**Interfaces:**
- Consumes: `POST /api/materials/po/draft`, `GET /api/materials/po`, `PATCH /api/materials/po/:id`, `POST /api/materials/po/:id/approve`, `GET /api/materials/po/:id/pdf`.

- [ ] **Step 1: Create `MaterialPoPage.tsx`** — "Generate drafts from low stock" button (`POST /po/draft`); list POs with status; for `draft` allow per-line qty edit (`PATCH`) and (plant_manager only) Approve (`POST /approve`); for `approved`/`sent` show "Download PDF" (`window.open` the `/pdf` route with auth, or an anchor that fetches as blob). Follow `PoReviewPage.tsx` for editable-line patterns.

- [ ] **Step 2: Add route + admin link** — `/materials/po` in `App.tsx`; "Material POs" link in `SystemAdminPage.tsx`.

- [ ] **Step 3: Verify frontend tsc** — `cd frontend && npx tsc -b` → clean.

- [ ] **Step 4: Manual browser check** (Tahsin) — generate drafts, edit a qty, approve as plant_manager, download the PDF. Then commit.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/pages/MaterialPoPage.tsx frontend/src/App.tsx frontend/src/pages/SystemAdminPage.tsx
git commit -m "feat(materials): /materials/po draft/approve/PDF UI"
```

---

## Phase 5 — Receiving + manual stock-in

### Task 14: Receipt status pure logic

**Files:**
- Modify: `backend/src/services/materials.ts`, `backend/src/test-materials.ts`

**Interfaces:**
- Produces: `applyReceipt(lines: { qtyOrdered: number; qtyReceived: number }[], received: Record<number, number>): { lines: {...}[]; status: 'partially_received' | 'received' }` — adds receipts per line index and derives status (all lines fully received → `received`, else `partially_received`).

- [ ] **Step 1: Add failing assertions** to `test-materials.ts`:

```typescript
import { applyReceipt } from './services/materials'

const partial = applyReceipt(
  [{ qtyOrdered: 1000, qtyReceived: 0 }, { qtyOrdered: 500, qtyReceived: 0 }],
  { 0: 1000, 1: 200 })
assert.equal(partial.status, 'partially_received')
assert.equal(partial.lines[0].qtyReceived, 1000)
assert.equal(partial.lines[1].qtyReceived, 200)

const full = applyReceipt(
  [{ qtyOrdered: 1000, qtyReceived: 800 }], { 0: 200 })
assert.equal(full.status, 'received')
assert.equal(full.lines[0].qtyReceived, 1000)
```

- [ ] **Step 2: Run to verify it fails** — `cd backend && npx ts-node src/test-materials.ts` → FAIL `applyReceipt is not a function`.

- [ ] **Step 3: Implement** — append to `services/materials.ts`:

```typescript
export function applyReceipt(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
): { lines: { qtyOrdered: number; qtyReceived: number }[]; status: 'partially_received' | 'received' } {
  const next = lines.map((l, i) => ({
    qtyOrdered: l.qtyOrdered,
    qtyReceived: l.qtyReceived + (received[i] ?? 0),
  }))
  const status = next.every(l => l.qtyReceived >= l.qtyOrdered) ? 'received' : 'partially_received'
  return { lines: next, status }
}
```

- [ ] **Step 4: Run to verify it passes** — `cd backend && npx ts-node src/test-materials.ts` → `✓ ...passed`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials.ts
git commit -m "feat(materials): receipt-application status pure logic"
```

### Task 15: Receiving + write-off + stock-in routes

**Files:**
- Modify: `backend/src/routes/materials.ts`

**Interfaces:**
- Consumes: `applyReceipt` (Task 14); `MaterialPO`, `MaterialLedger`.
- Produces: `POST /api/materials/po/:id/receive` (per-line received qty → `receipt` ledger + status), `POST /api/materials/stock-in` (manual `stock_in`), `POST /api/materials/write-off` (`write_off`).

- [ ] **Step 1: Add `POST /api/materials/po/:id/receive`** to `materials.ts`:

```typescript
import { applyReceipt } from '../services/materials'

router.post('/po/:id/receive', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId })
    if (!po || !['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'materials_po_not_receivable' })
    const received: Record<number, number> = {}
    for (const r of (req.body.received ?? [])) received[Number(r.index)] = Math.max(0, Number(r.qty) || 0)
    const lines = (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived }))
    const result = applyReceipt(lines, received)
    // Ledger: one receipt row per received line.
    const rows = (po.get('lines') as any[]).map((l, i) => ({ materialId: l.materialId, delta: received[i] ?? 0 }))
      .filter(r => r.delta > 0)
      .map(r => ({ orgId, materialId: r.materialId, delta: r.delta, reason: 'receipt',
        poId: po._id, createdBy: res.locals.uid }))
    if (rows.length) await MaterialLedger.insertMany(rows)
    ;(po.get('lines') as any[]).forEach((l, i) => { l.qtyReceived = result.lines[i].qtyReceived })
    po.set('status', result.status)
    await po.save()
    res.json({ status: result.status })
  } catch (err) {
    console.error('[material po receive]', err)
    res.status(400).json({ error: 'materials_po_receive_failed' })
  }
})
```

- [ ] **Step 2: Add stock-in + write-off** to `materials.ts`:

```typescript
router.post('/stock-in', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const qty = Math.abs(Number(req.body.qty)) || 0
    if (!req.body.materialId || qty <= 0) return res.status(400).json({ error: 'materials_stockin_invalid' })
    await MaterialLedger.create({ orgId: res.locals.orgId, materialId: req.body.materialId,
      delta: qty, reason: 'stock_in', note: req.body.note, createdBy: res.locals.uid })
    res.json({ ok: true })
  } catch (err) {
    console.error('[material stock-in]', err)
    res.status(400).json({ error: 'materials_stockin_failed' })
  }
})

router.post('/write-off', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const qty = Math.abs(Number(req.body.qty)) || 0
    if (!req.body.materialId || qty <= 0) return res.status(400).json({ error: 'materials_writeoff_invalid' })
    await MaterialLedger.create({ orgId: res.locals.orgId, materialId: req.body.materialId,
      delta: -qty, reason: 'write_off', note: req.body.note, createdBy: res.locals.uid })
    res.json({ ok: true })
  } catch (err) {
    console.error('[material write-off]', err)
    res.status(400).json({ error: 'materials_writeoff_failed' })
  }
})
```

- [ ] **Step 3: Verify tsc** — `cd backend && npx tsc --noEmit` → clean.

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/materials.ts
git commit -m "feat(materials): partial receiving + stock-in + write-off routes"
```

### Task 16: Receiving UI

**Files:**
- Modify: `frontend/src/pages/MaterialPoPage.tsx` (receive panel), `frontend/src/pages/MaterialsView.tsx` (stock-in + write-off actions)

- [ ] **Step 1: Add a Receive panel** to `MaterialPoPage.tsx` for `approved`/`sent`/`partially_received` POs — per-line "received qty" inputs → `POST /po/:id/receive`; show running `qtyReceived/qtyOrdered`.

- [ ] **Step 2: Add Stock-in + Write-off** controls to `MaterialsView.tsx` (qty + note) → `POST /api/materials/stock-in` / `/write-off`.

- [ ] **Step 3: Verify frontend tsc** — `cd frontend && npx tsc -b` → clean.

- [ ] **Step 4: Manual browser check** (Tahsin) — receive a PO partially then fully (status flips `partially_received`→`received`); confirm on-hand rises on `/materials`; do a manual stock-in and a write-off. Then commit.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/pages/MaterialPoPage.tsx frontend/src/pages/MaterialsView.tsx
git commit -m "feat(materials): receiving + stock-in + write-off UI"
```

---

## Phase 6 — New-SKU → needs_bom hook

### Task 17: Emit `needs_bom` on new product-SKU + surface in config

**Files:**
- Modify: `backend/src/services/skuDetermination.ts` (or the PO-ingestion path that first persists a new product-SKU — confirm by reading it), `backend/src/routes/materials.ts` (a `GET /api/materials/needs-bom` listing SKUs with no `MaterialBom`), `frontend/src/pages/MaterialsConfigPage.tsx` (BOM-entry section)

**Interfaces:**
- Consumes: `SystemFlag`, `MaterialBom`.
- Produces: a `needs_bom` SystemFlag when a new product-SKU is determined; BOM editor (`GET/PUT /api/materials/bom/:sku`).

- [ ] **Step 1: Add `PUT /api/materials/bom/:sku`** to `materials.ts` — upsert `MaterialBom` (allowlist `lines`), `INV_ROLES`. (`GET` exists from Task 7.)

```typescript
router.put('/bom/:sku', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const lines = (req.body.lines ?? []).map((l: any) =>
      ({ materialId: l.materialId, qty: Number(l.qty) || 0, isDefault: l.isDefault !== false }))
    await MaterialBom.findOneAndUpdate(
      { orgId: res.locals.orgId, productSku: req.params.sku },
      { lines, updatedBy: res.locals.uid }, { upsert: true })
    res.json({ ok: true })
  } catch (err) {
    console.error('[material bom put]', err)
    res.status(400).json({ error: 'materials_bom_failed' })
  }
})
```

- [ ] **Step 2: Emit `needs_bom` flag** — in the PO-ingestion path where a *new* product-SKU is first persisted (read `services/skuDetermination.ts` to find where a new `ClientSkuMapping`/SKU is created), after persisting, if no `MaterialBom` exists for that SKU, create a `SystemFlag{ type:'needs_bom', severity:'warning', source:'packing_materials', audience:['inventory_manager','plant_manager'], message:\`Enter packing BOM for new SKU \${sku}\`, payload:{ productSku: sku } }`. Guard against duplicates (skip if an open `needs_bom` flag for that SKU already exists).

- [ ] **Step 3: BOM editor in `MaterialsConfigPage.tsx`** — list SKUs needing a BOM (`GET /api/materials/needs-bom` — add a route returning product-SKUs that have an open `needs_bom` flag or no `MaterialBom`), and a per-SKU line editor (material dropdown + qty + isDefault) saving via `PUT /api/materials/bom/:sku`. On save, resolve the SKU's open `needs_bom` flag.

- [ ] **Step 4: Verify tsc both ends** — `cd backend && npx tsc --noEmit && cd ../frontend && npx tsc -b` → clean.

- [ ] **Step 5: Manual browser check** (Tahsin) — ingest a PO with a brand-new SKU, confirm a `needs_bom` flag appears, enter its BOM, confirm the flag resolves and packing pre-fills the default. Then commit.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/skuDetermination.ts backend/src/routes/materials.ts frontend/src/pages/MaterialsConfigPage.tsx
git commit -m "feat(materials): needs_bom flag on new SKU + BOM editor"
```

---

## Final verification (after all tasks)

- [ ] `cd backend && npx tsc --noEmit && npm test` — tsc clean; all assertion suites (incl. `test-materials.ts`) pass.
- [ ] `cd frontend && npx tsc -b` — clean.
- [ ] Full floor walkthrough (Tahsin, browser): config a material + vendor + BOM → pack → on-hand drops → alert fires → draft PO → approve → PDF → receive → on-hand rises.
- [ ] Update `docs/superpowers/BACKLOG.md` (move PM from "not yet designed" to shipped) and write the session handoff.

