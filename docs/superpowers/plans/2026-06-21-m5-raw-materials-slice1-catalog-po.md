# M5 Slice 1 — Raw Materials Catalog + Procurement PO — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the raw-material catalog (`RawMaterial` with a price catalogue) and a procurement PO for raw materials (draft → approve → PDF with **real totals/tax**), reusing the shipped packing-materials PO stack.

**Architecture:** Parallel raw-material models (no refactor of shipped packing models = zero regression). `RawMaterial` mirrors `PackingMaterial` + price fields (unitCost/HSN/GST/COO) + `varietyKey`. `MaterialPO` is generalized with an additive `kind: 'packing'|'raw'` (default `'packing'`, existing rows unchanged). A new pure `computePoTotals` derives per-line taxable/CGST/SGST/IGST/total + grand total from the price catalogue, feeding the existing `streamPoPdf` (which currently renders placeholders). New `routes/rawMaterials.ts` mirrors the packing catalog + PO routes. A `RawMaterialsConfigPage` lands under the **Admin** drawer section.

**Tech Stack:** Express 5 + TypeScript + Mongoose; React 19 + Vite + Tailwind v4; Vitest + mongodb-memory-server; pdfkit.

## Global Constraints

- **`orgId` from `res.locals.orgId`**, `createdBy` from `res.locals.uid` — never from `req.body`.
- **Explicit field allowlists** on every `Model.create()` — no `...req.body` spreads.
- **Firebase Admin v14 modular imports** only (not relevant to this slice; no Firebase touched).
- **`isTest` defaults:** master/config models default `isTest: false`; never pilot-tag master rows (per the purge contract — see `CLAUDE.md` "Test-data convention").
- **Mongoose route ordering:** declare literal single-segment routes (e.g. `/po`) ABOVE `/:id` catch-alls.
- **Verify frontend with `npm run build`** (real `tsc -b`), not `tsc --noEmit`.
- **Tests are model/service/pure-function level** with mongodb-memory-server (`src/test/setup.ts`); there is **no supertest/HTTP harness** — route correctness is verified by `tsc --noEmit` + manual/browser steps, matching the repo.
- New test files match the glob `src/**/test-*.ts`.

## Scope (this slice only)

**In:** `RawMaterial` model; `MaterialPO.kind`; `computePoTotals`; real totals/tax in the PO PDF; raw catalog CRUD routes; raw PO draft/approve/PDF routes; `RawMaterialsConfigPage` + Admin nav link.

**Deferred to later slices (do NOT build here):** raw PO **receive** (creates lots → Slice 2), `GrainLot`/`RawMaterialLedger`/on-hand (Slice 2), **Raw Materials Stock page + Inventory nav link** (Slice 2 — the user's second nav request), vendor-invoice ingestion (Slice 3), `grainRecipe`/milling consumption/traceability (Slice 4), yield (Slice 5).

## File Structure

- Create `backend/src/models/RawMaterial.ts` — catalog + price fields.
- Modify `backend/src/models/MaterialPO.ts` — add `kind`.
- Create `backend/src/services/poTotals.ts` — pure `computePoTotals`.
- Create `backend/src/routes/rawMaterials.ts` — catalog CRUD + raw PO routes.
- Modify `backend/src/services/poPdf.ts` — render real totals (replace placeholders when supplied).
- Modify `backend/src/index.ts` — mount `/api/raw-materials`.
- Create `backend/src/test-raw-material-model.ts`, `backend/src/test-material-po-kind.ts`, `backend/src/test-po-totals.ts`.
- Create `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`.
- Modify `frontend/src/App.tsx` — route `/raw-materials/config`.
- Modify `frontend/src/nav/navItems.ts` — Admin link.

---

### Task 1: `RawMaterial` model

**Files:**
- Create: `backend/src/models/RawMaterial.ts`
- Test: `backend/src/test-raw-material-model.ts`

**Interfaces:**
- Produces: `RawMaterial` Mongoose model. Fields: `orgId:string`, `name:string`, `varietyKey:string`, `category:'grain'|'additive'|'other'` (default `'grain'`), `unit:string` (default `'kg'`), `unitCost?:number`, `hsn?:string`, `gstRate?:number`, `countryOfOrigin?:string`, `preferredVendorId?:ObjectId`, `parLevel:number`, `amberThreshold:number`, `redThreshold:number`, `orderMultiple:number` (default 1), `active:boolean` (default true), `createdBy:string`, `isTest:boolean` (default **false**), timestamps.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-raw-material-model.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'

test('RawMaterial defaults: grain/kg/active, isTest false, price fields optional', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'qa', name: 'Wheat (Sharbati)', varietyKey: 'wheat', createdBy: 'qa' })
  assert.equal(m.get('category'), 'grain')
  assert.equal(m.get('unit'), 'kg')
  assert.equal(m.get('active'), true)
  assert.equal(m.get('isTest'), false)
  assert.equal(m.get('orderMultiple'), 1)
  assert.equal(m.get('unitCost'), undefined)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-material-model.ts`
Expected: FAIL — cannot find module `./models/RawMaterial`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/models/RawMaterial.ts
import mongoose from 'mongoose'

// One stock-keeping raw material (grain/additive). On-hand is derived from RawMaterialLedger
// (Slice 2), not stored here. Holds the procurement price catalogue (unitCost/HSN/GST/COO) that
// fills real PO totals/tax. varietyKey ↔ ProductionJob.grainVariety links single-grain products.
const RawMaterialSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  varietyKey: { type: String, required: true },
  category: { type: String, enum: ['grain', 'additive', 'other'], default: 'grain' },
  unit: { type: String, default: 'kg' },
  unitCost: { type: Number },
  hsn: { type: String },
  gstRate: { type: Number },
  countryOfOrigin: { type: String },
  preferredVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  parLevel: { type: Number, default: 0 },
  amberThreshold: { type: Number, default: 0 },
  redThreshold: { type: Number, default: 0 },
  orderMultiple: { type: Number, default: 1 },
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

RawMaterialSchema.index({ orgId: 1, active: 1 })
RawMaterialSchema.index({ orgId: 1, varietyKey: 1 })
export default mongoose.model('RawMaterial', RawMaterialSchema)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-material-model.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/RawMaterial.ts backend/src/test-raw-material-model.ts
git commit -m "feat(m5): RawMaterial catalog model + price fields"
```

