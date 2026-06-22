# M5 Slice 3 — Vendor-Invoice Ingestion (PDF) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upload a vendor's PDF invoice → Claude parses it → human reviews/corrects the material matches, qty, and per-line cost → confirm upserts the `RawMaterial`(s) + price and creates received **pending-QC lots** (with their purchase cost), optionally advancing a linked raw PO.

**Architecture:** A parallel mirror of the shipped PO-ingestion stack (`poParse`/`PoDraft`/`determineLine`/upload+review+confirm routes/`PoUploadPage`+`PoReviewPage`) for the procurement side. New `parseVendorInvoice` (native-PDF Claude call), `VendorInvoiceDraft` (held-for-review), `rawMaterialDetermination` (catalog match by `varietyKey` + vendor find-or-create), and `routes/vendorInvoices.ts`. Confirm reuses the existing `recordInwarding` service (extended to persist a lot `unitCost`). Patterns are copied, not abstracted (parallel by choice, matching M5's stated approach).

**Tech Stack:** Express 5 + TypeScript + Mongoose; `@anthropic-ai/sdk` (native PDF); React 19 + Vite + Tailwind v4; Vitest (`src/**/test-*.ts`, `vitest run`).

## Global Constraints

- `orgId` always from `res.locals.orgId`; `createdBy` from `res.locals.uid` — NEVER from `req.body`.
- Explicit field allowlists on all `Model.create()`/`$set` — no `...req.body` spreads.
- Manager-gated writes: reuse the raw-materials role sets — `INV_ROLES = ['plant_manager','inventory_manager']` for confirm/inwarding; `READ_ROLES` for reads (mirror `routes/rawMaterials.ts`).
- Append-only ledger; on-hand/remaining derived. Invoice-created lots are **quarantined (pending QC)** — no `RawMaterialLedger` receipt row until QC release (reuse `recordInwarding`'s `qc.result:'hold'` path).
- Opaque error codes to client; details `console.error` server-side only.
- `@anthropic-ai/sdk` model id `'claude-opus-4-8'` (same as `poParse.ts`); `npm run check:anthropic` already gates the SDK.
- Single currency (INR); multi-currency out of scope (per M5).
- Backend verify: `cd backend && npx tsc --noEmit && npm test`. Frontend verify: `cd frontend && npm run build` (NOT `tsc --noEmit`).
- Test file naming: `backend/src/test-<name>.ts`. DB tests call `await connectDB()`; pure tests don't.

## Design deviation from spec (YAGNI, flagged)

The spec describes a persistent vendor→material "learning" mapping mirroring `ClientSkuMapping`. The raw catalog is **small** (grain varieties + a handful of spices/makhana), so this plan instead **auto-matches by `RawMaterial.varietyKey`**: Claude proposes a `varietyKey`, we look it up in the org's catalog — found → matched, absent → "new". Once a material exists, future invoices auto-match it by `varietyKey` (learning-on-first-sight without a new model). No `VendorMaterialMapping` model. Revisit if vendor descriptions prove too varied to map to a stable `varietyKey`.

## File Structure

- `backend/src/models/GrainLot.ts` — **modify**: add `unitCost` (purchase cost/unit at receipt; consumed later by inventory valuation).
- `backend/src/services/rawInwarding.ts` — **modify**: `InwardingInput.unitCost?` persisted onto the lot.
- `backend/src/services/vendorInvoiceParse.ts` — **create**: `parseVendorInvoice(base64)` + pure `normalizeInvoice(raw)`.
- `backend/src/models/VendorInvoiceDraft.ts` — **create**: parsed invoice held for review.
- `backend/src/services/rawMaterialDetermination.ts` — **create**: `proposeRawMaterial`, `determineRawMaterialLine`, `ensureVendor`.
- `backend/src/routes/vendorInvoices.ts` — **create**: upload / list / get / line-edit / confirm / discard.
- `backend/src/app.ts` — **modify**: mount at `/api/vendor-invoices`.
- `frontend/src/rawmaterials/VendorInvoiceUploadPage.tsx`, `VendorInvoiceReviewPage.tsx`, `api.ts` — **create/modify**: mirror `po/PoUploadPage.tsx`+`po/PoReviewPage.tsx`.
- Lead-time field (Tasks 9–10): `backend/src/models/RawMaterial.ts`, `backend/src/models/PackingMaterial.ts`, `backend/src/routes/rawMaterials.ts`, `backend/src/routes/materials.ts` — **modify**; `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`, `frontend/src/materials/MaterialsConfigPage.tsx` — **modify**.
- Tests: `test-grain-lot-unitcost.ts`, `test-vendor-invoice-parse.ts`, `test-vendor-invoice-draft-model.ts`, `test-raw-material-determination.ts`, `test-vendor-invoice-routes-contract.ts`, `test-vendor-invoice-confirm.ts`, `test-lead-time-field.ts`.

## Lead-time field + deferred low-stock alert engine (added 2026-06-22)

Each catalog item (raw **and** packing) gains a `leadTimeDays` field: the supplier lead time used by a *future* low-stock alert engine. The engine tracks trailing-30-day usage to project a run-out date, then subtracts `leadTimeDays` to fire a **red** alert (order-by date) with an **amber** a few days earlier. **Only the field is in this slice** (Tasks 9–10) — the projection/alert engine is **deferred to its own slice** because the run-out math needs raw-material *consumption* history, which doesn't exist until Slice 4a lands. Both models already carry `parLevel`/`amberThreshold`/`redThreshold`/`orderMultiple` for the engine to build on. Tracked in `docs/superpowers/BACKLOG.md`.

---

### Task 1: Lot `unitCost` + persist it through `recordInwarding`

**Files:**
- Modify: `backend/src/models/GrainLot.ts`
- Modify: `backend/src/services/rawInwarding.ts`
- Test: `backend/src/test-grain-lot-unitcost.ts`

**Interfaces:**
- Produces: `GrainLot.unitCost?: number`; `InwardingInput.unitCost?: number` (persisted onto the created lot).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grain-lot-unitcost.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import { recordInwarding } from './services/rawInwarding'

test('recordInwarding persists unitCost onto the lot', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'wheat', createdBy: 'qa' })
  const r = await recordInwarding({ orgId: 'qa', createdBy: 'qa', rawMaterialId: String(m._id),
    qtyReceived: 500, unitCost: 32.5, qc: { result: 'pass' } })
  const lot = await GrainLot.findById(r._id).lean()
  assert.equal(lot!.unitCost, 32.5)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grain-lot-unitcost.ts`
Expected: FAIL — `lot.unitCost` is `undefined` (field stripped; not in schema/InwardingInput).

- [ ] **Step 3: Add the field + thread it through**

In `backend/src/models/GrainLot.ts`, add after `qtyReceived`:
```ts
  unitCost: { type: Number },                       // purchase cost per unit at receipt (INR); for valuation
```
In `backend/src/services/rawInwarding.ts`, add to the `InwardingInput` interface:
```ts
  unitCost?: number
```
and in `recordInwarding`, add `unitCost` to the `GrainLot.create({...})` allowlist:
```ts
    qtyReceived: qty, status, unitCost: input.unitCost,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grain-lot-unitcost.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/GrainLot.ts backend/src/services/rawInwarding.ts backend/src/test-grain-lot-unitcost.ts
git commit -m "feat(m5): GrainLot.unitCost persisted through recordInwarding"
```

---

### Task 2: `parseVendorInvoice` + pure `normalizeInvoice`

**Files:**
- Create: `backend/src/services/vendorInvoiceParse.ts`
- Test: `backend/src/test-vendor-invoice-parse.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ParsedInvoiceLine { description: string; qty: number; unit: string; unitCost: number | null; hsn?: string | null; gstRate: number | null; batchRef?: string | null }
  export interface ParsedInvoice { vendorName: string; vendorGstin: string; invoiceNumber: string; date: string | null; lines: ParsedInvoiceLine[] }
  export function normalizeInvoice(raw: ParsedInvoice): ParsedInvoice   // pure: filter junk lines, coerce numbers
  export function parseVendorInvoice(base64Pdf: string): Promise<ParsedInvoice>   // Claude call → normalizeInvoice
  ```
  The parse-and-extract logic mirrors `services/poParse.ts::parsePoPdf` (native PDF document block, `model: 'claude-opus-4-8'`, slice the JSON between first `{` and last `}`); only the prompt + shape differ.

- [ ] **Step 1: Write the failing test (pure normalizer only — no Claude)**

```ts
// backend/src/test-vendor-invoice-parse.ts
import { test } from 'vitest'
import assert from 'assert'
import { normalizeInvoice } from './services/vendorInvoiceParse'

test('normalizeInvoice drops junk lines and coerces numbers', () => {
  const out = normalizeInvoice({
    vendorName: 'Rainier Foods', vendorGstin: '29ABCDE1234F1Z5', invoiceNumber: 'INV-7', date: '2026-06-20',
    lines: [
      { description: 'Sharbati Wheat 50kg bag', qty: 10, unit: 'bag', unitCost: 1600, hsn: '1001', gstRate: 5, batchRef: 'B-1' },
      { description: '', qty: 5, unit: 'kg', unitCost: 10, gstRate: 5 },        // no description → dropped
      { description: 'Turmeric', qty: NaN as unknown as number, unit: 'kg', unitCost: 200, gstRate: 5 }, // bad qty → dropped
      { description: 'Coriander', qty: 20, unit: 'kg', unitCost: -3, gstRate: null }, // negative cost → null
    ],
  })
  assert.equal(out.lines.length, 2)
  assert.equal(out.lines[0].unitCost, 1600)
  assert.equal(out.lines[1].unitCost, null)   // negative coerced to null
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-vendor-invoice-parse.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the service**

```ts
// backend/src/services/vendorInvoiceParse.ts
import Anthropic from '@anthropic-ai/sdk'

export interface ParsedInvoiceLine { description: string; qty: number; unit: string; unitCost: number | null; hsn?: string | null; gstRate: number | null; batchRef?: string | null }
export interface ParsedInvoice { vendorName: string; vendorGstin: string; invoiceNumber: string; date: string | null; lines: ParsedInvoiceLine[] }

const num = (v: unknown): number | null => (Number.isFinite(v as number) && (v as number) >= 0 ? Number(v) : null)

// Pure: keep only lines with a description + finite qty; coerce cost/gst to a number or null.
export function normalizeInvoice(raw: ParsedInvoice): ParsedInvoice {
  const lines = (raw.lines ?? [])
    .filter(l => l && typeof l.description === 'string' && l.description.trim() && Number.isFinite(l.qty))
    .map(l => ({
      description: l.description.trim(), qty: Number(l.qty), unit: (l.unit || 'kg').trim(),
      unitCost: num(l.unitCost), hsn: l.hsn ?? null, gstRate: num(l.gstRate), batchRef: l.batchRef ?? null,
    }))
  return { ...raw, lines }
}

export async function parseVendorInvoice(base64Pdf: string): Promise<ParsedInvoice> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const instruction = `Extract this vendor purchase invoice. Return ONLY a JSON object, no prose:
{"vendorName": string,        // the SELLER/supplier issuing the invoice (e.g. Rainier Foods), NOT the buyer MillStory
 "vendorGstin": string,       // the seller's GSTIN
 "invoiceNumber": string,
 "date": "YYYY-MM-DD"|null,
 "lines": [{"description": string,   // item description, verbatim
            "qty": number,           // quantity received in the stated unit
            "unit": string,          // e.g. "kg", "bag"
            "unitCost": number|null, // per-UNIT price paid, exclusive of tax if both shown; null if absent. NOT the line total.
            "hsn": string|null,
            "gstRate": number|null,  // line GST percent (CGST%+SGST% or IGST%); null if absent
            "batchRef": string|null}]} // supplier batch/lot number if printed, else null
Dates may be ISO or like "Jun 20, 2026" — normalise to YYYY-MM-DD. Strip currency symbols/commas from numbers.`
  const resp = await client.messages.create({
    model: 'claude-opus-4-8', max_tokens: 4096,
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
      { type: 'text', text: instruction },
    ] }],
  })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as ParsedInvoice
  return normalizeInvoice(json)
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-vendor-invoice-parse.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/vendorInvoiceParse.ts backend/src/test-vendor-invoice-parse.ts
git commit -m "feat(m5): parseVendorInvoice (PDF→Claude) + pure normalizeInvoice"
```

---

### Task 3: `VendorInvoiceDraft` model

**Files:**
- Create: `backend/src/models/VendorInvoiceDraft.ts`
- Test: `backend/src/test-vendor-invoice-draft-model.ts`

**Interfaces:**
- Produces: `VendorInvoiceDraft` with header (`vendorName`, `vendorGstin`, `vendorId?`, `invoiceNumber`, `date`, `contentHash`, `poId?`, `status: 'review'|'confirmed'|'discarded'`) + `lines[]` each: `{ description, qty, unit, unitCost, hsn, gstRate, batchRef, rawMaterialId?, proposedName, proposedVarietyKey, proposedCategory, isNewMaterial, lotId? }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-vendor-invoice-draft-model.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'

test('VendorInvoiceDraft round-trips header + lines', async () => {
  await connectDB()
  const d = await VendorInvoiceDraft.create({
    orgId: 'qa', contentHash: 'h1', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-7',
    createdBy: 'qa',
    lines: [{ description: 'Sharbati 50kg', qty: 10, unit: 'bag', unitCost: 1600, gstRate: 5,
      proposedName: 'Wheat Sharbati', proposedVarietyKey: 'wheat', proposedCategory: 'grain', isNewMaterial: true }],
  })
  const fresh = await VendorInvoiceDraft.findById(d._id).lean()
  assert.equal(fresh!.status, 'review')           // default
  assert.equal(fresh!.lines[0].proposedVarietyKey, 'wheat')
  assert.equal(fresh!.lines[0].isNewMaterial, true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-vendor-invoice-draft-model.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the model** (mirrors `models/PoDraft.ts`)

```ts
// backend/src/models/VendorInvoiceDraft.ts
import mongoose from 'mongoose'

const InvoiceLineSchema = new mongoose.Schema({
  description: { type: String, required: true },
  qty: { type: Number, required: true },
  unit: { type: String, default: 'kg' },
  unitCost: { type: Number, default: null },
  hsn: { type: String },
  gstRate: { type: Number, default: null },
  batchRef: { type: String, default: null },
  // determined / editable mapping:
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', default: null },
  proposedName: { type: String },
  proposedVarietyKey: { type: String },
  proposedCategory: { type: String, enum: ['grain', 'additive', 'other'], default: 'grain' },
  isNewMaterial: { type: Boolean, default: false },
  lotId: { type: String, default: null },   // set on confirm
}, { _id: false })

const VendorInvoiceDraftSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  contentHash: { type: String, index: true },   // sha256 of the file — duplicate guard
  vendorName: { type: String },
  vendorGstin: { type: String },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  invoiceNumber: { type: String },
  date: { type: Date },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },   // optional open-PO link
  status: { type: String, enum: ['review', 'confirmed', 'discarded'], default: 'review' },
  lines: { type: [InvoiceLineSchema], default: [] },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

export default mongoose.model('VendorInvoiceDraft', VendorInvoiceDraftSchema)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-vendor-invoice-draft-model.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/VendorInvoiceDraft.ts backend/src/test-vendor-invoice-draft-model.ts
git commit -m "feat(m5): VendorInvoiceDraft model (parsed invoice held for review)"
```

---

### Task 4: `rawMaterialDetermination` — vendor find-or-create + catalog match

**Files:**
- Create: `backend/src/services/rawMaterialDetermination.ts`
- Test: `backend/src/test-raw-material-determination.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ProposedMaterial { name: string; varietyKey: string; category: 'grain' | 'additive' | 'other' }
  export function proposeRawMaterial(description: string): Promise<ProposedMaterial>   // Claude; degrades to heuristic w/o key
  export function determineRawMaterialLine(orgId: string, description: string):
    Promise<{ rawMaterialId: string | null; proposed: ProposedMaterial; isNew: boolean }>
  export function ensureVendor(orgId: string, name: string, gstin: string | undefined, byUid: string):
    Promise<{ _id: string }>
  ```
  Mirrors `services/skuDetermination.ts::proposeMapping` (degrade-without-key) — match is by `RawMaterial.varietyKey` against the org catalog.

- [ ] **Step 1: Write the failing test** (no API key in test env → heuristic path)

```ts
// backend/src/test-raw-material-determination.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import Vendor from './models/Vendor'
import { determineRawMaterialLine, ensureVendor } from './services/rawMaterialDetermination'

test('determineRawMaterialLine matches an existing material by varietyKey', async () => {
  await connectDB()
  await RawMaterial.create({ orgId: 'qa', name: 'Wheat Sharbati', varietyKey: 'sharbati', createdBy: 'qa' })
  const hit = await determineRawMaterialLine('qa', 'Sharbati Wheat 50kg bag')
  assert.ok(hit.rawMaterialId)              // matched the seeded material
  assert.equal(hit.isNew, false)
  assert.equal(hit.proposed.varietyKey, 'sharbati')

  const miss = await determineRawMaterialLine('qa', 'Cardamom whole 5kg')
  assert.equal(miss.rawMaterialId, null)
  assert.equal(miss.isNew, true)
})

test('ensureVendor is find-or-create (no duplicate on same gstin)', async () => {
  await connectDB()
  const a = await ensureVendor('qa', 'Rainier Foods', '29ABCDE1234F1Z5', 'qa')
  const b = await ensureVendor('qa', 'Rainier Foods (Pvt)', '29ABCDE1234F1Z5', 'qa')
  assert.equal(a._id, b._id)                // same gstin → same vendor
  assert.equal(await Vendor.countDocuments({ orgId: 'qa' }), 1)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-material-determination.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the service**

```ts
// backend/src/services/rawMaterialDetermination.ts
import Anthropic from '@anthropic-ai/sdk'
import RawMaterial from '../models/RawMaterial'
import Vendor from '../models/Vendor'

export interface ProposedMaterial { name: string; varietyKey: string; category: 'grain' | 'additive' | 'other' }

// First alphabetic token, lowercased — the heuristic varietyKey when the LLM is unavailable.
function heuristicVarietyKey(description: string): string {
  const m = description.toLowerCase().match(/[a-z]+/)
  return m ? m[0] : ''
}

export async function proposeRawMaterial(description: string): Promise<ProposedMaterial> {
  const fallback: ProposedMaterial = {
    name: description.trim().replace(/\s+/g, ' ').slice(0, 80),
    varietyKey: heuristicVarietyKey(description), category: 'grain',
  }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return fallback
  const prompt = `Map this vendor invoice line to a raw-material catalog entry.
Return ONLY JSON: {"name": string, "varietyKey": string, "category": "grain"|"additive"|"other"}.
- varietyKey = short lowercase hyphenated key for the material (e.g. "sharbati","wheat","ragi","turmeric","makhana"); the stable identity used to match future invoices.
- name = a clean catalog name (e.g. "Wheat Sharbati").
- category = "grain" for cereals/pulses milled or repacked; "additive" for spices/additives; "other" otherwise.
Invoice line (may be garbled): "${description.replace(/"/g, "'")}"`
  try {
    const client = new Anthropic({ apiKey })
    const resp = await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 200,
      messages: [{ role: 'user', content: prompt }] })
    const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
    const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    const category = ['grain', 'additive', 'other'].includes(j.category) ? j.category : 'grain'
    return {
      name: (j.name as string)?.trim() || fallback.name,
      varietyKey: (j.varietyKey as string)?.trim().toLowerCase() || fallback.varietyKey,
      category,
    }
  } catch (e) {
    console.error('[raw determine] LLM failed, using heuristic', e)
    return fallback
  }
}

