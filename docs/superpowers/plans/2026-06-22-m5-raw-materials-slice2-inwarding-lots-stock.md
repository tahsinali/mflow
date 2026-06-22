# M5 Slice 2 — Raw Materials Inwarding + Lots + Stock — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land raw-material **stock** — `GrainLot` (a received batch) + `RawMaterialLedger` (append-only, derive-on-read), inwarding (standalone + PO-linked, with QC), lot lifecycle (close/quarantine), on-hand/status derivation, and a **Raw Materials Stock page + Inventory nav link** (the user's nav request #2).

**Architecture:** Mirrors the shipped packing-materials engine. On-hand and lot-remaining are **derived from the ledger** (single source of truth, no stored balance). The receipt ledger row is written **only when a lot is `open`** — a QC-`hold` lot is created `quarantined` with no ledger row (so quarantined stock never inflates on-hand); its receipt row is written on quarantine **release**. Inwarding/lifecycle DB logic lives in a **testable service** (`services/rawInwarding.ts`, exercised with `mongodb-memory-server`); routes are thin auth+validation wrappers (verified by `tsc` + manual, matching the repo's no-HTTP-harness convention). Reuses `evaluateStatus`/`applyReceipt` from `services/materials.ts` and the `Counter` short-id pattern.

**Tech Stack:** Express 5 + TypeScript + Mongoose; React 19 + Vite + Tailwind v4; Vitest + mongodb-memory-server; lucide-react.

## Global Constraints

- **`orgId` from `res.locals.orgId`**, `createdBy`/`receivedBy`/`closedBy` from `res.locals.uid` — never from `req.body`.
- **Explicit field allowlists** on every `Model.create()` — no `...req.body` spreads.
- **`isTest` defaults:** `GrainLot` and `RawMaterialLedger` default `isTest: false` (mirrors `MaterialLedger`, which defaults `false`). They are not job-keyed in this slice, so the purge never touches them (purge scope = test *jobs* + operational children; see `CLAUDE.md` "Test-data convention"). Job-linked consumption rows arrive in Slice 4.
- **Mongoose route ordering:** literal single-segment routes (e.g. `/lots`, `/inwarding`) MUST be declared ABOVE `/:id` catch-alls. In `rawMaterials.ts` the only `/:id` is `PATCH /:id`; new `/lots*` and `/inwarding` are distinct path prefixes so ordering is safe, but keep all `/lots/*` together.
- **Verify frontend with `npm run build`** (`tsc -b && vite build`), not `tsc --noEmit`.
- **Tests are model/service/pure-function level** with mongodb-memory-server (`src/test/setup.ts`); DB tests call `await connectDB()`, pure tests do not. There is **no supertest/HTTP harness** — route correctness is verified by `tsc --noEmit` + manual/browser steps.
- New backend test files match the glob `src/**/test-*.ts`.
- `/api/raw-materials` is already mounted (Slice 1) — no `index.ts` change needed.

## Scope (this slice only)

**In:** `GrainLot` model; `RawMaterialLedger` model; `rawStock.ts` pure derivations; `assignLotId`; `rawInwarding.ts` service (`recordInwarding`/`closeLot`/`disposeQuarantine`); inwarding + lots + lifecycle routes; enriched catalog `GET /` (on-hand + status); Raw Materials Stock page + **Inventory nav link**; inwarding form + lot actions UI.

**Deferred to later slices (do NOT build here):** vendor-invoice ingestion (Slice 3); `grainRecipe`/`ProductConfig.rawMaterialId`/mode-aware consumption/traceability (Slice 4); yield reconciliation (Slice 5); reactive auto-emission of `low_stock` `SystemFlag` + M3 action-item link (status pills surface low stock visually here; auto-flag is a small follow-up); the QC **photo upload widget** (M4 `PhotoUpload` — capture the `photoPath` field only); auto-`exhausted` on consumption (no consumption path until Slice 4).

## File Structure

- Create `backend/src/models/GrainLot.ts` — a received batch (lot).
- Create `backend/src/models/RawMaterialLedger.ts` — append-only signed movements.
- Create `backend/src/services/rawStock.ts` — pure on-hand / lot-remaining derivations + QC→status.
- Modify `backend/src/services/shortId.ts` — add `assignLotId`.
- Create `backend/src/services/rawInwarding.ts` — `recordInwarding` / `closeLot` / `disposeQuarantine` (DB).
- Modify `backend/src/routes/rawMaterials.ts` — enrich `GET /`; add inwarding + lots + lifecycle routes.
- Create `frontend/src/rawmaterials/api.ts` — stock/lots/inwarding client.
- Create `frontend/src/rawmaterials/RawMaterialsStockPage.tsx` — stock + lots view + write actions.
- Modify `frontend/src/App.tsx` — route `/raw-materials`.
- Modify `frontend/src/nav/navItems.ts` — Inventory link (user request #2).
- Tests: `test-grain-lot-model.ts`, `test-raw-material-ledger-model.ts`, `test-raw-stock.ts`, `test-lot-id.ts`, `test-raw-inwarding.ts`, `test-raw-lot-lifecycle.ts`.

---

### Task 1: `GrainLot` model

**Files:**
- Create: `backend/src/models/GrainLot.ts`
- Test: `backend/src/test-grain-lot-model.ts`

**Interfaces:**
- Produces: `GrainLot` Mongoose model. Fields: `orgId:string`, `rawMaterialId:ObjectId(ref RawMaterial)`, `lotId:string` (e.g. `GRN-WH-001`), `supplierBatchRef?:string`, `vendorId?:ObjectId(ref Vendor)`, `qtyReceived:number`, `status:'open'|'exhausted'|'closed'|'quarantined'` (default `'open'`), `qc:{ moisture?:number, foreignMatter?:number, result:'pass'|'hold', photoPath?:string }`, `poId?:ObjectId(ref MaterialPO)`, `receivedAt:Date`, `receivedBy:string`, `closedReason?:string`, `closedBy?:string`, `isTest:boolean` (default `false`), timestamps.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-grain-lot-model.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'

test('GrainLot defaults: open/pass, isTest false', async () => {
  await connectDB()
  const lot = await GrainLot.create({
    orgId: 'qa', rawMaterialId: new mongoose.Types.ObjectId(), lotId: 'GRN-WH-001',
    qtyReceived: 500, qc: { result: 'pass' }, receivedBy: 'qa',
  })
  assert.equal(lot.get('status'), 'open')
  assert.equal(lot.get('qc').result, 'pass')
  assert.equal(lot.get('isTest'), false)
  assert.equal(lot.get('qtyReceived'), 500)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grain-lot-model.ts`
Expected: FAIL — cannot find module `./models/GrainLot`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/models/GrainLot.ts
import mongoose from 'mongoose'

// One received batch of a raw material ("lot"). qtyReceived is the physical delivery;
// remaining is DERIVED from RawMaterialLedger (Σ delta for this lotId), never stored.
// A QC-hold lot is created `quarantined` with no receipt ledger row until released.
const GrainLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true, index: true },
  lotId: { type: String, required: true },          // human/internal id e.g. 'GRN-WH-001'
  supplierBatchRef: { type: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  qtyReceived: { type: Number, required: true },
  status: { type: String, enum: ['open', 'exhausted', 'closed', 'quarantined'], default: 'open' },
  qc: {
    moisture: { type: Number },
    foreignMatter: { type: Number },
    result: { type: String, enum: ['pass', 'hold'], default: 'pass' },
    photoPath: { type: String },                    // M4 upload widget lands later; field only for now
  },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  receivedAt: { type: Date, default: Date.now },
  receivedBy: { type: String, required: true },
  closedReason: { type: String },
  closedBy: { type: String },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

GrainLotSchema.index({ orgId: 1, rawMaterialId: 1 })
GrainLotSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('GrainLot', GrainLotSchema)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grain-lot-model.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/GrainLot.ts backend/src/test-grain-lot-model.ts
git commit -m "feat(m5): GrainLot model (received batch + QC + status)"
```

---

### Task 2: `RawMaterialLedger` model

**Files:**
- Create: `backend/src/models/RawMaterialLedger.ts`
- Test: `backend/src/test-raw-material-ledger-model.ts`

**Interfaces:**
- Produces: `RawMaterialLedger` Mongoose model. Fields: `orgId:string`, `rawMaterialId:ObjectId(ref RawMaterial)`, `lotId:string`, `delta:number` (+receipt/stock_in, −consumption/write_off), `reason:'receipt'|'consumption'|'write_off'|'stock_in'|'adjustment'`, `jobId?:ObjectId`, `poId?:ObjectId`, `note?:string`, `createdBy:string`, `isTest:boolean` (default `false`), timestamps. On-hand(material) = Σ delta over its lots; lot remaining = Σ delta for that `lotId`.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-raw-material-ledger-model.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterialLedger from './models/RawMaterialLedger'

test('RawMaterialLedger: required fields, isTest false default', async () => {
  await connectDB()
  const row = await RawMaterialLedger.create({
    orgId: 'qa', rawMaterialId: new mongoose.Types.ObjectId(), lotId: 'GRN-WH-001',
    delta: 500, reason: 'receipt', createdBy: 'qa',
  })
  assert.equal(row.get('delta'), 500)
  assert.equal(row.get('reason'), 'receipt')
  assert.equal(row.get('isTest'), false)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-material-ledger-model.ts`
Expected: FAIL — cannot find module `./models/RawMaterialLedger`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/models/RawMaterialLedger.ts
import mongoose from 'mongoose'

// Append-only signed movements for raw materials. On-hand(material) = Σ delta over its lots;
// lot remaining = Σ delta for that lotId. Never updated/deleted. Mirrors MaterialLedger.
const RawMaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true, index: true },
  lotId: { type: String, required: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'write_off', 'stock_in', 'adjustment'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  note: { type: String },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

RawMaterialLedgerSchema.index({ orgId: 1, rawMaterialId: 1 })
RawMaterialLedgerSchema.index({ orgId: 1, lotId: 1 })
export default mongoose.model('RawMaterialLedger', RawMaterialLedgerSchema)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-material-ledger-model.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/RawMaterialLedger.ts backend/src/test-raw-material-ledger-model.ts
git commit -m "feat(m5): RawMaterialLedger model (append-only, derive-on-read)"
```

---

### Task 3: `rawStock.ts` pure derivations

**Files:**
- Create: `backend/src/services/rawStock.ts`
- Test: `backend/src/test-raw-stock.ts`

**Interfaces:**
- Produces:
  ```typescript
  export function computeOnHandByMaterial(deltas: { rawMaterialId: string; delta: number }[]): Record<string, number>
  export function computeRemainingByLot(deltas: { lotId: string; delta: number }[]): Record<string, number>
  export function lotStatusFromQc(result: 'pass' | 'hold'): 'open' | 'quarantined'
  ```
  `computeOnHandByMaterial` sums signed deltas keyed by `rawMaterialId`; `computeRemainingByLot` sums keyed by `lotId`; `lotStatusFromQc` maps `hold → quarantined`, else `open`. (Status pills reuse `evaluateStatus` from `services/materials.ts` at the route — not redefined here.)

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-raw-stock.ts
import { test } from 'vitest'
import assert from 'assert'
import { computeOnHandByMaterial, computeRemainingByLot, lotStatusFromQc } from './services/rawStock'

test('rawStock pure derivations', () => {
  // on-hand per material = Σ signed deltas
  const oh = computeOnHandByMaterial([
    { rawMaterialId: 'wheat', delta: 500 },   // receipt lot A
    { rawMaterialId: 'wheat', delta: 300 },   // receipt lot B
    { rawMaterialId: 'wheat', delta: -200 },  // consumption
    { rawMaterialId: 'maize', delta: 100 },
  ])
  assert.equal(oh.wheat, 600)
  assert.equal(oh.maize, 100)

  // remaining per lot = Σ delta for that lotId
  const rem = computeRemainingByLot([
    { lotId: 'GRN-WH-001', delta: 500 },
    { lotId: 'GRN-WH-001', delta: -200 },
    { lotId: 'GRN-WH-002', delta: 300 },
  ])
  assert.equal(rem['GRN-WH-001'], 300)
  assert.equal(rem['GRN-WH-002'], 300)

  // QC → lot status
  assert.equal(lotStatusFromQc('pass'), 'open')
  assert.equal(lotStatusFromQc('hold'), 'quarantined')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-stock.ts`
Expected: FAIL — cannot find module `./services/rawStock`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/rawStock.ts
// Pure derivations for raw-material stock. Single source of truth = RawMaterialLedger.
// (Threshold status reuses evaluateStatus from ./materials — not duplicated here.)

export function computeOnHandByMaterial(deltas: { rawMaterialId: string; delta: number }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.rawMaterialId] = (out[d.rawMaterialId] ?? 0) + d.delta
  return out
}

export function computeRemainingByLot(deltas: { lotId: string; delta: number }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.lotId] = (out[d.lotId] ?? 0) + d.delta
  return out
}

// A QC hold parks the lot quarantined (no receipt ledger row until released); a pass opens it.
export function lotStatusFromQc(result: 'pass' | 'hold'): 'open' | 'quarantined' {
  return result === 'hold' ? 'quarantined' : 'open'
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-stock.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawStock.ts backend/src/test-raw-stock.ts
git commit -m "feat(m5): rawStock pure derivations (on-hand, lot-remaining, QC status)"
```

---

### Task 4: `assignLotId` short-id helper

**Files:**
- Modify: `backend/src/services/shortId.ts` (append `assignLotId`)
- Test: `backend/src/test-lot-id.ts`

**Interfaces:**
- Consumes: existing `varietyCode(variety)` and `Counter` from `shortId.ts`.
- Produces: `export async function assignLotId(orgId: string, varietyKey: string | null | undefined): Promise<string>` → `GRN-<CODE>-<seq3>` (e.g. `GRN-WH-001`), atomic per `(org, code)`, **not** daily-reset (lots persist across days). `seq3` is zero-padded to 3 digits.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-lot-id.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { assignLotId } from './services/shortId'

test('assignLotId: GRN-<code>-<seq3>, increments per org+code', async () => {
  await connectDB()
  const a = await assignLotId('qa', 'wheat')
  const b = await assignLotId('qa', 'wheat')
  assert.equal(a, 'GRN-WH-001')
  assert.equal(b, 'GRN-WH-002')
  // different variety → own sequence
  const c = await assignLotId('qa', 'maize')
  assert.equal(c, 'GRN-MZ-001')
  // different org → isolated
  const d = await assignLotId('other', 'wheat')
  assert.equal(d, 'GRN-WH-001')
})
```

> Note: `maize` is not in the explicit `VARIETY_CODE` map, so `varietyCode('maize')` returns the first two alpha chars upper = `MA`. **Correct the expectation to `GRN-MA-001`** before running (the map has no `maize`). Adjust the assert to `GRN-MA-001`.

- [ ] **Step 2: Fix the test expectation, then run to verify it fails**

Change the `maize` assert to `assert.equal(c, 'GRN-MA-001')`.
Run: `cd backend && npx vitest run src/test-lot-id.ts`
Expected: FAIL — `assignLotId` is not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/shortId.ts` (after `assignShortId`):

```typescript
// Stable, monotonic lot id like "GRN-WH-001" for a received batch. Atomic per (org, variety code).
// Not daily-reset — lots persist across days. Pads the sequence to 3 digits.
export async function assignLotId(orgId: string, varietyKey: string | null | undefined): Promise<string> {
  const code = varietyCode(varietyKey)
  const key = `lotid:${orgId}:${code}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `GRN-${code}-${String(c.get('seq')).padStart(3, '0')}`
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-lot-id.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/shortId.ts backend/src/test-lot-id.ts
git commit -m "feat(m5): assignLotId short-id helper (GRN-<code>-<seq>)"
```

---

### Task 5: `rawInwarding.recordInwarding` service

**Files:**
- Create: `backend/src/services/rawInwarding.ts`
- Test: `backend/src/test-raw-inwarding.ts`

**Interfaces:**
- Consumes: `RawMaterial`, `GrainLot`, `RawMaterialLedger`, `MaterialPO`, `assignLotId` (Task 4), `applyReceipt` from `services/materials.ts`.
- Produces:
  ```typescript
  export interface InwardingInput {
    orgId: string; createdBy: string; rawMaterialId: string; qtyReceived: number
    vendorId?: string; supplierBatchRef?: string
    qc?: { moisture?: number; foreignMatter?: number; result?: 'pass' | 'hold'; photoPath?: string }
    poId?: string; lineIndex?: number
  }
  export interface InwardingResult { _id: string; lotId: string; status: 'open' | 'quarantined' }
  export async function recordInwarding(input: InwardingInput): Promise<InwardingResult>
  ```
  Throws `Error` with `.message` codes: `invalid_value` (qty ≤ 0), `raw_material_not_found`, `po_not_receivable`. Behavior: resolves the material (org-scoped) → `lotId` via `assignLotId(orgId, material.varietyKey)` → status from `qc.result` (`hold → quarantined`, else `open`) → creates the `GrainLot` → writes a `receipt` ledger row **only when status is `open`** → if `poId`+`lineIndex` given, advances that PO line's `qtyReceived` and recomputes PO status via `applyReceipt` (PO line advances regardless of QC — goods physically received).

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-raw-inwarding.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import MaterialPO from './models/MaterialPO'
import { recordInwarding } from './services/rawInwarding'
import { computeOnHandByMaterial } from './services/rawStock'

async function makeMaterial() {
  return RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'wheat', createdBy: 'qa' })
}

test('standalone inwarding (QC pass) → open lot + receipt row + on-hand', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 500, supplierBatchRef: 'SB-1', qc: { moisture: 11, result: 'pass' } })
  assert.equal(r.status, 'open')
  assert.match(r.lotId, /^GRN-WH-\d{3}$/)
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.status, 'open')
  assert.equal(lot!.qtyReceived, 500)
  const rows = await RawMaterialLedger.find({ orgId: 'qa', lotId: r.lotId }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, 500)
  assert.equal(rows[0].reason, 'receipt')
  const oh = computeOnHandByMaterial(
    (await RawMaterialLedger.find({ orgId: 'qa' }).select('rawMaterialId delta').lean())
      .map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta })))
  assert.equal(oh[String(m._id)], 500)
})

test('QC hold → quarantined lot, NO ledger row (not in on-hand)', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 400, qc: { result: 'hold' } })
  assert.equal(r.status, 'quarantined')
  const rows = await RawMaterialLedger.find({ orgId: 'qa', lotId: r.lotId }).lean()
  assert.equal(rows.length, 0)
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.qtyReceived, 400)   // physical qty recorded on the doc
})

test('PO-linked inwarding advances the PO line + status', async () => {
  await connectDB()
  const m = await makeMaterial()
  const po = await MaterialPO.create({ orgId: 'qa', vendorId: new mongoose.Types.ObjectId(),
    kind: 'raw', poNumber: 'RM-T', createdBy: 'qa', status: 'approved',
    lines: [{ materialId: m._id, qtyOrdered: 1000 }] })
  // partial
  await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 600, qc: { result: 'pass' }, poId: String(po._id), lineIndex: 0 })
  let fresh = await MaterialPO.findById(po._id).lean()
  assert.equal(fresh!.lines[0].qtyReceived, 600)
  assert.equal(fresh!.status, 'partially_received')
  // remainder → received
  await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 400, qc: { result: 'pass' }, poId: String(po._id), lineIndex: 0 })
  fresh = await MaterialPO.findById(po._id).lean()
  assert.equal(fresh!.lines[0].qtyReceived, 1000)
  assert.equal(fresh!.status, 'received')
})

test('invalid qty and unknown material throw', async () => {
  await connectDB()
  const m = await makeMaterial()
  await assert.rejects(recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 0 }),
    /invalid_value/)
  await assert.rejects(recordInwarding({ orgId: 'qa', createdBy: 'qa',
    rawMaterialId: String(new mongoose.Types.ObjectId()), qtyReceived: 100 }), /raw_material_not_found/)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-inwarding.ts`
Expected: FAIL — cannot find module `./services/rawInwarding`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/rawInwarding.ts
import RawMaterial from '../models/RawMaterial'
import GrainLot from '../models/GrainLot'
import RawMaterialLedger from '../models/RawMaterialLedger'
import MaterialPO from '../models/MaterialPO'
import { assignLotId } from './shortId'
import { applyReceipt } from './materials'
import { lotStatusFromQc } from './rawStock'

export interface InwardingInput {
  orgId: string; createdBy: string; rawMaterialId: string; qtyReceived: number
  vendorId?: string; supplierBatchRef?: string
  qc?: { moisture?: number; foreignMatter?: number; result?: 'pass' | 'hold'; photoPath?: string }
  poId?: string; lineIndex?: number
}
export interface InwardingResult { _id: string; lotId: string; status: 'open' | 'quarantined' }

const RECEIVABLE = ['approved', 'sent', 'partially_received']

// Record a delivery: create a lot + (for an open lot) a receipt ledger row, optionally advancing
// a linked raw PO line. A QC hold parks the lot quarantined with no ledger row until released.
export async function recordInwarding(input: InwardingInput): Promise<InwardingResult> {
  const qty = Math.max(0, Number(input.qtyReceived) || 0)
  if (qty <= 0) throw new Error('invalid_value')
  const material = await RawMaterial.findOne({ _id: input.rawMaterialId, orgId: input.orgId }).lean()
  if (!material) throw new Error('raw_material_not_found')

  const result: 'pass' | 'hold' = input.qc?.result === 'hold' ? 'hold' : 'pass'
  const status = lotStatusFromQc(result)
  const lotId = await assignLotId(input.orgId, (material as any).varietyKey)

  const lot = await GrainLot.create({
    orgId: input.orgId, rawMaterialId: input.rawMaterialId, lotId,
    supplierBatchRef: input.supplierBatchRef || undefined,
    vendorId: input.vendorId || undefined,
    qtyReceived: qty, status,
    qc: { moisture: input.qc?.moisture, foreignMatter: input.qc?.foreignMatter,
      result, photoPath: input.qc?.photoPath || undefined },
    poId: input.poId || undefined, receivedAt: new Date(), receivedBy: input.createdBy,
  })

  // Ledger row only for available (open) stock; quarantined writes nothing until released.
  if (status === 'open') {
    await RawMaterialLedger.create({
      orgId: input.orgId, rawMaterialId: input.rawMaterialId, lotId, delta: qty,
      reason: 'receipt', poId: input.poId || undefined, createdBy: input.createdBy,
    })
  }

  // PO-linked: advance the line (physical receipt regardless of QC) + recompute PO status.
  if (input.poId && input.lineIndex != null) {
    const po = await MaterialPO.findOne({ _id: input.poId, orgId: input.orgId, kind: 'raw' })
    if (!po || !RECEIVABLE.includes(po.get('status'))) throw new Error('po_not_receivable')
    const lines = (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived }))
    const applied = applyReceipt(lines, { [Number(input.lineIndex)]: qty })
    ;(po.get('lines') as any[]).forEach((l, i) => { l.qtyReceived = applied.lines[i].qtyReceived })
    po.set('status', applied.status)
    await po.save()
  }

  return { _id: String(lot._id), lotId, status }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-inwarding.ts`
Expected: PASS (all 4 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawInwarding.ts backend/src/test-raw-inwarding.ts
git commit -m "feat(m5): recordInwarding service (lot + receipt + PO-linked receive)"
```

---

### Task 6: `rawInwarding` lot lifecycle (`closeLot` + `disposeQuarantine`)

**Files:**
- Modify: `backend/src/services/rawInwarding.ts` (append)
- Test: `backend/src/test-raw-lot-lifecycle.ts`

**Interfaces:**
- Consumes: `GrainLot`, `RawMaterialLedger`, `computeRemainingByLot` (Task 3).
- Produces:
  ```typescript
  export async function closeLot(opts: { orgId: string; lotDocId: string; closedReason?: string; closedBy: string }): Promise<void>
  export async function disposeQuarantine(opts: { orgId: string; lotDocId: string; decision: 'release' | 'reject'; by: string }): Promise<void>
  ```
  `closeLot`: lot must be `open` (else throws `lot_not_open`); writes a `write_off` row for the remaining (Σ ledger for the lot, if > 0) and sets status `closed` + `closedReason`/`closedBy`. `disposeQuarantine`: lot must be `quarantined` (else throws `lot_not_quarantined`); `release` → writes the `receipt` row for `qtyReceived` and sets status `open`; `reject` → sets status `closed`, `closedReason: 'qc_reject'`, `closedBy` (no ledger row). Both throw `lot_not_found` when missing/out-of-org.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-raw-lot-lifecycle.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { recordInwarding, closeLot, disposeQuarantine } from './services/rawInwarding'
import { computeRemainingByLot } from './services/rawStock'

async function makeMaterial() {
  return RawMaterial.create({ orgId: 'qa', name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })
}
async function remaining(lotId: string) {
  const d = await RawMaterialLedger.find({ orgId: 'qa', lotId }).select('lotId delta').lean()
  return computeRemainingByLot(d.map(x => ({ lotId: x.lotId, delta: x.delta })))[lotId] ?? 0
}

test('closeLot writes write_off remainder + closes; only open lots', async () => {
  await connectDB()
  const m = await makeMaterial()
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 500, qc: { result: 'pass' } })
  await closeLot({ orgId: 'qa', lotDocId: r._id, closedReason: 'spoiled', closedBy: 'qa' })
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.status, 'closed')
  assert.equal(lot!.closedReason, 'spoiled')
  assert.equal(await remaining(r.lotId), 0)   // write_off -500 cancels receipt +500
  // closing again fails (not open)
  await assert.rejects(closeLot({ orgId: 'qa', lotDocId: r._id, closedBy: 'qa' }), /lot_not_open/)
})

test('disposeQuarantine release → open + receipt; reject → closed, no ledger', async () => {
  await connectDB()
  const m = await makeMaterial()
  const held = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 300, qc: { result: 'hold' } })
  assert.equal(held.status, 'quarantined')
  assert.equal(await remaining(held.lotId), 0)
  await disposeQuarantine({ orgId: 'qa', lotDocId: held._id, decision: 'release', by: 'qa' })
  let lot = await GrainLot.findById(held._id).lean()
  assert.equal(lot!.status, 'open')
  assert.equal(await remaining(held.lotId), 300)   // receipt written on release

  const held2 = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id), qtyReceived: 200, qc: { result: 'hold' } })
  await disposeQuarantine({ orgId: 'qa', lotDocId: held2._id, decision: 'reject', by: 'qa' })
  lot = await GrainLot.findById(held2._id).lean()
  assert.equal(lot!.status, 'closed')
  assert.equal(lot!.closedReason, 'qc_reject')
  assert.equal(await remaining(held2.lotId), 0)    // never entered available stock
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-lot-lifecycle.ts`
Expected: FAIL — `closeLot`/`disposeQuarantine` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/rawInwarding.ts` (add `computeRemainingByLot` to the `./rawStock` import):

```typescript
// add to the existing rawStock import:
import { lotStatusFromQc, computeRemainingByLot } from './rawStock'

// Close an open lot: write off any remainder, then mark closed. Remaining is derived from the ledger.
export async function closeLot(opts: { orgId: string; lotDocId: string; closedReason?: string; closedBy: string }): Promise<void> {
  const lot = await GrainLot.findOne({ _id: opts.lotDocId, orgId: opts.orgId })
  if (!lot) throw new Error('lot_not_found')
  if (lot.get('status') !== 'open') throw new Error('lot_not_open')
  const lotId = lot.get('lotId') as string
  const deltas = await RawMaterialLedger.find({ orgId: opts.orgId, lotId }).select('lotId delta').lean()
  const remaining = computeRemainingByLot(deltas.map(d => ({ lotId: d.lotId, delta: d.delta })))[lotId] ?? 0
  if (remaining > 0) {
    await RawMaterialLedger.create({
      orgId: opts.orgId, rawMaterialId: lot.get('rawMaterialId'), lotId, delta: -remaining,
      reason: 'write_off', note: opts.closedReason, createdBy: opts.closedBy,
    })
  }
  lot.set('status', 'closed')
  lot.set('closedReason', opts.closedReason)
  lot.set('closedBy', opts.closedBy)
  await lot.save()
}

// Resolve a quarantined lot: release (write the held receipt → open) or reject (close, no ledger).
export async function disposeQuarantine(opts: { orgId: string; lotDocId: string; decision: 'release' | 'reject'; by: string }): Promise<void> {
  const lot = await GrainLot.findOne({ _id: opts.lotDocId, orgId: opts.orgId })
  if (!lot) throw new Error('lot_not_found')
  if (lot.get('status') !== 'quarantined') throw new Error('lot_not_quarantined')
  if (opts.decision === 'release') {
    await RawMaterialLedger.create({
      orgId: opts.orgId, rawMaterialId: lot.get('rawMaterialId'), lotId: lot.get('lotId'),
      delta: lot.get('qtyReceived'), reason: 'receipt', poId: lot.get('poId') || undefined, createdBy: opts.by,
    })
    lot.set('status', 'open')
  } else {
    lot.set('status', 'closed')
    lot.set('closedReason', 'qc_reject')
    lot.set('closedBy', opts.by)
  }
  await lot.save()
}
```

> Replace the existing `import { lotStatusFromQc } from './rawStock'` line from Task 5 with the combined import shown above (do not leave two imports from `./rawStock`).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-lot-lifecycle.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawInwarding.ts backend/src/test-raw-lot-lifecycle.ts
git commit -m "feat(m5): lot lifecycle — closeLot + disposeQuarantine (release/reject)"
```

---

### Task 7: Routes — enriched catalog + inwarding + lots + lifecycle

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts`

**Interfaces:**
- Consumes: `GrainLot`, `RawMaterialLedger`, `recordInwarding`/`closeLot`/`disposeQuarantine` (Tasks 5–6), `computeOnHandByMaterial`/`computeRemainingByLot` (Task 3), `evaluateStatus` from `services/materials.ts`.
- Produces HTTP (all org-scoped, `requireAuth`): enriched `GET /` (adds `onHand` + `status`); `GET /lots?status=` (lots + derived `remaining` + `materialName`); `POST /inwarding`; `POST /lots/:id/close`; `POST /lots/:id/quarantine` (`{ decision }`). Roles: read = `READ_ROLES`; write = `INV_ROLES`.

No HTTP harness exists; service logic is already unit-tested (Tasks 5–6). Verify routes with `tsc --noEmit` + manual.

- [ ] **Step 1: Add imports at the top of `rawMaterials.ts`**

Below the existing imports add:

```typescript
import GrainLot from '../models/GrainLot'
import RawMaterialLedger from '../models/RawMaterialLedger'
import { evaluateStatus } from '../services/materials'
import { computeOnHandByMaterial, computeRemainingByLot } from '../services/rawStock'
import { recordInwarding, closeLot, disposeQuarantine } from '../services/rawInwarding'
```

- [ ] **Step 2: Enrich the existing `GET /` with on-hand + status**

Replace the body of the existing `router.get('/', …)` handler (Slice 1 version that returns plain `items`) with:

```typescript
router.get('/', requireAuth, async (_req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const [materials, deltas] = await Promise.all([
      RawMaterial.find({ orgId, active: true }).sort({ name: 1 }).lean(),
      RawMaterialLedger.find({ orgId }).select('rawMaterialId delta').lean(),
    ])
    const onHand = computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta })))
    const items = materials.map(m => {
      const oh = onHand[String(m._id)] ?? 0
      return { ...m, onHand: oh, status: evaluateStatus(oh, m.amberThreshold, m.redThreshold) }
    })
    res.json({ items })
  } catch (err) {
    console.error('[raw-materials get]', err)
    res.status(400).json({ error: 'raw_materials_failed' })
  }
})
```

- [ ] **Step 3: Add lots + inwarding + lifecycle routes (before `export default router`)**

```typescript
// List lots with derived remaining + material name. Optional ?status= filter.
router.get('/lots', requireAuth, async (req, res) => {
  if (!READ_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const q: Record<string, unknown> = { orgId }
    const status = String(req.query.status || '')
    if (['open', 'exhausted', 'closed', 'quarantined'].includes(status)) q.status = status
    const [lots, deltas, materials] = await Promise.all([
      GrainLot.find(q).sort({ createdAt: -1 }).lean(),
      RawMaterialLedger.find({ orgId }).select('lotId delta').lean(),
      RawMaterial.find({ orgId }).select('name').lean(),
    ])
    const remaining = computeRemainingByLot(deltas.map(d => ({ lotId: d.lotId, delta: d.delta })))
    const nameById = new Map(materials.map(m => [String(m._id), m.name as string]))
    const items = lots.map(l => ({
      ...l,
      materialName: nameById.get(String(l.rawMaterialId)) ?? '—',
      remaining: remaining[l.lotId] ?? 0,
    }))
    res.json({ items })
  } catch (err) {
    console.error('[raw lots list]', err)
    res.status(400).json({ error: 'raw_lots_failed' })
  }
})

// Record a delivery (standalone or PO-linked). Creates a lot (+ receipt row when open).
router.post('/inwarding', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    const result = await recordInwarding({
      orgId: res.locals.orgId, createdBy: res.locals.uid,
      rawMaterialId: String(b.rawMaterialId || ''), qtyReceived: Number(b.qtyReceived),
      vendorId: b.vendorId || undefined, supplierBatchRef: b.supplierBatchRef || undefined,
      qc: b.qc ? { moisture: b.qc.moisture != null ? Number(b.qc.moisture) : undefined,
        foreignMatter: b.qc.foreignMatter != null ? Number(b.qc.foreignMatter) : undefined,
        result: b.qc.result === 'hold' ? 'hold' : 'pass' } : undefined,
      poId: b.poId || undefined, lineIndex: b.lineIndex != null ? Number(b.lineIndex) : undefined,
    })
    res.json(result)
  } catch (err: any) {
    const code = err?.message
    if (['invalid_value', 'raw_material_not_found', 'po_not_receivable'].includes(code))
      return res.status(code === 'invalid_value' ? 400 : 409).json({ error: code })
    console.error('[raw inwarding]', err)
    res.status(400).json({ error: 'raw_inwarding_failed' })
  }
})

router.post('/lots/:id/close', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    await closeLot({ orgId: res.locals.orgId, lotDocId: req.params.id,
      closedReason: req.body?.closedReason || undefined, closedBy: res.locals.uid })
    res.json({ ok: true })
  } catch (err: any) {
    const code = err?.message
    if (code === 'lot_not_found') return res.status(404).json({ error: code })
    if (code === 'lot_not_open') return res.status(409).json({ error: code })
    console.error('[raw lot close]', err)
    res.status(400).json({ error: 'raw_lot_close_failed' })
  }
})

router.post('/lots/:id/quarantine', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const decision = req.body?.decision
  if (decision !== 'release' && decision !== 'reject') return res.status(400).json({ error: 'invalid_value' })
  try {
    await disposeQuarantine({ orgId: res.locals.orgId, lotDocId: req.params.id, decision, by: res.locals.uid })
    res.json({ ok: true })
  } catch (err: any) {
    const code = err?.message
    if (code === 'lot_not_found') return res.status(404).json({ error: code })
    if (code === 'lot_not_quarantined') return res.status(409).json({ error: code })
    console.error('[raw lot quarantine]', err)
    res.status(400).json({ error: 'raw_lot_quarantine_failed' })
  }
})
```

> Route-ordering check: `/lots` and `/lots/:id/*` are distinct from `PATCH /:id` (different path prefix), and the existing `/po/*` routes are unaffected. Keep all `/lots*` declarations grouped together.

- [ ] **Step 4: Type-check + full test run**

Run: `cd backend && npx tsc --noEmit` → clean.
Then: `cd backend && npx vitest run` → all green (Tasks 1–6 suites + existing).

- [ ] **Step 5: Manual verify (dev server, logged in as inventory_manager or plant_manager)**

```bash
# create a raw material first via /raw-materials/config (Slice 1), then:
curl -X POST localhost:4000/api/raw-materials/inwarding -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  -d '{"rawMaterialId":"<id>","qtyReceived":500,"supplierBatchRef":"SB-1","qc":{"moisture":11,"result":"pass"}}'
curl localhost:4000/api/raw-materials/lots -H "Authorization: Bearer <token>"   # lot appears, remaining 500
curl localhost:4000/api/raw-materials -H "Authorization: Bearer <token>"        # material onHand 500, status ok/amber/red
```
Expected: open lot with `remaining: 500`; the catalog shows `onHand: 500` + a `status`.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/rawMaterials.ts
git commit -m "feat(m5): raw stock routes — enriched catalog + inwarding + lots + lifecycle"
```

---

### Task 8: Frontend — stock API client + Raw Materials Stock page (read) + Inventory nav link

**Files:**
- Create: `frontend/src/rawmaterials/api.ts`
- Create: `frontend/src/rawmaterials/RawMaterialsStockPage.tsx`
- Modify: `frontend/src/App.tsx` (import + `/raw-materials` route)
- Modify: `frontend/src/nav/navItems.ts` (Inventory link — **user request #2**)

**Interfaces:**
- Consumes: `apiGet`/`apiPost` from `../api/client`; `GET /raw-materials` (enriched), `GET /raw-materials/lots`, `POST /raw-materials/inwarding`, `POST /raw-materials/lots/:id/close`, `POST /raw-materials/lots/:id/quarantine`, `GET /materials/vendors` (shared).
- Produces: typed client functions + a read-only stock+lots page. (The write forms in Task 9 reuse this same `api.ts`.)

- [ ] **Step 1: Create the API client**

```tsx
// frontend/src/rawmaterials/api.ts
import { apiGet, apiPost } from '../api/client'

export type StockStatus = 'ok' | 'amber' | 'red' | 'out'
export interface RawMaterialStock {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  onHand: number; status: StockStatus
  parLevel: number; amberThreshold: number; redThreshold: number
}
export type LotStatus = 'open' | 'exhausted' | 'closed' | 'quarantined'
export interface GrainLot {
  _id: string; lotId: string; materialName: string; rawMaterialId: string
  qtyReceived: number; remaining: number; status: LotStatus
  supplierBatchRef?: string; qc?: { moisture?: number; foreignMatter?: number; result: 'pass' | 'hold' }
  receivedAt?: string; closedReason?: string
}
export interface Vendor { _id: string; name: string }

export const getRawStock = () => apiGet<{ items: RawMaterialStock[] }>('/raw-materials')
export const getLots = (status?: string) =>
  apiGet<{ items: GrainLot[] }>(`/raw-materials/lots${status ? `?status=${status}` : ''}`)
export const getVendors = () => apiGet<{ vendors: Vendor[] }>('/materials/vendors')

export interface InwardingBody {
  rawMaterialId: string; qtyReceived: number; vendorId?: string; supplierBatchRef?: string
  qc?: { moisture?: number; foreignMatter?: number; result: 'pass' | 'hold' }
  poId?: string; lineIndex?: number
}
export const recordInwarding = (body: InwardingBody) =>
  apiPost<{ _id: string; lotId: string; status: LotStatus }>('/raw-materials/inwarding', body)
export const closeLot = (id: string, closedReason?: string) =>
  apiPost(`/raw-materials/lots/${id}/close`, { closedReason })
export const disposeQuarantine = (id: string, decision: 'release' | 'reject') =>
  apiPost(`/raw-materials/lots/${id}/quarantine`, { decision })
```

- [ ] **Step 2: Create the stock page (read-only this task; Task 9 adds the write panels)**

```tsx
// frontend/src/rawmaterials/RawMaterialsStockPage.tsx
import { useEffect, useState } from 'react'
import { getRawStock, getLots, type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus } from './api'

function StatusPill({ status }: { status: StockStatus }) {
  const map: Record<StockStatus, string> = {
    ok: 'bg-gray-100 text-gray-600', amber: 'bg-amber-100 text-amber-700',
    red: 'bg-red-100 text-red-700', out: 'bg-red-100 text-red-700 font-bold',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}
function LotPill({ status }: { status: LotStatus }) {
  const map: Record<LotStatus, string> = {
    open: 'bg-green-100 text-green-700', exhausted: 'bg-gray-100 text-gray-500',
    closed: 'bg-gray-100 text-gray-400', quarantined: 'bg-amber-100 text-amber-700',
  }
  return <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${map[status]}`}>{status}</span>
}

export default function RawMaterialsStockPage() {
  const [materials, setMaterials] = useState<RawMaterialStock[]>([])
  const [lots, setLots] = useState<GrainLot[]>([])
  const [err, setErr] = useState<string | null>(null)

  const load = async () => {
    try {
      const [s, l] = await Promise.all([getRawStock(), getLots()])
      setMaterials(s.items); setLots(l.items)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
  useEffect(() => { load() }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Raw Materials Stock</h1>
      {err && <p className="text-xs text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">On hand</p>
        {materials.length === 0 && <p className="text-sm text-gray-400">No raw materials yet.</p>}
        {materials.map(m => (
          <div key={m._id} className="flex justify-between items-center py-2 border-t first:border-t-0">
            <div>
              <p className="text-sm font-medium text-gray-900">{m.name} <span className="text-xs text-gray-400">{m.varietyKey}</span></p>
              <p className="text-[11px] text-gray-400">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold}</p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-lg font-bold">{Math.round(m.onHand)}</span>
              <span className="text-xs text-gray-400">{m.unit}</span>
              <StatusPill status={m.status} />
            </div>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">Lots</p>
        {lots.length === 0 && <p className="text-sm text-gray-400">No lots yet.</p>}
        {lots.map(l => (
          <div key={l._id} className="flex justify-between items-center py-2 border-t first:border-t-0">
            <div>
              <p className="text-sm font-medium text-gray-900">{l.lotId} <span className="text-xs text-gray-400">{l.materialName}</span></p>
              <p className="text-[11px] text-gray-400">
                recv {Math.round(l.qtyReceived)} · remaining {Math.round(l.remaining)}
                {l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                {l.qc?.moisture != null ? ` · moist ${l.qc.moisture}` : ''}
              </p>
            </div>
            <LotPill status={l.status} />
          </div>
        ))}
      </div>
    </div>
  )
}
```

- [ ] **Step 3: Register the route in `App.tsx`**

Add the import beside the other rawmaterials import (line ~19):
```tsx
import RawMaterialsStockPage from './rawmaterials/RawMaterialsStockPage'
```
Add the route beside `/raw-materials/config` (after line 72):
```tsx
            <Route path="/raw-materials" element={<RawMaterialsStockPage />} />
```

- [ ] **Step 4: Add the Inventory nav link in `navItems.ts`**

In the `// Inventory` block, after the `Packing Material POs` line, add (reuse the already-imported `Boxes` icon):
```tsx
  { label: 'Raw Materials Stock', path: '/raw-materials', icon: Boxes, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },
```

- [ ] **Step 5: Build the frontend**

Run: `cd frontend && npm run build`
Expected: clean build (no TS errors), new chunk emitted.

- [ ] **Step 6: Manual verify**

`./dev.sh`, log in as inventory_manager → drawer → **Inventory → Raw Materials Stock** → on-hand + lots render (after recording an inwarding in Task 9 or via curl from Task 7). This page + link satisfies the user's nav request #2.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/rawmaterials/api.ts frontend/src/rawmaterials/RawMaterialsStockPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(m5): Raw Materials Stock page (read) + Inventory nav link"
```

---

### Task 9: Frontend — inwarding form + lot lifecycle actions

**Files:**
- Modify: `frontend/src/rawmaterials/RawMaterialsStockPage.tsx` (add the write panels + actions)

**Interfaces:**
- Consumes: `recordInwarding`, `closeLot`, `disposeQuarantine`, `getVendors` from `./api` (Task 8).
- Produces: an inwarding form (material, qty, vendor, supplier batch ref, QC moisture/foreign-matter + pass/hold) and per-lot actions (open lot → Close; quarantined lot → Release/Reject), all reloading on success.

- [ ] **Step 1: Extend the imports + state**

Change the import line to include the write helpers, vendor type, and `getVendors`:

```tsx
import { useEffect, useState } from 'react'
import {
  getRawStock, getLots, getVendors, recordInwarding, closeLot, disposeQuarantine,
  type RawMaterialStock, type GrainLot, type StockStatus, type LotStatus, type Vendor,
} from './api'
```

Add inside the component, after the existing `useState` declarations:

```tsx
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState({ rawMaterialId: '', qtyReceived: '', vendorId: '', supplierBatchRef: '', moisture: '', foreignMatter: '', result: 'pass' as 'pass' | 'hold' })
  const [saving, setSaving] = useState(false)
```

- [ ] **Step 2: Load vendors + add the action handlers**

Replace the existing `load` function body so it also fetches vendors:

```tsx
  const load = async () => {
    try {
      const [s, l, v] = await Promise.all([getRawStock(), getLots(), getVendors()])
      setMaterials(s.items); setLots(l.items); setVendors(v.vendors)
    } catch { setErr("Couldn't load raw-material stock.") }
  }
```

Add these handlers after `load`:

```tsx
  const submitInwarding = async () => {
    setErr(null)
    if (!form.rawMaterialId || !(Number(form.qtyReceived) > 0)) { setErr('Pick a material and a positive qty.'); return }
    setSaving(true)
    try {
      await recordInwarding({
        rawMaterialId: form.rawMaterialId, qtyReceived: Number(form.qtyReceived),
        vendorId: form.vendorId || undefined, supplierBatchRef: form.supplierBatchRef.trim() || undefined,
        qc: { moisture: form.moisture === '' ? undefined : Number(form.moisture),
          foreignMatter: form.foreignMatter === '' ? undefined : Number(form.foreignMatter), result: form.result },
      })
      setForm({ rawMaterialId: '', qtyReceived: '', vendorId: '', supplierBatchRef: '', moisture: '', foreignMatter: '', result: 'pass' })
      await load()
    } catch { setErr("Couldn't record inwarding — check your permissions.") } finally { setSaving(false) }
  }
  const onClose = async (id: string) => { try { await closeLot(id, 'manual close'); await load() } catch { setErr("Couldn't close lot.") } }
  const onDispose = async (id: string, d: 'release' | 'reject') => { try { await disposeQuarantine(id, d); await load() } catch { setErr("Couldn't update lot.") } }
```

- [ ] **Step 3: Add the inwarding form panel (above the "On hand" panel in the JSX return)**

Insert directly after the `{err && …}` line:

```tsx
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Record inwarding</p>
        <select value={form.rawMaterialId} onChange={e => setForm(f => ({ ...f, rawMaterialId: e.target.value }))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select raw material…</option>
          {materials.map(m => <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>)}
        </select>
        <div className="grid grid-cols-2 gap-2">
          <input type="number" min={0} value={form.qtyReceived} onChange={e => setForm(f => ({ ...f, qtyReceived: e.target.value }))}
            placeholder="Qty received" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <input value={form.supplierBatchRef} onChange={e => setForm(f => ({ ...f, supplierBatchRef: e.target.value }))}
            placeholder="Supplier batch ref" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </div>
        <select value={form.vendorId} onChange={e => setForm(f => ({ ...f, vendorId: e.target.value }))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Vendor (optional)…</option>
          {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
        </select>
        <p className="text-xs font-medium text-gray-500 pt-1">QC</p>
        <div className="grid grid-cols-3 gap-2">
          <input type="number" min={0} value={form.moisture} onChange={e => setForm(f => ({ ...f, moisture: e.target.value }))}
            placeholder="Moisture %" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <input type="number" min={0} value={form.foreignMatter} onChange={e => setForm(f => ({ ...f, foreignMatter: e.target.value }))}
            placeholder="Foreign %" className="border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={form.result} onChange={e => setForm(f => ({ ...f, result: e.target.value as 'pass' | 'hold' }))}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="pass">Pass</option>
            <option value="hold">Hold (quarantine)</option>
          </select>
        </div>
        <button onClick={submitInwarding} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Record inwarding'}</button>
      </div>
```

- [ ] **Step 4: Add per-lot action buttons in the lots list**

In the lots `.map(...)`, replace the closing `<LotPill status={l.status} />` element with a column that keeps the pill and adds actions:

```tsx
            <div className="flex items-center gap-2">
              <LotPill status={l.status} />
              {l.status === 'open' && (
                <button onClick={() => onClose(l._id)} className="text-xs text-red-600">Close</button>
              )}
              {l.status === 'quarantined' && (
                <>
                  <button onClick={() => onDispose(l._id, 'release')} className="text-xs text-green-700">Release</button>
                  <button onClick={() => onDispose(l._id, 'reject')} className="text-xs text-red-600">Reject</button>
                </>
              )}
            </div>
```

- [ ] **Step 5: Build the frontend**

Run: `cd frontend && npm run build`
Expected: clean build.

- [ ] **Step 6: Manual verify (end-to-end)**

`./dev.sh`, log in as inventory_manager → **Inventory → Raw Materials Stock**:
1. Record an inwarding (QC pass) → a green `open` lot appears with `remaining = qty`; the material's on-hand rises.
2. Record one with QC **hold** → an amber `quarantined` lot appears with `remaining 0`; on-hand unchanged. **Release** it → it turns `open` and on-hand rises. Record another hold → **Reject** → it turns `closed`, on-hand unchanged.
3. **Close** an open lot → it turns `closed`, remaining → 0, on-hand drops by the remainder.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/rawmaterials/RawMaterialsStockPage.tsx
git commit -m "feat(m5): inwarding form + lot lifecycle actions on Raw Materials Stock page"
```

---

## Self-Review

**Spec coverage (Slice 2 scope — spec §"Suggested build slices" #2 + slice-1 handoff):**
- `GrainLot` model → Task 1 ✓
- `RawMaterialLedger` (append-only, derive-on-read) → Task 2 ✓
- On-hand / lot-remaining derivation → Task 3 ✓ (+ enriched `GET /` Task 7)
- Inwarding standalone + PO-linked (raw PO **receive**) + QC hold → quarantined → Task 5 ✓
- Lot lifecycle (close + quarantine release/reject) → Task 6 ✓
- Lot id (`GRN-<code>-<seq>`) → Task 4 ✓
- Routes (lots list, inwarding, lifecycle, enriched catalog) → Task 7 ✓
- **Raw Materials Stock page + Inventory nav link (user request #2)** → Tasks 8–9 ✓
- Tenancy/allowlists/`res.locals` → every route + service is org-scoped, no body-sourced `orgId`/`uid` ✓

**Deliberately deferred (documented in Scope):** vendor-invoice ingestion (Slice 3); `grainRecipe`/mode-aware consumption/traceability (Slice 4); yield (Slice 5); auto-`exhausted` on consumption (no consumption path yet); reactive `low_stock` `SystemFlag` auto-emission + M3 link (status pills surface low stock; manual flag-low is a small follow-up); QC photo **upload widget** (M4 — `photoPath` field captured, no uploader).

**Placeholder scan:** none — every code step is complete. The only "fill-in" is the intentional Task 4 expectation correction (`maize → GRN-MA-001`), which is spelled out.

**Type consistency:** `recordInwarding`'s `InwardingResult { _id, lotId, status }` (Task 5) is consumed verbatim by the route (Task 7) and the FE `recordInwarding` return type (Task 8). `computeOnHandByMaterial`/`computeRemainingByLot` signatures (Task 3) match their call sites in Tasks 5–7. `lotStatusFromQc` import is consolidated in Task 6 (note included). `evaluateStatus(onHand, amber, red)` and `applyReceipt(lines, received)` reuse the real signatures in `services/materials.ts`. The FE `StockStatus`/`LotStatus` unions (Task 8) match the model enums + route output.

**Consistency note (the core invariant):** on-hand = Σ ledger, and the ledger only ever holds **available** stock — a quarantined lot has no row until released, a closed lot's remainder is written off to zero, a rejected lot never gets a row. This is enforced once in `recordInwarding`/`disposeQuarantine`/`closeLot` and verified by the lifecycle test's `remaining()` assertions.

## Remaining M5 slices (plan each when reached)
- **Slice 3 — Vendor-invoice ingestion** (parse → review → confirm: upsert material+price, create pending-QC lots, optional PO link).
- **Slice 4 — Lot capture + mode-aware consumption + traceability** (`ProductConfig.grainRecipe`/`rawMaterialId`, the three debit hooks, recall queries; auto-`exhausted`).
- **Slice 5 — Yield reconciliation** (period + per-variety, `in_house` only).

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-06-22-m5-raw-materials-slice2-inwarding-lots-stock.md`. Two execution options:

1. **Subagent-Driven (recommended)** — fresh subagent per task, two-stage review between tasks, fast iteration.
2. **Inline Execution** — execute tasks in this session using executing-plans, batch execution with checkpoints.