---

### Task 2: Generalize `MaterialPO` with `kind`

**Files:**
- Modify: `backend/src/models/MaterialPO.ts:7-19`
- Test: `backend/src/test-material-po-kind.ts`

**Interfaces:**
- Produces: `MaterialPO.kind: 'packing'|'raw'` (default `'packing'`). Existing rows + existing `MaterialPO.create()` calls (no `kind`) resolve to `'packing'`. For `kind:'raw'`, `lines[].materialId` references `RawMaterial` (resolved manually by callers — no populate on lines anywhere in the codebase).

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-material-po-kind.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import mongoose from 'mongoose'
import MaterialPO from './models/MaterialPO'

test('MaterialPO.kind defaults to packing (back-compat) and accepts raw', async () => {
  await connectDB()
  const vendorId = new mongoose.Types.ObjectId()
  const matId = new mongoose.Types.ObjectId()
  const packing = await MaterialPO.create({ orgId: 'qa', vendorId, poNumber: 'PM-1', createdBy: 'qa',
    lines: [{ materialId: matId, qtyOrdered: 10 }] })
  assert.equal(packing.get('kind'), 'packing') // existing call sites stay packing

  const raw = await MaterialPO.create({ orgId: 'qa', vendorId, poNumber: 'RM-1', createdBy: 'qa', kind: 'raw',
    lines: [{ materialId: matId, qtyOrdered: 500 }] })
  assert.equal(raw.get('kind'), 'raw')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-material-po-kind.ts`
Expected: FAIL — `kind` is `undefined` (not in schema), first assert fails.

- [ ] **Step 3: Write minimal implementation**

In `backend/src/models/MaterialPO.ts`, add the `kind` field immediately after `poNumber` (line 6) and fix the stale purge comment on `isTest` (line 19). Replace the line-comment + isTest line:

```typescript
  poNumber: { type: String, required: true },
  // 'packing' → lines.materialId refs PackingMaterial; 'raw' → refs RawMaterial (resolved manually
  // by callers; no code populates lines). Existing rows + call sites default to 'packing'.
  kind: { type: String, enum: ['packing', 'raw'], default: 'packing' },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, required: true },
    qtyOrdered: { type: Number, required: true },
    qtyReceived: { type: Number, default: 0 },
  }],
```

And change the `isTest` line to drop the now-wrong "swept by admin purge" comment (master/config is never purged):

```typescript
  isTest: { type: Boolean, default: false }, // master/config — not swept by purge