// Match the proposed varietyKey against the org catalog. Found → matched; absent → new.
export async function determineRawMaterialLine(orgId: string, description: string) {
  const proposed = await proposeRawMaterial(description)
  const existing = proposed.varietyKey
    ? await RawMaterial.findOne({ orgId, varietyKey: proposed.varietyKey }).select('_id').lean()
    : null
  return { rawMaterialId: existing ? String(existing._id) : null, proposed, isNew: !existing }
}

// Find a vendor by GSTIN (else by name) in the org, or create one. Mirrors ClientSkuMapping's
// learn-on-first-sight, vendor-side.
export async function ensureVendor(orgId: string, name: string, gstin: string | undefined, byUid: string): Promise<{ _id: string }> {
  const query = gstin ? { orgId, gstin } : { orgId, name }
  const existing = await Vendor.findOne(query).select('_id').lean()
  if (existing) return { _id: String(existing._id) }
  const created = await Vendor.create({ orgId, name: name || 'Unknown vendor', gstin: gstin || undefined, createdBy: byUid })
  return { _id: String(created._id) }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-material-determination.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawMaterialDetermination.ts backend/src/test-raw-material-determination.ts
git commit -m "feat(m5): rawMaterialDetermination — vendor find-or-create + varietyKey catalog match"
```

---

### Task 5: `routes/vendorInvoices.ts` — upload / list / get / line-edit / discard + mount

**Files:**
- Create: `backend/src/routes/vendorInvoices.ts`
- Modify: `backend/src/app.ts`
- Test: `backend/src/test-vendor-invoice-routes-contract.ts`

**Interfaces:**
- Consumes: `parseVendorInvoice` (Task 2), `determineRawMaterialLine`/`ensureVendor` (Task 4), `VendorInvoiceDraft` (Task 3), `pdfHash` (`services/poDedup`).
- Produces (HTTP): `POST /api/vendor-invoices/upload`, `GET /api/vendor-invoices/`, `GET /api/vendor-invoices/:id`, `PATCH /api/vendor-invoices/:id/line/:idx`, `POST /api/vendor-invoices/:id/discard`. (Confirm added in Task 6.)

- [ ] **Step 1: Write the failing contract test** (covers role gating + file-dedup block/reuse — no Claude)

```ts
// backend/src/test-vendor-invoice-routes-contract.ts
import { test } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'
import { pdfHash } from './services/poDedup'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

test('upload requires auth + an inventory role', async () => {
  await connectDB()
  expectDenied(await anon().post('/api/vendor-invoices/upload').send({ dataBase64: 'x' }))
  expectDenied(await as({ roles: ['siever'], orgId: 'A' }).post('/api/vendor-invoices/upload').send({ dataBase64: 'x' }))
})

test('upload blocks a re-upload of an already-confirmed invoice (pre-parse, by file hash)', async () => {
  await connectDB()
  const dataBase64 = 'JVBERi0xLjQK-fake'
  await VendorInvoiceDraft.create({ orgId: 'A', contentHash: pdfHash(dataBase64),
    vendorName: 'Rainier', invoiceNumber: 'INV-7', status: 'confirmed', createdBy: 'seed', lines: [] })
  const res = await as(INV).post('/api/vendor-invoices/upload').send({ dataBase64 })
  expectDenied(res, [409])
})

test('list + get are org-scoped', async () => {
  await connectDB()
  const mine = await VendorInvoiceDraft.create({ orgId: 'A', vendorName: 'V', status: 'review', createdBy: 'seed', lines: [] })
  const theirs = await VendorInvoiceDraft.create({ orgId: 'B', vendorName: 'V', status: 'review', createdBy: 'seed', lines: [] })
  const list = await as(INV).get('/api/vendor-invoices/')
  if (!list.body.some((d: any) => d._id === String(mine._id))) throw new Error('own draft missing from list')
  if (list.body.some((d: any) => d._id === String(theirs._id))) throw new Error('cross-org draft leaked into list')
  expectDenied(await as(INV).get(`/api/vendor-invoices/${theirs._id}`), [404])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-vendor-invoice-routes-contract.ts`
Expected: FAIL — route not mounted (404s everywhere).

- [ ] **Step 3: Implement the routes** (mirror `routes/po.ts` upload/list/get/line-edit)

```ts
// backend/src/routes/vendorInvoices.ts
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import VendorInvoiceDraft from '../models/VendorInvoiceDraft'
import { pdfHash } from '../services/poDedup'
import { parseVendorInvoice } from '../services/vendorInvoiceParse'
import { determineRawMaterialLine, ensureVendor } from '../services/rawMaterialDetermination'

const router = Router()
const INV_ROLES = ['plant_manager', 'inventory_manager']
const READ_ROLES = ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager']
const isInv = (res: any) => INV_ROLES.some(r => hasRole(res, r))
const isRead = (res: any) => READ_ROLES.some(r => hasRole(res, r))

router.post('/upload', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'pdf_required' })
  const force = req.body?.force === true
  const orgId = res.locals.orgId
  try {
    // 1) Identical-file guard (pre-parse — avoids a needless Claude call).
    const contentHash = pdfHash(dataBase64)
    const byHash = await VendorInvoiceDraft.findOne({ orgId, contentHash }).sort({ createdAt: -1 })
    if (byHash && !force) {
      if (byHash.get('status') === 'confirmed') return res.status(409).json({ error: 'invoice_already_confirmed', draftId: String(byHash._id) })
      if (byHash.get('status') === 'review') return res.json(byHash)
    }
    const parsed = await parseVendorInvoice(dataBase64)
    const vendor = await ensureVendor(orgId, parsed.vendorName, parsed.vendorGstin, res.locals.uid)
    const lines = []
    for (const l of parsed.lines) {
      const { rawMaterialId, proposed, isNew } = await determineRawMaterialLine(orgId, l.description)
      lines.push({
        description: l.description, qty: l.qty, unit: l.unit, unitCost: l.unitCost ?? null,
        hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null, batchRef: l.batchRef ?? null,
        rawMaterialId: rawMaterialId ?? null, proposedName: proposed.name,
        proposedVarietyKey: proposed.varietyKey, proposedCategory: proposed.category, isNewMaterial: isNew,
      })
    }
    const draft = await VendorInvoiceDraft.create({
      orgId, contentHash, vendorName: parsed.vendorName, vendorGstin: parsed.vendorGstin,
      vendorId: vendor._id, invoiceNumber: parsed.invoiceNumber,
      date: parsed.date ? new Date(parsed.date) : undefined, lines, createdBy: res.locals.uid,
    })
    res.json(draft)
  } catch (err) {
    console.error('[invoice upload]', err)
    res.status(400).json({ error: 'invoice_parse_failed' })
  }
})