```

> Note: the line `materialId` loses its static `ref: 'PackingMaterial'` (it's polymorphic now and was never used for `.populate`). Verify nothing populates it: `grep -rn "populate.*lines" backend/src` should return nothing.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-material-po-kind.ts`
Expected: PASS. Then `cd backend && npx vitest run` — all existing suites still green (back-compat).

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/MaterialPO.ts backend/src/test-material-po-kind.ts
git commit -m "feat(m5): generalize MaterialPO with kind (packing|raw), back-compat default"
```

---

### Task 3: `computePoTotals` pure function

**Files:**
- Create: `backend/src/services/poTotals.ts`
- Test: `backend/src/test-po-totals.ts`

**Interfaces:**
- Consumes: `taxSplit` and `gstMode` from `services/gst.ts`; `amountInWords` from `services/amountInWords.ts`.
- Produces:
  ```typescript
  export interface PoTotalLineInput { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost?: number; gstRate?: number }
  export interface PoTotalLine { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }
  export interface PoTotals { lines: PoTotalLine[]; grandTotal: number; amountWords: string; mode: 'intra'|'inter' }
  export function computePoTotals(lines: PoTotalLineInput[], orgGstin?: string|null, vendorGstin?: string|null): PoTotals
  ```
  `mode = gstMode(vendorGstin, orgGstin)` (buyer=us, supplier=vendor). Per line: `taxable = round2(qty*unitCost)`; tax via `taxSplit(taxable, gstRate??0, mode)`; `total = taxable + cgst + sgst + igst`. `grandTotal = round2(Σ total)`; `amountWords = amountInWords(grandTotal)`.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-po-totals.ts
import { test } from 'vitest'
import assert from 'assert'
import { computePoTotals } from './services/poTotals'

test('computePoTotals: intra-state split, line + grand totals, words', () => {
  // same state (29 == 29) → CGST+SGST
  const r = computePoTotals(
    [{ name: 'Wheat', hsn: '1001', qty: 100, unitCost: 25, gstRate: 5 }],
    '29ABCDE1234F1Z5', '29WXYZ5678G1Z2',
  )
  assert.equal(r.mode, 'intra')
  const ln = r.lines[0]
  assert.equal(ln.taxable, 2500)
  assert.equal(ln.cgst, 62.5)
  assert.equal(ln.sgst, 62.5)
  assert.equal(ln.igst, 0)
  assert.equal(ln.total, 2625)
  assert.equal(r.grandTotal, 2625)
  assert.equal(typeof r.amountWords, 'string')
})

test('computePoTotals: inter-state → IGST; missing price → zeros', () => {
  const r = computePoTotals(
    [{ name: 'Maize', qty: 10, unitCost: 30, gstRate: 5 }, { name: 'Additive', qty: 5 }],
    '29ABCDE1234F1Z5', '07WXYZ5678G1Z2',
  )
  assert.equal(r.mode, 'inter')
  assert.equal(r.lines[0].igst, 15)        // 300 * 5%
  assert.equal(r.lines[1].taxable, 0)      // no unitCost → 0
  assert.equal(r.lines[1].total, 0)
  assert.equal(r.grandTotal, 315)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-totals.ts`
Expected: FAIL — cannot find module `./services/poTotals`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/poTotals.ts
import { gstMode, taxSplit } from './gst'
import { amountInWords } from './amountInWords'

export interface PoTotalLineInput { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost?: number; gstRate?: number }
export interface PoTotalLine { name: string; sku?: string; hsn?: string; coo?: string; qty: number; unitCost: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }
export interface PoTotals { lines: PoTotalLine[]; grandTotal: number; amountWords: string; mode: 'intra' | 'inter' }

const r2 = (n: number): number => Math.round(n * 100) / 100