router.get('/', requireAuth, async (_req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const drafts = await VendorInvoiceDraft.find({ orgId: res.locals.orgId, status: 'review' }).sort({ createdAt: -1 }).limit(50)
  res.json(drafts)
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!isRead(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json(draft)
})

// Correct one line's material match + cost fields before confirm.
router.patch('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    const line = lines[Number(req.params.idx)]
    if (!line) return res.status(404).json({ error: 'line_not_found' })
    const b = req.body ?? {}
    if (b.rawMaterialId !== undefined) line.rawMaterialId = b.rawMaterialId || null
    if (typeof b.proposedName === 'string' && b.proposedName.trim()) line.proposedName = b.proposedName.trim()
    if (typeof b.proposedVarietyKey === 'string' && b.proposedVarietyKey.trim()) line.proposedVarietyKey = b.proposedVarietyKey.trim().toLowerCase()
    if (['grain', 'additive', 'other'].includes(b.proposedCategory)) line.proposedCategory = b.proposedCategory
    if (b.qty !== undefined) { const n = Number(b.qty); if (Number.isFinite(n) && n > 0) line.qty = n }
    if (b.unitCost !== undefined) { if (b.unitCost === null) line.unitCost = null; else { const n = Number(b.unitCost); if (Number.isFinite(n) && n >= 0) line.unitCost = n } }
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
    if (typeof b.batchRef === 'string') line.batchRef = b.batchRef.trim()
    draft.markModified('lines')
    await draft.save()
    res.json(draft)
  } catch (err) {
    console.error('[invoice line patch]', err)
    res.status(400).json({ error: 'invoice_line_update_failed' })
  }
})

router.post('/:id/discard', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  const draft = await VendorInvoiceDraft.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'review' }, { status: 'discarded' })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json({ ok: true })
})

export default router
```

In `backend/src/app.ts`: add the import next to the other route imports —
```ts
import vendorInvoicesRouter from './routes/vendorInvoices'
```
and mount it next to `rawMaterialsRouter`:
```ts
  app.use('/api/vendor-invoices', vendorInvoicesRouter)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-vendor-invoice-routes-contract.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/vendorInvoices.ts backend/src/app.ts backend/src/test-vendor-invoice-routes-contract.ts
git commit -m "feat(m5): vendor-invoice routes (upload/list/get/line-edit/discard) + mount"
```

> **PO-linking deferred:** the spec's optional "link to an open raw PO + advance its line" is **not** in
> this plan (the invoice-line→PO-line match is the hard part; spec already calls full 3-way match
> deferred). `recordInwarding` already accepts `poId`/`lineIndex`, so it's a clean later add. Confirm
> here creates materials + lots only.

---

### Task 6: `POST /:id/confirm` — upsert materials + price, create pending-QC lots with cost

**Files:**
- Modify: `backend/src/routes/vendorInvoices.ts`
- Test: `backend/src/test-vendor-invoice-confirm.ts`

**Interfaces:**
- Consumes: `recordInwarding` (`services/rawInwarding`, now carrying `unitCost` — Task 1), `RawMaterial`, `VendorInvoiceDraft`.
- Produces (HTTP): `POST /api/vendor-invoices/:id/confirm` → `{ ok: true, materials: number, lots: number }`. Per line: upserts the `RawMaterial` (by `varietyKey`) + writes price, creates a **quarantined** lot (no ledger row) carrying `unitCost`, sets `line.lotId`; marks the draft `confirmed`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-vendor-invoice-confirm.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as, expectDenied } from './test/http'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import VendorInvoiceDraft from './models/VendorInvoiceDraft'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

async function seedDraft() {
  const existing = await RawMaterial.create({ orgId: 'A', name: 'Wheat Sharbati', varietyKey: 'sharbati', unitCost: 30, createdBy: 'seed' })
  return VendorInvoiceDraft.create({
    orgId: 'A', vendorName: 'Rainier', vendorGstin: '29X', invoiceNumber: 'INV-7', status: 'review', createdBy: 'seed',
    lines: [
      { description: 'Sharbati 50kg', qty: 500, unit: 'kg', unitCost: 34, gstRate: 5, batchRef: 'B-1',
        rawMaterialId: existing._id, proposedName: 'Wheat Sharbati', proposedVarietyKey: 'sharbati', proposedCategory: 'grain', isNewMaterial: false },
      { description: 'Turmeric bulk', qty: 200, unit: 'kg', unitCost: 90, gstRate: 5, batchRef: 'B-2',
        rawMaterialId: null, proposedName: 'Turmeric', proposedVarietyKey: 'turmeric', proposedCategory: 'additive', isNewMaterial: true },
    ],
  })
}

test('confirm upserts materials+price and creates quarantined lots with unitCost (no ledger row)', async () => {
  await connectDB()
  const d = await seedDraft()
  const res = await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({})
  assert.equal(res.status, 200)
  assert.equal(res.body.lots, 2)

  // existing material price updated; new material created with price
  const sharbati = await RawMaterial.findOne({ orgId: 'A', varietyKey: 'sharbati' }).lean()
  assert.equal(sharbati!.unitCost, 34)
  const turmeric = await RawMaterial.findOne({ orgId: 'A', varietyKey: 'turmeric' }).lean()
  assert.ok(turmeric, 'new material created')
  assert.equal(turmeric!.category, 'additive')

  // two quarantined lots, each carrying its unitCost; NO ledger rows (pending QC)
  const lots = await GrainLot.find({ orgId: 'A' }).lean()
  assert.equal(lots.length, 2)
  assert.ok(lots.every(l => l.status === 'quarantined'))
  assert.deepEqual(lots.map(l => l.unitCost).sort((a, b) => (a! - b!)), [34, 90])
  assert.equal(await RawMaterialLedger.countDocuments({ orgId: 'A' }), 0)

  const fresh = await VendorInvoiceDraft.findById(d._id).lean()
  assert.equal(fresh!.status, 'confirmed')
  assert.ok(fresh!.lines.every(l => l.lotId))
})

test('confirm twice is rejected (draft no longer in review)', async () => {
  await connectDB()
  const d = await seedDraft()
  await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({})
  expectDenied(await as(INV).post(`/api/vendor-invoices/${d._id}/confirm`).send({}), [404])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-vendor-invoice-confirm.ts`