// Derive priced PO lines + grand total from the raw-material price catalogue. Buyer = us (orgGstin),
// supplier = vendor (vendorGstin) → intra (CGST+SGST) vs inter (IGST).
export function computePoTotals(lines: PoTotalLineInput[], orgGstin?: string | null, vendorGstin?: string | null): PoTotals {
  const mode = gstMode(vendorGstin, orgGstin)
  const out: PoTotalLine[] = lines.map(l => {
    const unitCost = Number(l.unitCost) || 0
    const taxable = r2((Number(l.qty) || 0) * unitCost)
    const { cgst, sgst, igst } = taxSplit(taxable, Number(l.gstRate) || 0, mode)
    return { name: l.name, sku: l.sku, hsn: l.hsn, coo: l.coo, qty: l.qty, unitCost,
      taxable, cgst, sgst, igst, total: r2(taxable + cgst + sgst + igst) }
  })
  const grandTotal = r2(out.reduce((s, l) => s + l.total, 0))
  return { lines: out, grandTotal, amountWords: amountInWords(grandTotal), mode }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-totals.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poTotals.ts backend/src/test-po-totals.ts
git commit -m "feat(m5): computePoTotals — real PO totals/tax from price catalogue"
```

---

### Task 4: Render real totals/tax in the PO PDF

**Files:**
- Modify: `backend/src/services/poPdf.ts:27-29` (add `totals?` to `PoPdfData`) and `:133-138` (render real grand total + words when supplied).

**Interfaces:**
- Consumes: `PoTotals` shape from Task 3 (caller passes `{ grandTotal, amountWords }`).
- Produces: `PoPdfData.totals?: { grandTotal: number; amountWords: string }`. When present, the totals block prints real values; when absent, it keeps the existing `PH` placeholders (so the packing PO path is unchanged until its prices exist).

This task has no unit test (it writes to a PDF stream); verify via `tsc` + a manual PDF download in Task 6. It is a pure additive change.

- [ ] **Step 1: Add `totals` to the data type**

In `backend/src/services/poPdf.ts`, change the `PoPdfData` type (lines 27-29):

```typescript
export type PoPdfData = {
  company: PoPdfCompany; vendor: PoPdfVendor; meta: PoPdfMeta; lines: PoPdfLine[]
  totals?: { grandTotal: number; amountWords: string }   // real values when the price catalogue exists; else placeholders
}
```

- [ ] **Step 2: Render real totals when supplied**

Replace the totals block (lines 133-138, the `// ── Totals + amount in words (placeholders…) ──` section) with:

```typescript
  // ── Totals + amount in words (real when totals supplied; else placeholders) ──
  doc.fontSize(8).font('Helvetica-Bold')
  if (d.totals) {
    doc.text(`Total Amount (INR): ${N(d.totals.grandTotal)}`, L, doc.y, { width: W, align: 'right' })
    doc.text(`Grand Total (INR): ${N(d.totals.grandTotal)}`, L, doc.y, { width: W, align: 'right' })
    doc.font('Helvetica').text(`Amount in Words: ${d.totals.amountWords}`, L, doc.y + 2, { width: W })
  } else {
    doc.text(`Total Amount (INR): ${PH}`, L, doc.y, { width: W, align: 'right' })
    doc.text(`Grand Total (INR): ${PH}`, L, doc.y, { width: W, align: 'right' })
    doc.font('Helvetica').text(`Amount in Words: ${PH}`, L, doc.y + 2, { width: W })
  }
  doc.moveDown(1)
```

- [ ] **Step 3: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: clean (no errors).

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/poPdf.ts
git commit -m "feat(m5): PO PDF renders real totals/tax when supplied"
```

---

### Task 5: Raw-material catalog routes

**Files:**
- Create: `backend/src/routes/rawMaterials.ts`
- Modify: `backend/src/index.ts` (import + mount `/api/raw-materials`)

**Interfaces:**
- Consumes: `RawMaterial` (Task 1), `Vendor`, `requireAuth`/`hasRole`.
- Produces HTTP: `GET /api/raw-materials` (list active), `POST /api/raw-materials` (create), `PATCH /api/raw-materials/:id` (edit). Roles: read = plant_manager/ops_manager/supervisor/inventory_manager; write = plant_manager/inventory_manager. (Vendors reuse the existing `/api/materials/vendors` endpoints — not duplicated.)

No supertest harness exists; verify by `tsc` + the manual curl/browser steps below.

- [ ] **Step 1: Create the routes file**

```typescript
// backend/src/routes/rawMaterials.ts
import { Router } from 'express'
import RawMaterial from '../models/RawMaterial'
import { requireAuth, hasRole } from '../middleware/auth'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']

// Catalog list (Slice 2 will attach derived on-hand + status).
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const items = await RawMaterial.find({ orgId: res.locals.orgId, active: true }).sort({ name: 1 }).lean()
    res.json({ items })
  } catch (err) {
    console.error('[raw-materials get]', err)
    res.status(400).json({ error: 'raw_materials_failed' })
  }
})

router.post('/', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    if (!String(b.name || '').trim() || !String(b.varietyKey || '').trim())
      return res.status(400).json({ error: 'invalid_value' })
    const m = await RawMaterial.create({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      name: String(b.name).trim(), varietyKey: String(b.varietyKey).trim(),
      category: b.category, unit: b.unit,
      unitCost: b.unitCost != null ? Number(b.unitCost) : undefined,
      hsn: b.hsn || undefined, gstRate: b.gstRate != null ? Number(b.gstRate) : undefined,
      countryOfOrigin: b.countryOfOrigin || undefined,
      preferredVendorId: b.preferredVendorId || undefined,
      parLevel: Number(b.parLevel) || 0, amberThreshold: Number(b.amberThreshold) || 0,
      redThreshold: Number(b.redThreshold) || 0, orderMultiple: Number(b.orderMultiple) || 1,
    })
    res.json({ id: m._id })
  } catch (err) {
    console.error('[raw-materials create]', err)
    res.status(400).json({ error: 'raw_materials_create_failed' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    const set: Record<string, unknown> = {}
    for (const k of ['name', 'varietyKey', 'category', 'unit', 'hsn', 'countryOfOrigin'])
      if (b[k] != null) set[k] = b[k]
    for (const k of ['unitCost', 'gstRate', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple'])
      if (b[k] != null) set[k] = Number(b[k])
    if (b.preferredVendorId !== undefined) set.preferredVendorId = b.preferredVendorId || undefined
    if (b.active !== undefined) set.active = !!b.active
    const r = await RawMaterial.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set: set })
    if (!r) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw-materials patch]', err)
    res.status(400).json({ error: 'raw_materials_update_failed' })
  }
})

export default router
```

- [ ] **Step 2: Mount the router**

In `backend/src/index.ts`, add the import beside the other route imports and mount beside `/api/materials`:

```typescript
import rawMaterialsRouter from './routes/rawMaterials'
```
```typescript
app.use('/api/raw-materials', rawMaterialsRouter)
```

- [ ] **Step 3: Type-check + manual verify**

Run: `cd backend && npx tsc --noEmit` → clean.
Manual (dev server running via `./dev.sh`, logged in as plant_manager): create a raw material in the next task's UI, or `curl` with a valid token. Expected: `POST /api/raw-materials` returns `{ id }`; `GET` lists it.

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/rawMaterials.ts backend/src/index.ts
git commit -m "feat(m5): raw-material catalog routes (list/create/patch)"
```

---

### Task 6: Raw-material PO routes (draft → approve → PDF with real totals)

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts` (append PO routes + imports)

**Interfaces:**
- Consumes: `RawMaterial`, `Vendor`, `MaterialPO` (kind `'raw'`), `Organization`, `streamPoPdf` (Task 4), `computePoTotals` (Task 3).
- Produces HTTP: `POST /api/raw-materials/po/adhoc` (one vendor, chosen lines), `GET /api/raw-materials/po` (list), `PATCH /api/raw-materials/po/:id` (edit draft), `POST /api/raw-materials/po/:id/approve`, `GET /api/raw-materials/po/:id/pdf` (real totals). **Receive is intentionally NOT here** — it creates lots (Slice 2).

- [ ] **Step 1: Add imports at the top of `rawMaterials.ts`**

```typescript
import Vendor from '../models/Vendor'
import MaterialPO from '../models/MaterialPO'
import Organization from '../models/Organization'
import { streamPoPdf } from '../services/poPdf'
import { computePoTotals } from '../services/poTotals'
```

And add a role list near the others:

```typescript
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor']
```

- [ ] **Step 2: Append the PO routes (before `export default router`)**

```typescript
// Raise a draft raw-material PO for explicitly chosen lines. One vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const vendorId = String(req.body?.vendorId || '')
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : []
    const lines = rawLines
      .map((l: any) => ({ materialId: String(l.materialId), qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) }))
      .filter((l: { materialId: string; qtyOrdered: number }) => l.materialId && l.qtyOrdered > 0)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const vendor = await Vendor.findOne({ _id: vendorId, orgId }).lean()
    if (!vendor) return res.status(400).json({ error: 'invalid_value' })
    const found = await RawMaterial.find({ _id: { $in: lines.map((l: any) => l.materialId) }, orgId }).select('_id').lean()
    const ok = new Set(found.map(m => String(m._id)))
    if (lines.some((l: { materialId: string; qtyOrdered: number }) => !ok.has(l.materialId)))
      return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({ orgId, vendorId, kind: 'raw', createdBy: res.locals.uid,
      status: 'draft', poNumber: `RM-${Date.now()}`, lines })
    res.json({ id: po._id })
  } catch (err) {
    console.error('[raw po adhoc]', err)
    res.status(400).json({ error: 'raw_po_create_failed' })
  }
})

router.get('/po', requireAuth, async (_req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const pos = await MaterialPO.find({ orgId: res.locals.orgId, kind: 'raw' })
      .sort({ createdAt: -1 }).populate('vendorId', 'name').lean()
    res.json({ pos })
  } catch (err) {
    console.error('[raw po list]', err)
    res.status(400).json({ error: 'raw_po_list_failed' })
  }
})

router.patch('/po/:id', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId: res.locals.orgId, kind: 'raw' })
    if (!po || po.get('status') !== 'draft') return res.status(409).json({ error: 'raw_po_locked' })
    if (Array.isArray(req.body.lines)) po.set('lines', req.body.lines.map((l: any) =>
      ({ materialId: l.materialId, qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) })))
    await po.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw po patch]', err)
    res.status(400).json({ error: 'raw_po_update_failed' })
  }
})

router.post('/po/:id/approve', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const r = await MaterialPO.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, kind: 'raw', status: 'draft' },
      { status: 'approved', approvedBy: res.locals.uid, approvedAt: new Date() })
    if (!r) return res.status(409).json({ error: 'raw_po_not_draft' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[raw po approve]', err)
    res.status(400).json({ error: 'raw_po_approve_failed' })
  }
})