Expected: FAIL — `/confirm` route 404s.

- [ ] **Step 3: Implement the confirm route**

Add to `backend/src/routes/vendorInvoices.ts` (import `RawMaterial` and `recordInwarding` at top):
```ts
import RawMaterial from '../models/RawMaterial'
import { recordInwarding } from '../services/rawInwarding'
```
```ts
// Confirm: upsert each line's RawMaterial + price, create a pending-QC (quarantined) lot carrying
// its purchase cost. Idempotent via the status:'review' guard (a confirmed draft can't re-run).
router.post('/:id/confirm', requireAuth, async (req, res) => {
  if (!isInv(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const draft = await VendorInvoiceDraft.findOne({ _id: req.params.id, orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    let lots = 0
    for (const line of lines) {
      // 1) Resolve/Upsert the RawMaterial (by varietyKey) + write price.
      const priceSet = { unitCost: line.unitCost ?? undefined, hsn: line.hsn ?? undefined, gstRate: line.gstRate ?? undefined }
      const mat = await RawMaterial.findOneAndUpdate(
        { orgId, varietyKey: line.proposedVarietyKey },
        { $set: { ...priceSet, name: line.proposedName, category: line.proposedCategory },
          $setOnInsert: { orgId, varietyKey: line.proposedVarietyKey, createdBy: res.locals.uid } },
        { upsert: true, new: true },
      )
      // 2) Create the received pending-QC lot (quarantined → no ledger row), carrying unitCost.
      const r = await recordInwarding({
        orgId, createdBy: res.locals.uid, rawMaterialId: String(mat!._id),
        qtyReceived: line.qty, unitCost: line.unitCost ?? undefined,
        vendorId: draft.get('vendorId') ? String(draft.get('vendorId')) : undefined,
        supplierBatchRef: line.batchRef || undefined, qc: { result: 'hold' },
      })
      line.lotId = r.lotId
      lots++
    }
    draft.set('status', 'confirmed')
    draft.markModified('lines')
    await draft.save()
    res.json({ ok: true, materials: lines.length, lots })
  } catch (err) {
    console.error('[invoice confirm]', err)
    res.status(400).json({ error: 'invoice_confirm_failed' })
  }
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-vendor-invoice-confirm.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/vendorInvoices.ts backend/src/test-vendor-invoice-confirm.ts
git commit -m "feat(m5): vendor-invoice confirm — upsert materials+price + pending-QC lots with cost"
```