router.get('/po/:id/pdf', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'raw' }).populate('vendorId').lean()
    if (!po || po.status === 'draft') return res.status(409).json({ error: 'raw_po_not_approved' })
    const org = await Organization.findOne({ slug: orgId }).lean()
    const mats = await RawMaterial.find({ _id: { $in: po.lines.map((l: any) => l.materialId) } })
      .select('name hsn unitCost gstRate countryOfOrigin').lean()
    const byId = new Map(mats.map(m => [String(m._id), m]))
    await MaterialPO.updateOne({ _id: po._id },
      { pdfGeneratedAt: new Date(), ...(po.status === 'approved' ? { status: 'sent' } : {}) })
    const company = (org as any)?.company ?? {}
    const vendor = po.vendorId as any
    const totals = computePoTotals(
      po.lines.map((l: any) => {
        const m = byId.get(String(l.materialId)) as any
        return { name: m?.name ?? 'Item', hsn: m?.hsn, coo: m?.countryOfOrigin, qty: l.qtyOrdered,
          unitCost: m?.unitCost, gstRate: m?.gstRate }
      }),
      company.gstin, vendor?.gstin,
    )
    streamPoPdf(res, {
      company: {
        legalName: company.legalName ?? (org as any)?.name, gstin: company.gstin, pan: company.pan,
        billingAddress: company.billingAddress, shippingAddress: company.shippingAddress,
        contactPhone: company.contactPhone, contactEmail: company.contactEmail, logo: company.logo,
      },
      vendor: { name: vendor?.name ?? 'Vendor', address: vendor?.address, gstin: vendor?.gstin },
      meta: { poNumber: po.poNumber, poDate: new Date(po.createdAt).toISOString().slice(0, 10), status: po.status },
      lines: totals.lines.map(l => ({ name: l.name, hsn: l.hsn, coo: l.coo, qty: l.qty,
        unitCost: l.unitCost, taxable: l.taxable, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.total })),
      totals: { grandTotal: totals.grandTotal, amountWords: totals.amountWords },
    })
  } catch (err) {
    console.error('[raw po pdf]', err)
    res.status(400).json({ error: 'raw_po_pdf_failed' })
  }
})
```

- [ ] **Step 3: Type-check + full test run**

Run: `cd backend && npx tsc --noEmit` → clean. Then `npx vitest run` → all green (Tasks 1-3 suites + existing).

- [ ] **Step 4: Manual verify (dev server)**

As plant_manager: create a vendor (existing `/materials/config`), create a raw material with a unitCost + gstRate, raise a raw PO via the next task's UI (or curl `/po/adhoc`), approve it, open `/api/raw-materials/po/:id/pdf`. Expected: PDF shows **real** line taxable/CGST-or-IGST/total + a Grand Total + Amount in Words (not `—` placeholders).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/rawMaterials.ts
git commit -m "feat(m5): raw-material PO routes (adhoc/list/approve) + PDF with real totals"
```

---

### Task 7: Raw Materials Config page + route + **Admin nav link**

**Files:**
- Create: `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`
- Modify: `frontend/src/App.tsx` (import + `/raw-materials/config` route)
- Modify: `frontend/src/nav/navItems.ts` (Admin-section link — **user's request #1**)

**Interfaces:**
- Consumes: `apiGet`/`apiPost`/`apiPatch`; `GET/POST/PATCH /raw-materials` (Task 5); `GET /materials/vendors` (existing, shared vendor list).

- [ ] **Step 1: Create the page**

```tsx
// frontend/src/rawmaterials/RawMaterialsConfigPage.tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'

interface RawMaterial {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  unitCost?: number; hsn?: string; gstRate?: number; countryOfOrigin?: string
  preferredVendorId?: string; parLevel: number; amberThreshold: number; redThreshold: number; orderMultiple: number
}
interface Vendor { _id: string; name: string }

const CATEGORIES = ['grain', 'additive', 'other'] as const
const EMPTY = {
  name: '', varietyKey: '', category: 'grain' as typeof CATEGORIES[number], unit: 'kg',
  unitCost: '', hsn: '', gstRate: '', countryOfOrigin: 'India', preferredVendorId: '',
  parLevel: 0, amberThreshold: 0, redThreshold: 0, orderMultiple: 1,
}

export default function RawMaterialsConfigPage() {
  const [items, setItems] = useState<RawMaterial[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState({ ...EMPTY })
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<Partial<RawMaterial>>({})

  const load = async () => {
    const [r, v] = await Promise.all([
      apiGet<{ items: RawMaterial[] }>('/raw-materials'),
      apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
    ])
    setItems(r.items); setVendors(v.vendors)
  }
  useEffect(() => { load() }, [])

  const add = async () => {
    setErr(null)
    if (!form.name.trim() || !form.varietyKey.trim()) { setErr('Name and variety key are required.'); return }
    setSaving(true)
    try {
      await apiPost('/raw-materials', {
        name: form.name.trim(), varietyKey: form.varietyKey.trim(), category: form.category, unit: form.unit.trim() || 'kg',
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
        hsn: form.hsn.trim() || undefined, gstRate: form.gstRate === '' ? undefined : Number(form.gstRate),
        countryOfOrigin: form.countryOfOrigin.trim() || undefined, preferredVendorId: form.preferredVendorId || undefined,
        parLevel: Number(form.parLevel), amberThreshold: Number(form.amberThreshold),
        redThreshold: Number(form.redThreshold), orderMultiple: Number(form.orderMultiple),
      })
      setForm({ ...EMPTY }); await load()
    } catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Failed to save.') } finally { setSaving(false) }
  }

  const saveEdit = async (id: string) => {
    try {
      await apiPatch(`/raw-materials/${id}`, {
        name: editForm.name?.trim(), unitCost: editForm.unitCost, hsn: editForm.hsn, gstRate: editForm.gstRate,
        countryOfOrigin: editForm.countryOfOrigin, preferredVendorId: editForm.preferredVendorId || undefined,
        parLevel: editForm.parLevel, amberThreshold: editForm.amberThreshold,
        redThreshold: editForm.redThreshold, orderMultiple: editForm.orderMultiple,
      })
      setEditing(null); setEditForm({}); await load()
    } catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Failed to update.') }
  }

  const vendorName = (id?: string) => vendors.find(v => v._id === id)?.name ?? '—'

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Raw Materials Config</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add raw material</p>
        <div className="grid grid-cols-2 gap-2">
          <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            placeholder="Name (e.g. Wheat Sharbati)" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <input value={form.varietyKey} onChange={e => setForm(f => ({ ...f, varietyKey: e.target.value }))}
            placeholder="Variety key (e.g. wheat)" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <label className="text-xs text-gray-500">Category
            <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value as typeof CATEGORIES[number] }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
              {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select></label>
          <input value={form.unit} onChange={e => setForm(f => ({ ...f, unit: e.target.value }))}
            placeholder="Unit (kg)" className="border border-gray-200 rounded-lg px-3 py-2 text-sm self-end" />
        </div>
        <p className="text-xs font-medium text-gray-500 pt-1">Price catalogue</p>
        <div className="grid grid-cols-3 gap-2">
          <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))}
            placeholder="Unit cost ₹" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <input value={form.hsn} onChange={e => setForm(f => ({ ...f, hsn: e.target.value }))}
            placeholder="HSN" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <input type="number" min={0} value={form.gstRate} onChange={e => setForm(f => ({ ...f, gstRate: e.target.value }))}
            placeholder="GST %" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </div>
        <label className="text-xs text-gray-500">Preferred vendor
          <select value={form.preferredVendorId} onChange={e => setForm(f => ({ ...f, preferredVendorId: e.target.value }))}
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select></label>
        <p className="text-xs font-medium text-gray-500 pt-1">Thresholds &amp; reorder</p>
        <div className="grid grid-cols-4 gap-2">
          {(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple'] as const).map(k => (
            <label key={k} className="text-xs text-gray-500">{k}
              <input type="number" min={0} value={form[k]} onChange={e => setForm(f => ({ ...f, [k]: Number(e.target.value) }))}
                className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
          ))}
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={add} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Add raw material'}</button>
      </div>

      {items.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-xs font-medium text-gray-500">Configured raw materials</p>
          {items.map(m => (
            <div key={m._id} className="py-2 border-t first:border-t-0">
              {editing === m._id ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-3 gap-2">
                    <input value={editForm.name ?? ''} onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))}
                      placeholder="Name" className="border border-gray-200 rounded-lg px-2 py-2 text-sm col-span-3" />
                    <input type="number" value={editForm.unitCost ?? 0} onChange={e => setEditForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
                      placeholder="Unit cost" className="border border-gray-200 rounded-lg px-2 py-2 text-sm" />
                    <input value={editForm.hsn ?? ''} onChange={e => setEditForm(f => ({ ...f, hsn: e.target.value }))}
                      placeholder="HSN" className="border border-gray-200 rounded-lg px-2 py-2 text-sm" />
                    <input type="number" value={editForm.gstRate ?? 0} onChange={e => setEditForm(f => ({ ...f, gstRate: Number(e.target.value) }))}
                      placeholder="GST %" className="border border-gray-200 rounded-lg px-2 py-2 text-sm" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={() => saveEdit(m._id)} className="bg-blue-600 text-white rounded-lg py-2 text-sm">Save</button>
                    <button onClick={() => { setEditing(null); setEditForm({}) }} className="border rounded-lg py-2 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="flex justify-between items-start">
                  <div>
                    <p className="text-sm font-medium text-gray-900">{m.name} <span className="text-xs text-gray-400">{m.varietyKey}</span></p>
                    <p className="text-xs text-gray-500">{m.category} · {m.unit}{m.unitCost != null && ` · ₹${m.unitCost}`}{m.gstRate != null && ` · ${m.gstRate}% GST`}{m.hsn && ` · HSN ${m.hsn}`}</p>
                    <p className="text-xs text-gray-400">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold} · ×{m.orderMultiple}{m.preferredVendorId && ` · ${vendorName(m.preferredVendorId)}`}</p>
                  </div>
                  <button onClick={() => { setEditing(m._id); setEditForm({ name: m.name, unitCost: m.unitCost, hsn: m.hsn, gstRate: m.gstRate, countryOfOrigin: m.countryOfOrigin, preferredVendorId: m.preferredVendorId, parLevel: m.parLevel, amberThreshold: m.amberThreshold, redThreshold: m.redThreshold, orderMultiple: m.orderMultiple }) }}
                    className="text-xs text-blue-600 shrink-0 ml-2">Edit</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {items.length === 0 && <p className="text-sm text-gray-400">No raw materials yet.</p>}
    </div>
  )
}
```

- [ ] **Step 2: Register the route in `App.tsx`**

Add the import beside the other page imports:
```tsx
import RawMaterialsConfigPage from './rawmaterials/RawMaterialsConfigPage'
```
Add the route beside `/materials/config` (after line 69):
```tsx
            <Route path="/raw-materials/config" element={<RawMaterialsConfigPage />} />
```

- [ ] **Step 3: Add the Admin nav link in `navItems.ts`**

Add to the `// Admin` block (after the `Packing Materials Config` line). Reuse an already-imported icon — `Wheat` is not imported, so use `Cog` (already imported):
```tsx
  { label: 'Raw Materials Config', path: '/raw-materials/config', icon: Cog, section: 'Admin', roles: ['inventory_manager', 'plant_manager'] },
```

- [ ] **Step 4: Build the frontend**

Run: `cd frontend && npm run build`
Expected: clean build (no TS errors), new chunk emitted.

- [ ] **Step 5: Manual verify**

`./dev.sh`, log in as plant_manager → open the drawer → **Admin → Raw Materials Config** → add a grain with unit cost + GST → it lists. (This page + link satisfies the user's request #1.)

- [ ] **Step 6: Commit**

```bash
git add frontend/src/rawmaterials/RawMaterialsConfigPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(m5): Raw Materials Config page + Admin nav link"
```

---

## Self-Review

**Spec coverage (Slice 1 scope):**
- `RawMaterial` catalog + price fields → Task 1 ✓
- Generalized `MaterialPO(kind:'raw')`, back-compat → Task 2 ✓
- `poPdf` real totals/tax → Tasks 3 (compute) + 4 (render) + 6 (wire) ✓
- Catalog CRUD routes → Task 5 ✓
- Raw PO draft/approve/PDF → Task 6 ✓ (receive correctly deferred to Slice 2)
- Raw Materials Config page + Admin link → Task 7 ✓ (user request #1)
- Tenancy/allowlists/`res.locals` → enforced in every route (Tasks 5–6) ✓

**Placeholder scan:** none — every step has full code/commands.

**Type consistency:** `computePoTotals` (Task 3) returns `PoTotals.lines` with `taxable/cgst/sgst/igst/total`, consumed verbatim in Task 6's PDF wiring; `PoPdfData.totals` (Task 4) matches `{ grandTotal, amountWords }` passed in Task 6. `kind` enum `'packing'|'raw'` consistent across Tasks 2/6.

**Deferral guard (do NOT lose these):**
- **Raw Materials *Stock* page + Inventory nav link = the user's request #2 → Slice 2** (it needs derived on-hand from `RawMaterialLedger`, which Slice 2 introduces). Build it there on the shared `StockView`/`StockCard`+`AdjustmentPanel` framework.
- Raw PO **receive** → Slice 2 (creates `GrainLot` + ledger).

## Remaining M5 slices (plan each when reached)
- **Slice 2 — Inwarding + lots + stock:** `GrainLot`, `RawMaterialLedger`, on-hand/par derivation, raw-PO receive, lot lifecycle, **Raw Materials Stock page + Inventory nav link (user request #2)**.
- **Slice 3 — Vendor-invoice ingestion** (parse → review → confirm).
- **Slice 4 — Recipe + consumption + traceability** (`ProductConfig.grainRecipe`, milling auto-debit, recall).
- **Slice 5 — Yield reconciliation.**

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-06-21-m5-raw-materials-slice1-catalog-po.md`. Two execution options:

1. **Subagent-Driven (recommended)** — fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** — execute tasks in this session with checkpoints.