> **Correction applied post-final-review (commit `a08adef`).** The Step-3 upsert above had three data-integrity bugs (caught by the whole-branch review): it (a) `$set` the `name`/`category` from the invoice on **every** confirm, clobbering an existing material's curated identity; (b) keyed the upsert off the free-text `proposedVarietyKey`, ignoring the reviewer's explicit `rawMaterialId`; (c) could upsert an empty/junk `varietyKey`. The shipped confirm route instead: when `line.rawMaterialId` is set, updates **that** material's price by `{_id, orgId}` (no upsert, no varietyKey keying); only new-material lines upsert by `{orgId, varietyKey}` with `name`/`category`/identity in **`$setOnInsert`** (price stays in `$set`, latest-invoice-wins); and a validate-before-write pre-pass returns 400 (`raw_material_not_found` / `variety_key_required`) so a rejected confirm writes nothing (all-or-nothing). Three regression tests lock this in. A `unique` `{orgId, varietyKey}` index is a BACKLOG follow-up (needs a duplicate-data check first).

---

### Task 7: Frontend API client + Vendor-Invoice upload page

**Files:**
- Modify: `frontend/src/rawmaterials/api.ts`
- Create: `frontend/src/rawmaterials/VendorInvoiceUploadPage.tsx`
- Verify: `cd frontend && npm run build`

**Interfaces:**
- Produces: `uploadInvoice`, `getInvoiceDrafts`, `getInvoiceDraft`, `patchInvoiceLine`, `confirmInvoice`, `discardInvoice` API helpers + types `InvoiceDraft`, `InvoiceLine`.

This task mirrors `frontend/src/po/PoUploadPage.tsx` (read it first) — a drag/drop or file picker that base64-encodes the chosen PDF and POSTs it, then routes to the review page. Differences: endpoint `/vendor-invoices/*`, route `/raw-materials/invoices/review/:id`, the 409 "already confirmed" case shows "This invoice was already confirmed" instead of the PO "already created" copy.

- [ ] **Step 1: Add the API helpers** to `frontend/src/rawmaterials/api.ts`

```ts
export interface InvoiceLine {
  description: string; qty: number; unit: string; unitCost: number | null; hsn?: string; gstRate: number | null; batchRef?: string | null
  rawMaterialId: string | null; proposedName: string; proposedVarietyKey: string; proposedCategory: 'grain' | 'additive' | 'other'; isNewMaterial: boolean; lotId?: string | null
}
export interface InvoiceDraft {
  _id: string; vendorName: string; vendorGstin?: string; invoiceNumber: string; date?: string
  status: 'review' | 'confirmed' | 'discarded'; lines: InvoiceLine[]
}
export const uploadInvoice = (dataBase64: string, force = false) =>
  apiPost<InvoiceDraft | { error: string; draftId?: string }>('/vendor-invoices/upload', { dataBase64, force })
export const getInvoiceDrafts = () => apiGet<InvoiceDraft[]>('/vendor-invoices/')
export const getInvoiceDraft = (id: string) => apiGet<InvoiceDraft>(`/vendor-invoices/${id}`)
export const patchInvoiceLine = (id: string, idx: number, body: Partial<InvoiceLine>) =>
  apiPost<InvoiceDraft>(`/vendor-invoices/${id}/line/${idx}`, body, 'PATCH')
export const confirmInvoice = (id: string) => apiPost<{ ok: boolean; materials: number; lots: number }>(`/vendor-invoices/${id}/confirm`, {})
export const discardInvoice = (id: string) => apiPost<{ ok: boolean }>(`/vendor-invoices/${id}/discard`, {})
```
(If `apiPost` doesn't take a method arg, mirror however `PoReviewPage` issues its PATCH — reuse the same `apiPatch`/client helper the PO line-edit uses.)

- [ ] **Step 2: Build the upload page**

Create `VendorInvoiceUploadPage.tsx` mirroring `PoUploadPage.tsx`: file picker → `FileReader.readAsDataURL` → strip the `data:...base64,` prefix → `uploadInvoice(base64)`. On success (`_id` present) `navigate('/raw-materials/invoices/review/' + draft._id)`. On `{ error: 'invoice_already_confirmed' }` show an inline notice. Also render the in-review list from `getInvoiceDrafts()` with links to resume each.

- [ ] **Step 3: Verify the build**

Run: `cd frontend && npm run build`
Expected: clean (`tsc -b && vite build` succeeds).

- [ ] **Step 4: Commit**

```bash
git add frontend/src/rawmaterials/api.ts frontend/src/rawmaterials/VendorInvoiceUploadPage.tsx
git commit -m "feat(m5): vendor-invoice FE api client + upload page"
```

---

### Task 8: Vendor-Invoice review page + routing + nav

**Files:**
- Create: `frontend/src/rawmaterials/VendorInvoiceReviewPage.tsx`
- Modify: `frontend/src/App.tsx` (routes), `frontend/src/nav/navItems.ts` (nav)
- Verify: `cd frontend && npm run build`

**Interfaces:**
- Consumes: the Task-7 API helpers + `getRawStock`/`getVendors` for the material-match dropdown.

Mirrors `frontend/src/po/PoReviewPage.tsx` (read it first): a per-line review table. Per line show the parsed `description`, editable `qty`, `unitCost`, `hsn`, `gstRate`, `batchRef`, and a **material match** control — a dropdown of existing raw materials (from `getRawStock()`) plus a "+ New material" option that reveals `proposedName`/`proposedVarietyKey`/`proposedCategory` inputs. Edits call `patchInvoiceLine`. A new-material line is badged (mirror PO's `isNewSku` badge). Footer: **Confirm** (`confirmInvoice` → toast "N materials, N lots created → lots are pending QC" → navigate to `/raw-materials/lots?status=quarantined`) and **Discard** (`discardInvoice`).

- [ ] **Step 1: Build the review page** (mirror `PoReviewPage.tsx`, swapping the PO endpoints/fields for the invoice ones above).

- [ ] **Step 2: Register routes** in `frontend/src/App.tsx` (next to the PO routes ~line 65):

```tsx
import VendorInvoiceUploadPage from './rawmaterials/VendorInvoiceUploadPage'
import VendorInvoiceReviewPage from './rawmaterials/VendorInvoiceReviewPage'
// ...inside <Routes>:
<Route path="/raw-materials/invoices" element={<VendorInvoiceUploadPage />} />
<Route path="/raw-materials/invoices/review/:id" element={<VendorInvoiceReviewPage />} />
```

- [ ] **Step 3: Add the nav item** in `frontend/src/nav/navItems.ts` (Inventory section, near the Raw Materials Stock entry):

```ts
  { label: 'Vendor Invoices', path: '/raw-materials/invoices', icon: ClipboardList, section: 'Inventory', roles: ['inventory_manager', 'plant_manager'] },
```
(Reuse an already-imported icon — `ClipboardList` is used by the PO nav item.)

- [ ] **Step 4: Verify the build**

Run: `cd frontend && npm run build`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/rawmaterials/VendorInvoiceReviewPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(m5): vendor-invoice review page + routing + nav"
```

---

### Task 9: `leadTimeDays` on both catalog models + route allowlists

**Files:**
- Modify: `backend/src/models/RawMaterial.ts`, `backend/src/models/PackingMaterial.ts`
- Modify: `backend/src/routes/rawMaterials.ts` (create + patch), `backend/src/routes/materials.ts` (create + patch)
- Test: `backend/src/test-lead-time-field.ts`

**Interfaces:**
- Produces: `RawMaterial.leadTimeDays?: number` and `PackingMaterial.leadTimeDays?: number` (both default `0`); both catalog routes accept `leadTimeDays` on create + PATCH (numeric allowlist — never `...req.body`).

- [ ] **Step 1: Write the failing contract test** (PATCH persists on both models)

```ts
// backend/src/test-lead-time-field.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as } from './test/http'
import RawMaterial from './models/RawMaterial'
import PackingMaterial from './models/PackingMaterial'

const INV = { roles: ['inventory_manager'], orgId: 'A' }

test('raw-material PATCH persists leadTimeDays', async () => {
  await connectDB()
  const m = await RawMaterial.create({ orgId: 'A', name: 'Rajgira', varietyKey: 'rajgira', createdBy: 'seed' })
  const res = await as(INV).patch(`/api/raw-materials/${m._id}`).send({ leadTimeDays: 10 })
  assert.equal(res.status, 200)
  const fresh = await RawMaterial.findById(m._id).lean()
  assert.equal(fresh!.leadTimeDays, 10)
})

test('packing-material PATCH persists leadTimeDays', async () => {
  await connectDB()
  const m = await PackingMaterial.create({ orgId: 'A', category: 'consumable', name: 'Stitching thread', tracking: 'manual', createdBy: 'seed' })
  const res = await as(INV).patch(`/api/materials/${m._id}`).send({ leadTimeDays: 4 })
  assert.equal(res.status, 200)
  const fresh = await PackingMaterial.findById(m._id).lean()
  assert.equal(fresh!.leadTimeDays, 4)
})
```
> If the route-contract harness's `as()` agent issues PATCH differently than shown, mirror however the **shipped** PATCH route-contract suites call it (the agent is supertest — `.patch(url).send(body)` is standard). Confirm the mount paths are `/api/raw-materials` and `/api/materials` in `app.ts` before running.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-lead-time-field.ts`
Expected: FAIL — `leadTimeDays` is `undefined` (field not in schema/allowlists; stripped).

- [ ] **Step 3: Add the field + thread it through both routes**

In `backend/src/models/RawMaterial.ts`, add after `orderMultiple`:
```ts
  leadTimeDays: { type: Number, default: 0 },        // supplier lead time (days); drives the future low-stock alert lookahead
```
In `backend/src/models/PackingMaterial.ts`, add after `orderMultiple`:
```ts
  leadTimeDays: { type: Number, default: 0 },        // supplier lead time (days); drives the future low-stock alert lookahead
```
In `backend/src/routes/rawMaterials.ts`:
- create (`POST /`): add to the `RawMaterial.create({...})` allowlist — `leadTimeDays: Number(b.leadTimeDays) || 0,`
- patch (`PATCH /:id`): add `'leadTimeDays'` to the numeric key loop —
  `for (const k of ['unitCost', 'gstRate', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'])`

In `backend/src/routes/materials.ts`:
- create (`POST /`): add to the `PackingMaterial.create({...})` allowlist — `leadTimeDays: Number(b.leadTimeDays) || 0,`
- patch (`PATCH /:id`): add `'leadTimeDays'` to the existing allowlist array (the `['name', 'preferredVendorId', 'parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'active', 'unit']` list — coerce with `Number()` like the other numeric keys there).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-lead-time-field.ts`
Expected: PASS (2 tests). Then `cd backend && npx tsc --noEmit && npm test` — full suite green.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/RawMaterial.ts backend/src/models/PackingMaterial.ts backend/src/routes/rawMaterials.ts backend/src/routes/materials.ts backend/src/test-lead-time-field.ts
git commit -m "feat(m5): leadTimeDays on raw + packing catalog models (alert-engine prerequisite)"
```

---

### Task 10: `leadTimeDays` input in both config pages

**Files:**
- Modify: `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`
- Modify: `frontend/src/materials/MaterialsConfigPage.tsx`
- Verify: `cd frontend && npm run build`

**Interfaces:**
- Consumes: the Task-9 routes (`leadTimeDays` accepted on create + PATCH).

Both pages already render a `parLevel`/`amberThreshold`/`redThreshold`/`orderMultiple` block with form state, an `EMPTY*` const, an add payload, an edit-form initializer, and a PATCH payload. Add `leadTimeDays` alongside them in each — the field is a sibling reorder parameter, so it follows the exact same wiring.

- [ ] **Step 1: `RawMaterialsConfigPage.tsx`**
  - `interface RawMaterial`: add `leadTimeDays: number`.
  - `EMPTY`: add `leadTimeDays: 0`.
  - Thresholds grid: extend the mapped key array to `(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'] as const)` (it renders one more numeric input; the `grid-cols-4` wraps cleanly).
  - `add()` payload: add `leadTimeDays: Number(form.leadTimeDays),`.
  - Edit initializer (the `setEditForm({ ... })` on the Edit button): add `leadTimeDays: m.leadTimeDays`.
  - `saveEdit()` PATCH payload: add `leadTimeDays: editForm.leadTimeDays,`.
  - Display summary line (the `par … amber … red … ×{orderMultiple}` text): append `· lead {m.leadTimeDays}d`.

- [ ] **Step 2: `MaterialsConfigPage.tsx`** (packing) — mirror the same six edits: `interface Material`, `EMPTY_MATERIAL`, the add (`apiPost('/materials', …)`) payload, the edit-form initializer, the `saveEdit` (`apiPatch('/materials/${id}', …)`) payload, and a `leadTimeDays` numeric input next to the existing `parLevel`/threshold inputs (this page lists the inputs explicitly rather than mapping an array — add one more in the same shape).

- [ ] **Step 3: Verify the build**

Run: `cd frontend && npm run build`
Expected: clean (`tsc -b && vite build`).

- [ ] **Step 4: Commit**

```bash
git add frontend/src/rawmaterials/RawMaterialsConfigPage.tsx frontend/src/materials/MaterialsConfigPage.tsx
git commit -m "feat(m5): leadTimeDays input in raw + packing material config pages"
```

---

## Self-Review

**1. Spec coverage** (M5 spec "Vendor-invoice ingestion" section):
- `parseVendorInvoice(base64)` + shape → Task 2. ✓
- `VendorInvoiceDraft` (header + lines + determined match + `contentHash` dedupe + status) → Task 3, dedupe in Task 5. ✓
- `rawMaterialDetermination` (Claude propose + match + vendor create) → Task 4. ✓ (persistent learning mapping → **deliberately deferred**, see "Design deviation".)
- Review UI (upload → correct match/qty/cost/batch + PO link) → Tasks 7–8. ✓ (**PO-link deferred**, flagged after Task 5.)
- Confirm: upsert material+price, create pending-QC lot + (PO link) → Task 6. ✓ (PO link deferred.)
- `check:anthropic` reused → Global Constraints. ✓
- Lot carries cost (for valuation) → Task 1. ✓
- Lead-time field on raw + packing catalog (alert-engine prerequisite) → Tasks 9–10. ✓ (alert engine itself **deferred** — needs Slice 4a consumption history; see "Lead-time field" note + BACKLOG.)

**2. Placeholder scan:** no TBD/TODO; every code step shows real code. FE pages reference the concrete mirror file + list exact field/endpoint differences (acceptable for a mirror; not a placeholder).

**3. Type consistency:** `ParsedInvoice`/`ParsedInvoiceLine` (Task 2) → draft line fields (Task 3) → determination `ProposedMaterial` (Task 4) → route line build (Task 5) → confirm reads `proposedVarietyKey`/`unitCost`/`batchRef` (Task 6). `recordInwarding`'s new `unitCost` (Task 1) is consumed in Task 6. `InvoiceDraft`/`InvoiceLine` FE types (Task 7) match the model. Consistent.

**Deferred (flagged, not gaps):** persistent vendor→material learning mapping; PO-line linking/reconciliation. Both noted inline with rationale.

## Notes for the executor

- This slice has **no dependency on the unbuilt 4b reversal or valuation** — it stands alone and is the prerequisite for both. After it lands, spices/makhana inwarded via invoices become cost-bearing `RawMaterial` lots automatically.
- Manual/live check (post-build): upload a real vendor PDF invoice → review → confirm → see two materials in the Raw Materials catalog with prices and two **quarantined** lots; release one via the lot disposition (Slice 2) → it opens with a `receipt` ledger row.
- Full suite must stay green: `cd backend && npx tsc --noEmit && npm test`; `cd frontend && npm run build`.
