# GRN Auto-Match & Bulk Upload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let users upload one or many client GRN PDFs from a single surface; the system reads each GRN's PO number, matches it to the right PO, reconciles at the PO level across all its dispatch challans, falls back to manual PO entry when it can't, archives the PDF, and escalates by email when a shipped PO has no GRN.

**Architecture:** GRN uploads + reconciliation move from the challan to a new per-PO `GrnReceipt` document. A two-phase flow (resolve → review → commit) parses each PDF once via Claude, caches the parse server-side (`GrnParseCache`, TTL), and commits from the cache so reviewed quantities can't drift or be tampered with. Reconciliation reuses the existing `grnReconcile.ts` engine, fed the union of a PO's dispatched lines (aggregated per SKU) instead of one challan's. Read-path consumers (dispatch history, closeout, grn-list, discrepancies, the reminder sweep) switch to reading `GrnReceipt`. A one-time migration folds existing challan GRNs into the new model.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Firebase Admin v14 (modular); Firebase Storage (client-side PDF upload); Anthropic SDK (native-PDF parse, `claude-opus-4-8`); React 19 + Vite + Tailwind v4; vitest (+ supertest L2 harness `src/test/http.ts`).

## Global Constraints

- `orgId` from `res.locals.orgId` (Firebase claim) — NEVER from `req.body`. `uploadedBy`/`createdBy` from `res.locals.uid`.
- Explicit field allowlists on every `Model.create()`/write — no `...req.body` spreads.
- Role check via the `canOperate` helper (CHALLAN_ROLES) on every new route.
- Error details logged server-side only; opaque codes to client (`grn_parse_failed`, `parse_expired`, `duplicate_grn`, `po_mismatch`).
- Backend TypeScript: `npx tsc --noEmit` before every commit. Frontend: `npm run build` (NOT `tsc --noEmit`).
- Firebase Admin/Anthropic imports modular. No new `req.body` orgId.
- `GrnReceipt.isTest` is set explicitly from the PO's challans on create — never left to a default.
- Reuse `pdfHash` from `services/poDedup.ts` for all GRN hashing (so migration dedupe matches legacy hashes).
- Reuse the existing escalation ladder (`services/escalation.ts`); no new notification channel; no ₹ in any reminder.
- Tests run with `npx vitest run <file>`; DB tests call `connectDB()` and `deleteMany({ orgId })` per test.

---

## File Structure

**Backend — create:**
- `backend/src/models/GrnReceipt.ts` — per-PO GRN store (uploads + PO-level reconciliation + status).
- `backend/src/models/GrnParseCache.ts` — short-lived parse cache (TTL index), commit's authoritative source.
- `backend/src/services/grnReceipt.ts` — `poDispatchedLines`, `recomputeAndSave`, `commitGrn`.
- `backend/src/services/grnMatch.ts` — `resolveGrnToPo` (parsed PO+client → candidate PO / no_po / ambiguous / duplicate).
- `backend/src/routes/grn.ts` — `POST /resolve`, `POST /commit`.
- `backend/src/migrate-grn-to-po.ts` — one-time migration.
- Tests: `backend/src/test-grn-reconcile-agg.ts`, `test-grn-receipt.ts`, `test-grn-match.ts`, `test-grn-routes-contract.ts`, `test-grn-migration.ts`, `test-po-no-grn-sweep.ts`, `test-grn-parse-normalize.ts`.

**Backend — modify:**
- `backend/src/services/grnParse.ts` — extract client name/GSTIN; extract a pure `normalizeParsedGrn`.
- `backend/src/services/grnReconcile.ts` — add `aggregateDispatched`.
- `backend/src/services/poCloseout.ts` — `dispatchedForPo` reads received from `GrnReceipt`; add `refreshCloseoutReconForPo`.
- `backend/src/services/receiptReminderSweep.ts` — `challan_no_grn` → `po_no_grn`.
- `backend/src/routes/challans.ts` — `/grn-list` + `/discrepancies` read `GrnReceipt`; remove `POST /:id/grn`.
- `backend/src/app.ts` — mount `grnRouter` at `/api/grn`.
- `backend/src/demo/purgeDemo.ts` — add `GrnReceipt`.

**Frontend — create/modify:**
- `frontend/src/photos/uploadPhoto.ts` — add `uploadGrnPdf` (prefix `grn`, PDF).
- `storage.rules` — add `grn/{orgId}/…` block (PDF, 25 MB).
- `frontend/src/challans/GrnUploadPage.tsx` — bulk dropzone + review table + commit.
- `frontend/src/challans/DispatchHistoryPage.tsx` — per-PO Upload GRN → PO-level resolve+commit.
- `frontend/src/challans/DiscrepanciesPage.tsx` — PO-keyed data (light).
- `frontend/src/App.tsx` — route `/dispatch/grn-upload`; nav entry.

---

*(Tasks follow in dependency order. Phase A = models + services, Phase B = routes, Phase C = sweep/migration/purge, Phase D = frontend. Each task is written in a separate section appended below.)*

---

## Phase A — Backend models & core services (dark; no nav entry)

### Task 1: `GrnReceipt` model

**Files:**
- Create: `backend/src/models/GrnReceipt.ts`
- Test: `backend/src/test-grn-receipt.ts` (created in Task 5; model is exercised there)

**Interfaces:**
- Produces: default-exported Mongoose model `GrnReceipt`. Document shape (fields used by later tasks): `orgId, poNumber, clientGstin, clientName?, grns: GrnUpload[], reconciliation?, status: 'awaiting'|'reconciled'|'discrepancy', isTest`. `GrnUpload = { uploadedAt, uploadedBy, uploadedByName?, fileHash, fileUrl?, parsedPoNumber?, parsedLines: ParsedGrnLine[] }`.

- [ ] **Step 1: Create the model**

```ts
// backend/src/models/GrnReceipt.ts
import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  clientSku: { type: String, required: true },
  batchCode: { type: String, default: null },
  receivedQty: { type: Number, required: true },
  damagedQty: { type: Number, default: null },
  rejectedQty: { type: Number, default: null },
}, { _id: false })

const UploadSchema = new Schema({
  uploadedAt: { type: Date, required: true },
  uploadedBy: { type: String, required: true },
  uploadedByName: { type: String, default: null },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },        // null for pre-migration legacy entries (file was discarded)
  parsedPoNumber: { type: String, default: null },
  parsedLines: { type: [ParsedLineSchema], default: [] },
}, { _id: false })

const ReconLineSchema = new Schema({
  clientSku: String, dispatchedUnits: Number, receivedUnits: Number,
  qtyStatus: { type: String, enum: ['match', 'short', 'excess', 'not_received'] },
  invoicedValue: Number, receivedValue: Number, valueVariance: Number,
}, { _id: false })

const ReconSchema = new Schema({
  lines: { type: [ReconLineSchema], default: [] },
  totalInvoiced: Number, totalReceivedValue: Number, totalValueVariance: Number,
  hasDiscrepancy: Boolean,
}, { _id: false })

// One row per (orgId, poNumber, clientGstin). GRN uploads + PO-level reconciliation live here, NOT on
// the challan — a PO can ship on several challans and its GRNs reconcile against the whole PO.
const GrnReceiptSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  clientName: { type: String, default: null },
  grns: { type: [UploadSchema], default: [] },
  reconciliation: { type: ReconSchema, default: null },
  status: { type: String, enum: ['awaiting', 'reconciled', 'discrepancy'], default: 'awaiting' },
  isTest: { type: Boolean, default: false },   // ALWAYS set explicitly from the PO's challans on create
}, { timestamps: true })

GrnReceiptSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1 }, { unique: true })

export default model('GrnReceipt', GrnReceiptSchema)
```

- [ ] **Step 2: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/models/GrnReceipt.ts
git commit -m "feat(grn): add per-PO GrnReceipt model"
```

---

### Task 2: `GrnParseCache` model (TTL)

**Files:**
- Create: `backend/src/models/GrnParseCache.ts`

**Interfaces:**
- Produces: default-exported model `GrnParseCache`. Shape: `{ orgId, fileHash, fileUrl?, parsedPoNumber?, parsedClient?, parsedLines, createdAt }`. Unique on `(orgId, fileHash)`; TTL-expires ~2h after `createdAt`.

- [ ] **Step 1: Create the model**

```ts
// backend/src/models/GrnParseCache.ts
import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  clientSku: String, batchCode: { type: String, default: null }, receivedQty: Number,
  damagedQty: { type: Number, default: null }, rejectedQty: { type: Number, default: null },
}, { _id: false })

// Short-lived home for a parsed GRN between /grn/resolve (parse, once) and /grn/commit (write). Commit
// reads the parse from HERE, never from the request body, so reviewed quantities can't be tampered with.
const GrnParseCacheSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },
  parsedPoNumber: { type: String, default: null },
  parsedClient: { name: { type: String, default: null }, gstin: { type: String, default: null } },
  parsedLines: { type: [ParsedLineSchema], default: [] },
  createdAt: { type: Date, default: Date.now },
})

GrnParseCacheSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
GrnParseCacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 60 * 60 })  // TTL: 2 hours

export default model('GrnParseCache', GrnParseCacheSchema)
```

- [ ] **Step 2: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/models/GrnParseCache.ts
git commit -m "feat(grn): add GrnParseCache (TTL) for resolve→commit"
```

---

### Task 3: `grnParse` — extract client + pure `normalizeParsedGrn`

**Files:**
- Modify: `backend/src/services/grnParse.ts`
- Test: `backend/src/test-grn-parse-normalize.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `ParsedGrn = { poNumber?: string|null; client: { name: string|null; gstin: string|null }; lines: ParsedGrnLine[] }`; exported pure `normalizeParsedGrn(raw: any): ParsedGrn`; `parseGrnPdf(base64): Promise<ParsedGrn>` (unchanged signature, richer return).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grn-parse-normalize.ts
import { test, expect } from 'vitest'
import { normalizeParsedGrn } from './services/grnParse'

test('normalizeParsedGrn: keeps client, trims PO, drops junk lines', () => {
  const out = normalizeParsedGrn({
    poNumber: '  BLRPO126101 ',
    client: { name: ' NOICE ', gstin: '29AAPCM0407K1Z7' },
    lines: [
      { clientSku: 'SKU1', batchCode: 'B1', receivedQty: 10 },
      { clientSku: '', receivedQty: 5 },            // no SKU → dropped
      { clientSku: 'SKU2', receivedQty: 'x' },       // non-finite qty → dropped
    ],
  })
  expect(out.poNumber).toBe('BLRPO126101')
  expect(out.client).toEqual({ name: 'NOICE', gstin: '29AAPCM0407K1Z7' })
  expect(out.lines).toEqual([{ clientSku: 'SKU1', batchCode: 'B1', receivedQty: 10, damagedQty: null, rejectedQty: null }])
})

test('normalizeParsedGrn: absent client → nulls, absent PO → null', () => {
  const out = normalizeParsedGrn({ lines: [] })
  expect(out.poNumber).toBeNull()
  expect(out.client).toEqual({ name: null, gstin: null })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-parse-normalize.ts`
Expected: FAIL — `normalizeParsedGrn` is not exported.

- [ ] **Step 3: Implement**

Replace the body of `backend/src/services/grnParse.ts` with:

```ts
import Anthropic from '@anthropic-ai/sdk'

export interface ParsedGrnLine { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }
export interface ParsedGrn { poNumber?: string | null; client: { name: string | null; gstin: string | null }; lines: ParsedGrnLine[] }

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
export function normalizeParsedGrn(raw: any): ParsedGrn {
  const poRaw = raw?.poNumber
  const poNumber = typeof poRaw === 'string' && poRaw.trim() ? poRaw.trim() : null
  const nameRaw = raw?.client?.name
  const gstinRaw = raw?.client?.gstin
  const client = {
    name: typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : null,
    gstin: typeof gstinRaw === 'string' && gstinRaw.trim() ? gstinRaw.trim() : null,
  }
  const lines: ParsedGrnLine[] = (raw?.lines ?? [])
    .filter((l: any) => l && l.clientSku && Number.isFinite(l.receivedQty))
    .map((l: any) => ({
      clientSku: String(l.clientSku), batchCode: l.batchCode ?? null,
      receivedQty: Number(l.receivedQty),
      damagedQty: Number.isFinite(l.damagedQty) ? Number(l.damagedQty) : null,
      rejectedQty: Number.isFinite(l.rejectedQty) ? Number(l.rejectedQty) : null,
    }))
  return { poNumber, client, lines }
}

// Parse a client GRN PDF into received quantities + PO + client by handing the PDF straight to Claude.
export async function parseGrnPdf(base64Pdf: string): Promise<ParsedGrn> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })

  const instruction = `Extract this Goods Receipt Note (GRN). Return ONLY a JSON object, no prose:
{"poNumber": string|null,            // the purchase-order number this GRN references, if shown
 "client": {"name": string|null,     // the receiving client/company name, if shown
            "gstin": string|null},   // the client's GSTIN, if shown
 "lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units actually received/accepted (integer)
            "damagedQty": number|null,
            "rejectedQty": number|null}]}
Quantities are integers. Ignore prices. If a column is absent, use null.`

  const resp = await client.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64Pdf } },
        { type: 'text', text: instruction },
      ],
    }],
  })

  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  return normalizeParsedGrn(JSON.parse(json))
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grn-parse-normalize.ts && npx tsc --noEmit`
Expected: PASS; no type errors. (Note: `challans.ts` still imports `parseGrnPdf` — its `.poNumber`/`.lines` usage is unaffected; the added `.client` is ignored. `challans.ts` is edited in Task 9.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/grnParse.ts backend/src/test-grn-parse-normalize.ts
git commit -m "feat(grn): parse client identity + extract pure normalizeParsedGrn"
```

---

### Task 4: `aggregateDispatched` in `grnReconcile.ts`

**Files:**
- Modify: `backend/src/services/grnReconcile.ts`
- Test: `backend/src/test-grn-reconcile-agg.ts`

**Interfaces:**
- Consumes: existing `ChallanLineLite`, `GrnMatchBy`, `reconcile`, `aggregateReceived`.
- Produces: `aggregateDispatched(lines: ChallanLineLite[], matchBy?: GrnMatchBy): ChallanLineLite[]` — collapses a PO's dispatched lines to one per SKU(+batch) key, summing `dispatchedUnits`. Needed so a PO whose same SKU shipped on two challans reconciles as one line (mirrors `aggregateReceived`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grn-reconcile-agg.ts
import { test, expect } from 'vitest'
import { aggregateDispatched, aggregateReceived, reconcile } from './services/grnReconcile'

test('aggregateDispatched: same SKU across two loads sums to one line', () => {
  const out = aggregateDispatched([
    { clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
    { clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
  ], 'sku')
  expect(out.length).toBe(1)
  expect(out[0].dispatchedUnits).toBe(70)
})

test('PO-level reconcile: split-SKU PO fully received shows match, no discrepancy', () => {
  const dispatched = aggregateDispatched([
    { clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
    { clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, po: 'PO1' },
  ], 'sku')
  const received = aggregateReceived([{ clientSku: 'S1', receivedQty: 70, po: 'PO1' }], 'sku')
  const recon = reconcile(dispatched, received, 'inter', 'sku')
  expect(recon.hasDiscrepancy).toBe(false)
  expect(recon.lines[0].receivedUnits).toBe(70)
  expect(recon.lines[0].qtyStatus).toBe('match')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-reconcile-agg.ts`
Expected: FAIL — `aggregateDispatched` is not exported.

- [ ] **Step 3: Implement — add to `grnReconcile.ts` (after `aggregateReceived`)**

```ts
// Sum dispatched units per SKU(+batch) key BEFORE reconciling a whole PO. A PO shipped in partial loads
// has the same SKU on several challan lines; reconcile() matches ONE received line per dispatched line,
// so the PO's dispatched lines must be collapsed to one-per-key first (mirrors aggregateReceived) — else
// only the first load's line matches and the rest read not_received.
export function aggregateDispatched(lines: ChallanLineLite[], matchBy: GrnMatchBy = 'sku_batch'): ChallanLineLite[] {
  const map = new Map<string, ChallanLineLite>()
  for (const l of lines) {
    const skuKey = matchBy === 'sku' ? l.clientSku : `${l.clientSku} ${l.batchCode ?? ''}`
    const key = `${skuKey} ${l.po ?? ''}`
    const ex = map.get(key)
    if (ex) ex.dispatchedUnits += l.dispatchedUnits
    else map.set(key, { ...l })
  }
  return [...map.values()]
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grn-reconcile-agg.ts && npx tsc --noEmit`
Expected: PASS; no type errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/grnReconcile.ts backend/src/test-grn-reconcile-agg.ts
git commit -m "feat(grn): aggregateDispatched for PO-level reconcile across split loads"
```

---

### Task 5: `grnReceipt` service — dispatched lines, recompute, commit

**Files:**
- Create: `backend/src/services/grnReceipt.ts`
- Test: `backend/src/test-grn-receipt.ts`

**Interfaces:**
- Consumes: `GrnReceipt` (Task 1); `aggregateDispatched`/`aggregateReceived`/`reconcile`/`grnMatchStrategy` (grnReconcile); `refreshCloseoutReconForPo` (Task 7 — declared here as an import; Task 7 lands the implementation and both are committed before Task 8 uses them).
- Produces:
  - `poDispatchedLines(orgId, poNumber, clientGstin): Promise<{ lines: ChallanLineLite[]; gstMode: 'intra'|'inter' }>`
  - `recomputeAndSave(doc, orgId, poNumber, clientGstin): Promise<void>` (recomputes reconciliation, saves the receipt, flips challan statuses, refreshes closeout)
  - `commitGrn(orgId, poNumber, clientGstin, entry): Promise<{ ok: boolean; error?: string }>` where `entry = { uploadedBy, uploadedByName?, fileHash, fileUrl?, parsedPoNumber?, parsedLines }`.

**Note on import order:** Task 5 imports `refreshCloseoutReconForPo` from `poCloseout` (Task 7). Implement Task 7 immediately after Task 5 in the same working session; run tsc only after Task 7 lands. (Both are committed before any route/Task 8 consumes them.)

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grn-receipt.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { commitGrn, poDispatchedLines } from './services/grnReceipt'

const ORG = 'grn-receipt-test'
const GSTIN = '29AAAAA0000A1Z5'

async function reset() {
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
}

test('poDispatchedLines: unions single-PO challans, skips legacy multi-PO', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ jobId: undefined, clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1', 'PO2'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ clientSku: 'S1', dispatchedUnits: 999, unitSellPrice: 100, gstRate: 5 }] })  // legacy multi-PO → skipped
  const { lines, gstMode } = await poDispatchedLines(ORG, 'PO1', GSTIN)
  expect(gstMode).toBe('inter')
  expect(lines.map(l => l.dispatchedUnits)).toEqual([30])
})

test('commitGrn: fully-received PO reconciles, flips challans, dedupes by hash', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', isTest: true,
    lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const r1 = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h1', fileUrl: 'url1',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect(r1.ok).toBe(true)

  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(gr.isTest).toBe(true)                                   // inherited from the challan
  expect(gr.reconciliation.totalReceivedValue).toBe(2100)        // 20*100*1.05
  const ch = await Challan.findOne({ orgId: ORG, poNumbers: 'PO1' }).lean() as any
  expect(ch.status).toBe('reconciled')                           // challan flipped

  const dup = await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h1',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect(dup).toEqual({ ok: false, error: 'duplicate_grn' })
})

test('commitGrn: short receipt → discrepancy status', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u1', fileHash: 'h2',
    parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 15 }] })
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.status).toBe('discrepancy')
  const ch = await Challan.findOne({ orgId: ORG, poNumbers: 'PO1' }).lean() as any
  expect(ch.status).toBe('discrepancy')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-receipt.ts`
Expected: FAIL — `services/grnReceipt` does not exist.

- [ ] **Step 3: Implement `backend/src/services/grnReceipt.ts`**

```ts
import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import {
  ChallanLineLite, GrnMatchBy, aggregateDispatched, aggregateReceived, grnMatchStrategy, reconcile,
} from './grnReconcile'
import { refreshCloseoutReconForPo } from './poCloseout'

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy']

export interface GrnCommitEntry {
  uploadedBy: string; uploadedByName?: string | null; fileHash: string; fileUrl?: string | null
  parsedPoNumber?: string | null
  parsedLines: { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[]
}

// Every dispatched line of ONE PO, unioned across its single-PO challans. Legacy multi-PO challans (Phase C
// debris) are skipped so they can't credit units to this PO. gstMode is the PO's (its challans share one).
export async function poDispatchedLines(
  orgId: string, poNumber: string, _clientGstin: string,
): Promise<{ lines: ChallanLineLite[]; gstMode: 'intra' | 'inter' }> {
  const challans = await Challan.find({ orgId, poNumbers: poNumber, status: { $in: DISPATCHED_STATUSES } }).lean()
  const lines: ChallanLineLite[] = []
  let gstMode: 'intra' | 'inter' = 'inter'
  for (const c of challans as any[]) {
    if ((c.poNumbers as string[] | undefined)?.length !== 1) continue
    gstMode = (c.gstMode as 'intra' | 'inter') ?? gstMode
    for (const l of (c.lines as any[]) ?? []) {
      lines.push({
        clientSku: l.clientSku, batchCode: l.batchCode ?? undefined,
        dispatchedUnits: Number(l.dispatchedUnits) || 0, unitSellPrice: Number(l.unitSellPrice) || 0,
        gstRate: Number(l.gstRate) || 0, po: poNumber,
      })
    }
  }
  return { lines, gstMode }
}

// Recompute this PO's reconciliation from all its GRN uploads + all its dispatched lines, save the receipt,
// flip the PO's challans to match, and refresh a closeout snapshot if the PO is already closed.
export async function recomputeAndSave(doc: any, orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const { lines, gstMode } = await poDispatchedLines(orgId, poNumber, clientGstin)
  const matchBy: GrnMatchBy = grnMatchStrategy(clientGstin)
  const dispatched = aggregateDispatched(lines, matchBy)
  const received = aggregateReceived(
    (doc.grns as any[]).flatMap(u => (u.parsedLines as any[]).map(p => ({
      clientSku: p.clientSku, batchCode: p.batchCode ?? undefined, receivedQty: p.receivedQty, po: poNumber,
    }))),
    matchBy,
  )
  const recon = reconcile(dispatched, received, gstMode, matchBy)
  const reconLines = recon.lines.map(l => ({
    clientSku: l.receivedUnits != null ? (dispatched.find(d => d.dispatchedUnits === l.dispatchedUnits)?.clientSku ?? '') : '',
    dispatchedUnits: l.dispatchedUnits, receivedUnits: l.receivedUnits, qtyStatus: l.qtyStatus,
    invoicedValue: l.invoicedValue, receivedValue: l.receivedValue, valueVariance: l.valueVariance,
  }))
  doc.set({
    reconciliation: { ...recon, lines: reconLines },
    status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled',
  })
  doc.markModified('grns'); doc.markModified('reconciliation')
  await doc.save()
  await Challan.updateMany(
    { orgId, poNumbers: poNumber, status: { $in: DISPATCHED_STATUSES } },
    { $set: { status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled' } },
  )
  try { await refreshCloseoutReconForPo(orgId, poNumber, clientGstin) }
  catch (e) { console.error('[grn closeout refresh]', e) }
}

// Append one GRN to a PO's receipt (creating it, inheriting isTest from the PO's challans) and recompute.
export async function commitGrn(
  orgId: string, poNumber: string, clientGstin: string, entry: GrnCommitEntry,
): Promise<{ ok: boolean; error?: string }> {
  let doc = await GrnReceipt.findOne({ orgId, poNumber, clientGstin })
  if (doc && (doc.get('grns') as any[]).some(g => g.fileHash === entry.fileHash)) {
    return { ok: false, error: 'duplicate_grn' }
  }
  if (!doc) {
    const anyCh = await Challan.findOne({ orgId, poNumbers: poNumber }).select('isTest clientName').lean() as any
    doc = new GrnReceipt({
      orgId, poNumber, clientGstin,
      clientName: anyCh?.clientName ?? null, isTest: !!anyCh?.isTest, grns: [],
    })
  }
  ;(doc.get('grns') as any[]).push({
    uploadedAt: new Date(), uploadedBy: entry.uploadedBy, uploadedByName: entry.uploadedByName ?? null,
    fileHash: entry.fileHash, fileUrl: entry.fileUrl ?? null,
    parsedPoNumber: entry.parsedPoNumber ?? null, parsedLines: entry.parsedLines,
  })
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
  return { ok: true }
}
```

**Note on `reconLines` clientSku:** `reconcile()`'s output lines don't carry the SKU. The mapping above is fragile (matches by dispatchedUnits). Task 5 Step 3b hardens it.

- [ ] **Step 3b: Harden the SKU on recon lines**

`reconcile()` returns `challanLineIndex` (the index into the dispatched array it was given). Use it directly instead of matching by units. Replace the `reconLines` mapping with:

```ts
  const reconLines = recon.lines.map(l => ({
    clientSku: dispatched[(l as any).challanLineIndex]?.clientSku ?? '',
    dispatchedUnits: l.dispatchedUnits, receivedUnits: l.receivedUnits, qtyStatus: l.qtyStatus,
    invoicedValue: l.invoicedValue, receivedValue: l.receivedValue, valueVariance: l.valueVariance,
  }))
```

(`reconcile` sets `challanLineIndex: i` where `i` indexes the `dispatched` array we passed — see `grnReconcile.ts:68`.)

- [ ] **Step 4: Run test (after Task 7 lands `refreshCloseoutReconForPo`)**

Run: `cd backend && npx vitest run src/test-grn-receipt.ts && npx tsc --noEmit`
Expected: PASS; no type errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/grnReceipt.ts backend/src/test-grn-receipt.ts
git commit -m "feat(grn): grnReceipt service — PO-level recompute + commit"
```

---

### Task 6: `grnMatch` service — resolve parsed GRN → PO

**Files:**
- Create: `backend/src/services/grnMatch.ts`
- Test: `backend/src/test-grn-match.ts`

**Interfaces:**
- Consumes: `buildDispatchHistory` (dispatchHistory.ts) for candidate POs; `GrnReceipt` for duplicate check; `ParsedGrn` (grnParse).
- Produces:
  - `GrnCandidate = { poNumber: string; clientGstin: string; clientName: string | null }`
  - `GrnResolution = { fileHash; fileUrl?; parsedPoNumber: string|null; parsedClient: { name: string|null; gstin: string|null }; resolution: 'matched'|'no_po'|'ambiguous'|'duplicate'; matchedPo?: GrnCandidate; candidatePos?: GrnCandidate[] }`
  - `resolveGrnToPo(orgId, parsed: ParsedGrn, fileHash, fileUrl?): Promise<GrnResolution>`

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grn-match.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import GrnReceipt from './models/GrnReceipt'
import { resolveGrnToPo } from './services/grnMatch'

const ORG = 'grn-match-test'

async function reset() {
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }),
    Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
}

async function seedPo(poNumber: string, gstin: string, clientName: string) {
  await PoDraft.create({ orgId: ORG, poNumber, clientName, clientGstin: gstin, createdBy: 's', status: 'created',
    dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber, clientGstin: gstin, lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 10, deliveryDeadline: new Date('2026-07-04'),
    createdBy: 's', poNumber, clientGstin: gstin, status: 'dispatched', sourceAllocations: [{ poNumber, clientGstin: gstin, units: 10 }] })
  await Challan.create({ orgId: ORG, clientGstin: gstin, clientName, poNumbers: [poNumber], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
}

test('unique PO → matched', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  const r = await resolveGrnToPo(ORG, { poNumber: 'po1', client: { name: null, gstin: null }, lines: [] }, 'h1', 'url1')
  expect(r.resolution).toBe('matched')
  expect(r.matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
})

test('no PO parsed → no_po; unknown PO → no_po', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  expect((await resolveGrnToPo(ORG, { poNumber: null, client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
  expect((await resolveGrnToPo(ORG, { poNumber: 'NOPE', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)).resolution).toBe('no_po')
})

test('same PO number, two clients → ambiguous unless client narrows it', async () => {
  await connectDB(); await reset(); await seedPo('DUP', 'G1', 'Acme'); await seedPo('DUP', 'G2', 'Beta')
  const amb = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: null }, lines: [] }, 'h', undefined)
  expect(amb.resolution).toBe('ambiguous')
  expect(amb.candidatePos?.length).toBe(2)
  const narrowed = await resolveGrnToPo(ORG, { poNumber: 'DUP', client: { name: null, gstin: 'G2' }, lines: [] }, 'h', undefined)
  expect(narrowed.resolution).toBe('matched')
  expect(narrowed.matchedPo?.clientGstin).toBe('G2')
})

test('already-uploaded file hash → duplicate', async () => {
  await connectDB(); await reset(); await seedPo('PO1', 'G1', 'Acme')
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO1', clientGstin: 'G1', clientName: 'Acme', isTest: false,
    grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'dup', parsedLines: [] }] })
  const r = await resolveGrnToPo(ORG, { poNumber: 'PO1', client: { name: null, gstin: null }, lines: [] }, 'dup', undefined)
  expect(r.resolution).toBe('duplicate')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-match.ts`
Expected: FAIL — `services/grnMatch` does not exist.

- [ ] **Step 3: Implement `backend/src/services/grnMatch.ts`**

```ts
import GrnReceipt from '../models/GrnReceipt'
import { buildDispatchHistory } from './dispatchHistory'
import type { ParsedGrn } from './grnParse'

export interface GrnCandidate { poNumber: string; clientGstin: string; clientName: string | null }
export interface GrnResolution {
  fileHash: string
  fileUrl?: string
  parsedPoNumber: string | null
  parsedClient: { name: string | null; gstin: string | null }
  resolution: 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
  matchedPo?: GrnCandidate
  candidatePos?: GrnCandidate[]
}

// Resolve a parsed GRN to exactly one PO, or say why it can't. Candidate POs are the org's dispatch-history
// rows (open AND closed — a GRN routinely arrives after a PO closes). A repeated PO number across clients is
// narrowed by the parsed client (GSTIN first, then a name substring); still >1 → ambiguous (operator picks).
export async function resolveGrnToPo(
  orgId: string, parsed: ParsedGrn, fileHash: string, fileUrl?: string,
): Promise<GrnResolution> {
  const po = (parsed.poNumber ?? '').trim()
  const base = {
    fileHash, fileUrl, parsedPoNumber: po || null,
    parsedClient: { name: parsed.client?.name ?? null, gstin: parsed.client?.gstin ?? null },
  }
  if (!po) return { ...base, resolution: 'no_po' }

  const rows = await buildDispatchHistory(orgId)
  let matches: GrnCandidate[] = rows
    .filter(r => r.poNumber.toUpperCase() === po.toUpperCase())
    .map(r => ({ poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName }))
  if (!matches.length) return { ...base, resolution: 'no_po' }

  if (matches.length > 1 && base.parsedClient.gstin) {
    const g = matches.filter(m => m.clientGstin.toUpperCase() === base.parsedClient.gstin!.toUpperCase())
    if (g.length) matches = g
  }
  if (matches.length > 1 && base.parsedClient.name) {
    const nm = matches.filter(m => (m.clientName ?? '').toLowerCase().includes(base.parsedClient.name!.toLowerCase()))
    if (nm.length) matches = nm
  }
  if (matches.length > 1) return { ...base, resolution: 'ambiguous', candidatePos: matches }

  const only = matches[0]
  const gr = await GrnReceipt.findOne({ orgId, poNumber: only.poNumber, clientGstin: only.clientGstin }).select('grns.fileHash').lean() as any
  if (gr && (gr.grns as any[]).some(g => g.fileHash === fileHash)) return { ...base, resolution: 'duplicate', matchedPo: only }
  return { ...base, resolution: 'matched', matchedPo: only }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grn-match.ts && npx tsc --noEmit`
Expected: PASS; no type errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/grnMatch.ts backend/src/test-grn-match.ts
git commit -m "feat(grn): resolveGrnToPo — parsed GRN → PO (matched/no_po/ambiguous/duplicate)"
```

---

### Task 7: `poCloseout` — read received from `GrnReceipt`; `refreshCloseoutReconForPo`

**Files:**
- Modify: `backend/src/services/poCloseout.ts`
- Test: `backend/src/test-grn-receipt.ts` (extended)

**Interfaces:**
- Consumes: `GrnReceipt`.
- Produces: `dispatchedForPo` now sources `receivedValue` from the PO's `GrnReceipt.reconciliation.totalReceivedValue` (was per-challan recon); `refreshCloseoutReconForPo(orgId, poNumber, clientGstin): Promise<void>` (replaces the challan-scoped `refreshCloseoutReconForChallan`; the old export is kept as a thin wrapper for any existing caller).

- [ ] **Step 1: Add a test to `test-grn-receipt.ts`**

Append:

```ts
import PoCloseout from './models/PoCloseout'
import { dispatchedForPo } from './services/poCloseout'

test('dispatchedForPo: receivedValue comes from the PO GrnReceipt, not the challan', async () => {
  await connectDB(); await reset()
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's',
    lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
  // No GRN yet → received is null.
  expect((await dispatchedForPo(ORG, 'PO1', GSTIN)).receivedValue).toBeNull()
  // After a full GRN → received = 2100.
  await commitGrn(ORG, 'PO1', GSTIN, { uploadedBy: 'u', fileHash: 'hx', parsedPoNumber: 'PO1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] })
  expect((await dispatchedForPo(ORG, 'PO1', GSTIN)).receivedValue).toBe(2100)
})
```

Add `PoCloseout` to the `reset()` deleteMany list in this file.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-receipt.ts -t "receivedValue comes from"`
Expected: FAIL — `dispatchedForPo` still returns received from the (absent) challan recon → `null` even after commit.

- [ ] **Step 3: Edit `poCloseout.ts`**

Add the import at the top:

```ts
import GrnReceipt from '../models/GrnReceipt'
```

Replace `dispatchedForPo` (currently `poCloseout.ts:47-75`) with a version that keeps units/value/challanIds from challans but pulls received from the PO receipt:

```ts
export async function dispatchedForPo(orgId: string, poNumber: string, clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  const jobs = await ProductionJob.find({
    orgId, $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  }).select('_id').lean()
  if (!jobs.length) return { units: 0, value: 0, receivedValue: null, challanIds: [] }
  const jobIdSet = new Set(jobs.map(j => String(j._id)))
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, poNumbers: poNumber, 'lines.jobId': { $in: jobs.map(j => j._id) } }).lean()
  let units = 0, value = 0
  const challanIds = new Set<string>()
  for (const c of challans) {
    if (((c as any).poNumbers as string[] | undefined)?.length !== 1) continue
    ;(c.lines as any[]).forEach((l) => {
      if (!jobIdSet.has(String(l.jobId))) return
      const u = Number(l.dispatchedUnits) || 0
      if (u <= 0) return
      units += u
      value += challanDispatchedValue([{ clientSku: '', dispatchedUnits: u, unitSellPrice: Number(l.unitSellPrice) || 0, gstRate: Number(l.gstRate) || 0 }], 'inter')
      challanIds.add(String(c._id))
    })
  }
  const gr = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('reconciliation grns').lean() as any
  const receivedValue = gr && (gr.grns as any[])?.length ? round2(Number(gr.reconciliation?.totalReceivedValue) || 0) : null
  return { units: round2(units), value: round2(value), receivedValue, challanIds: [...challanIds] }
}
```

Then replace `refreshCloseoutReconForChallan` (currently `poCloseout.ts:104-115`) with the PO-scoped version + a back-compat wrapper:

```ts
// After a GRN reconciles a PO whose snapshot already exists, refresh that snapshot's reconGap/MLOT.
// dispatchGap + orderedValue stay frozen; only the received/recon side fills in. No-op if no snapshot.
export async function refreshCloseoutReconForPo(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin })
  if (!snap) return
  const d = await dispatchedForPo(orgId, poNumber, clientGstin)
  const mlot = computeMlot({ orderedValue: snap.get('orderedValue'), dispatchedValue: snap.get('dispatchedValue'), receivedValue: d.receivedValue })
  snap.set({ receivedValue: d.receivedValue, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal })
  await snap.save()
}

// Back-compat: resolve a challan to its PO then delegate. Kept for any caller still passing a challanId.
export async function refreshCloseoutReconForChallan(orgId: string, challanId: string): Promise<void> {
  const ch = await Challan.findOne({ _id: challanId, orgId }).select('poNumbers clientGstin').lean()
  if (!ch) return
  const poNumber = ((ch.poNumbers as string[]) ?? [])[0]
  if (!poNumber) return
  await refreshCloseoutReconForPo(orgId, poNumber, ch.clientGstin as string)
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx vitest run src/test-grn-receipt.ts && npx tsc --noEmit`
Expected: PASS (all grn-receipt tests, including the new one and the Task 5 tests). Then run the closeout/dispatch-history suites to confirm no regression:

Run: `npx vitest run src/test-dispatch-history.ts src/test-po-completion.ts`
Expected: PASS. (If a pre-existing test seeded `challan.grnReconciliation` and asserted a non-null received value, update it to seed a `GrnReceipt` instead — that data now lives on the receipt.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poCloseout.ts backend/src/test-grn-receipt.ts
git commit -m "feat(grn): dispatchedForPo reads received from GrnReceipt; PO-scoped closeout refresh"
```

---

## Phase B — Routes

### Task 8: `grn` router (`/resolve`, `/commit`) + mount

**Files:**
- Create: `backend/src/routes/grn.ts`
- Modify: `backend/src/app.ts` (mount at `/api/grn`)
- Test: `backend/src/test-grn-routes-contract.ts`

**Interfaces:**
- Consumes: `parseGrnPdf` (grnParse), `resolveGrnToPo` (grnMatch), `commitGrn` (grnReceipt), `pdfHash` (poDedup), `GrnParseCache`, `requireAuth`/role helpers (mirror challans.ts).
- Produces HTTP:
  - `POST /api/grn/resolve` body `{ files: [{ fileName?, fileUrl?, dataBase64 }] }` → `{ results: GrnResolution[] }` (each carries `fileName`). Populates `GrnParseCache`.
  - `POST /api/grn/commit` body `{ items: [{ fileHash, poNumber, clientGstin }] }` → `{ results: [{ fileHash, ok, error? }] }`. Reads parse from `GrnParseCache`, calls `commitGrn`, deletes the cache row.

- [ ] **Step 1: Write the failing test (guard rails, parse mocked)**

```ts
// backend/src/test-grn-routes-contract.ts
import { test, expect, vi } from 'vitest'
import { connectDB } from './db'
import { as, anon, expectDenied } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import GrnParseCache from './models/GrnParseCache'
import { pdfHash } from './services/poDedup'

// Parse is the only thing that would hit the network — stub it to canned output.
vi.mock('./services/grnParse', () => ({
  parseGrnPdf: vi.fn(async () => ({ poNumber: 'PO1', client: { name: null, gstin: null }, lines: [{ clientSku: 'S1', batchCode: null, receivedQty: 20, damagedQty: null, rejectedQty: null }] })),
  normalizeParsedGrn: (x: any) => x,
}))

const OP = { roles: ['ops_manager'], orgId: 'A' }

async function seedPoA() {
  await Promise.all([PoDraft.deleteMany({ orgId: 'A' }), ProductionJob.deleteMany({ orgId: 'A' }), Challan.deleteMany({ orgId: 'A' }), GrnReceipt.deleteMany({ orgId: 'A' }), GrnParseCache.deleteMany({ orgId: 'A' })])
  await PoDraft.create({ orgId: 'A', poNumber: 'PO1', clientName: 'Acme', clientGstin: 'G1', createdBy: 's', status: 'created', dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [{ poNumber: 'PO1', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 20, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: 'A', product: 'X', productCategory: 'flour', qty: 20, deliveryDeadline: new Date('2026-07-04'), createdBy: 's', poNumber: 'PO1', clientGstin: 'G1', status: 'dispatched', sourceAllocations: [{ poNumber: 'PO1', clientGstin: 'G1', units: 20 }] })
  await Challan.create({ orgId: 'A', clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-04'), lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })
}

test('resolve + commit require auth and a challan role', async () => {
  await connectDB()
  expectDenied(await anon().post('/api/grn/resolve').send({ files: [] }))
  expectDenied(await as({ roles: ['miller'], orgId: 'A' }).post('/api/grn/resolve').send({ files: [] }))
  expectDenied(await as({ roles: ['miller'], orgId: 'A' }).post('/api/grn/commit').send({ items: [] }))
})

test('resolve matches a PO and caches the parse; commit reconciles it', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  const resolve = await as(OP).post('/api/grn/resolve').send({ files: [{ fileName: 'g.pdf', fileUrl: 'url1', dataBase64: b64 }] })
  expect(resolve.status).toBe(200)
  expect(resolve.body.results[0].resolution).toBe('matched')
  expect(resolve.body.results[0].matchedPo).toMatchObject({ poNumber: 'PO1', clientGstin: 'G1' })
  // cache populated
  expect(await GrnParseCache.findOne({ orgId: 'A', fileHash: pdfHash(b64) })).toBeTruthy()

  const commit = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1' }] })
  expect(commit.status).toBe(200)
  expect(commit.body.results[0]).toMatchObject({ ok: true })
  const gr = await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1' }).lean() as any
  expect(gr.status).toBe('reconciled')
  expect(await GrnParseCache.findOne({ orgId: 'A', fileHash: pdfHash(b64) })).toBeNull()   // cache consumed
})

test('commit with an expired/absent cache entry returns parse_expired (no write)', async () => {
  await connectDB(); await seedPoA()
  const res = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: 'never-cached', poNumber: 'PO1', clientGstin: 'G1' }] })
  expect(res.status).toBe(200)
  expect(res.body.results[0]).toMatchObject({ ok: false, error: 'parse_expired' })
  expect(await GrnReceipt.findOne({ orgId: 'A', poNumber: 'PO1' })).toBeNull()
})

test('commit is org-scoped — a PO from org B cannot be targeted from org A', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  await as(OP).post('/api/grn/resolve').send({ files: [{ fileUrl: 'u', dataBase64: b64 }] })
  const res = await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1', orgId: 'B' }] })
  // orgId in body is ignored; the write stays in org A.
  expect(res.body.results[0]).toMatchObject({ ok: true })
  expect(await GrnReceipt.findOne({ orgId: 'B' })).toBeNull()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-routes-contract.ts`
Expected: FAIL — no `/api/grn` routes mounted (404 / denial mismatches).

- [ ] **Step 3: Implement `backend/src/routes/grn.ts`**

```ts
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseGrnPdf } from '../services/grnParse'
import { resolveGrnToPo } from '../services/grnMatch'
import { commitGrn } from '../services/grnReceipt'
import GrnParseCache from '../models/GrnParseCache'

const router = Router()

const CHALLAN_ROLES = ['supervisor', 'ops_manager', 'plant_manager']   // matches challans.ts:21
const canOperate = (res: any) => CHALLAN_ROLES.some(r => hasRole(res, r))

// Phase 1: parse each uploaded GRN once, cache the parse (authoritative for commit), return a preview row.
router.post('/resolve', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const files = Array.isArray(req.body?.files) ? req.body.files : []
  const results: any[] = []
  for (const f of files) {
    const dataBase64 = String(f?.dataBase64 ?? '')
    const fileUrl = typeof f?.fileUrl === 'string' ? f.fileUrl : undefined
    const fileName = typeof f?.fileName === 'string' ? f.fileName : undefined
    if (!dataBase64) { results.push({ fileName, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, fileHash: '', error: 'no_file' }); continue }
    // Reject a fileUrl that isn't this org's GRN prefix (the client uploads to grn/{orgId}/...).
    if (fileUrl && !fileUrl.includes(`/grn%2F${orgId}%2F`) && !fileUrl.includes(`/grn/${orgId}/`)) {
      results.push({ fileName, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, fileHash: '', error: 'bad_file_url' }); continue
    }
    const fileHash = pdfHash(dataBase64)
    try {
      const parsed = await parseGrnPdf(dataBase64)
      await GrnParseCache.updateOne(
        { orgId, fileHash },
        { $set: { fileUrl: fileUrl ?? null, parsedPoNumber: parsed.poNumber ?? null, parsedClient: parsed.client, parsedLines: parsed.lines, createdAt: new Date() } },
        { upsert: true },
      )
      const r = await resolveGrnToPo(orgId, parsed, fileHash, fileUrl)
      results.push({ fileName, ...r })
    } catch (err) {
      console.error('[grn resolve]', err)
      results.push({ fileName, fileHash, resolution: 'no_po', parsedPoNumber: null, parsedClient: { name: null, gstin: null }, error: 'grn_parse_failed' })
    }
  }
  res.json({ results })
})

// Phase 2: commit reviewed rows. Parse comes from the cache (NOT the body) → tamper-proof quantities.
router.post('/commit', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  const results: any[] = []
  for (const it of items) {
    const fileHash = String(it?.fileHash ?? '')
    const poNumber = String(it?.poNumber ?? '').trim()
    const clientGstin = String(it?.clientGstin ?? '').trim()
    if (!fileHash || !poNumber || !clientGstin) { results.push({ fileHash, ok: false, error: 'bad_request' }); continue }
    const cached = await GrnParseCache.findOne({ orgId, fileHash }).lean() as any
    if (!cached) { results.push({ fileHash, ok: false, error: 'parse_expired' }); continue }
    try {
      const r = await commitGrn(orgId, poNumber, clientGstin, {
        uploadedBy: res.locals.uid, uploadedByName: res.locals.displayName ?? null,
        fileHash, fileUrl: cached.fileUrl ?? null, parsedPoNumber: cached.parsedPoNumber ?? null,
        parsedLines: cached.parsedLines ?? [],
      })
      if (r.ok) await GrnParseCache.deleteOne({ orgId, fileHash })
      results.push({ fileHash, ...r })
    } catch (err) {
      console.error('[grn commit]', err)
      results.push({ fileHash, ok: false, error: 'grn_commit_failed' })
    }
  }
  res.json({ results })
})

export default router
```

**Import-path note:** `requireAuth` and `hasRole` both come from `../middleware/auth` (verified against `challans.ts:5`). `CHALLAN_ROLES` in `challans.ts` is the canonical list — match it (grep `const CHALLAN_ROLES` in that file) rather than re-typing the array if it differs from the four roles above.

- [ ] **Step 4: Mount in `app.ts`**

Add near the other imports (`app.ts:13` region):

```ts
import grnRouter from './routes/grn'
```

Add with the other mounts (after `app.use('/api/challans', challansRouter)`, `app.ts:79`):

```ts
  app.use('/api/grn', grnRouter)
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grn-routes-contract.ts && npx tsc --noEmit`
Expected: PASS; no type errors.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/grn.ts backend/src/app.ts backend/src/test-grn-routes-contract.ts
git commit -m "feat(grn): /grn/resolve + /grn/commit routes (bulk, tamper-proof commit)"
```

---

### Task 9: challans `/grn-list` + `/discrepancies` read `GrnReceipt`; remove `POST /:id/grn`

**Files:**
- Modify: `backend/src/routes/challans.ts`
- Test: `backend/src/test-grn-routes-contract.ts` (extended)

**Interfaces:**
- Consumes: `GrnReceipt`.
- Produces: `GET /api/challans/grn-list` rows now one-per-`GrnReceipt` (`{ poNumber, clientGstin, clientName, dispatchedValue?, grnValue, status, grnCount }`), search by PO/client; `GET /api/challans/discrepancies` returns `GrnReceipt`s with `status: 'discrepancy'`. `POST /api/challans/:id/grn` is removed (superseded by `/grn/commit`).

- [ ] **Step 1: Add a test to `test-grn-routes-contract.ts`**

```ts
import GrnReceiptModel from './models/GrnReceipt'

test('grn-list surfaces the PO receipt; discrepancies lists discrepancy receipts', async () => {
  await connectDB(); await seedPoA()
  const b64 = 'JVBERi0xLjQK-fake'
  await as(OP).post('/api/grn/resolve').send({ files: [{ fileUrl: 'u', dataBase64: b64 }] })
  await as(OP).post('/api/grn/commit').send({ items: [{ fileHash: pdfHash(b64), poNumber: 'PO1', clientGstin: 'G1' }] })  // full → reconciled

  const list = await as(OP).get('/api/challans/grn-list?q=PO1')
  expect(list.status).toBe(200)
  expect(list.body.rows.some((r: any) => r.poNumber === 'PO1' && r.grnCount === 1)).toBe(true)

  // Make it a discrepancy directly, then check the board.
  await GrnReceiptModel.updateOne({ orgId: 'A', poNumber: 'PO1', clientGstin: 'G1' }, { $set: { status: 'discrepancy' } })
  const disc = await as(OP).get('/api/challans/discrepancies')
  expect(disc.body.some((d: any) => d.poNumber === 'PO1')).toBe(true)
})

test('the old per-challan GRN upload route is gone', async () => {
  await connectDB(); await seedPoA()
  const ch = await Challan.findOne({ orgId: 'A', poNumbers: 'PO1' }).lean() as any
  const res = await as(OP).post(`/api/challans/${ch._id}/grn`).send({ dataBase64: 'x' })
  expect(res.status).toBe(404)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-routes-contract.ts -t "grn-list surfaces"`
Expected: FAIL — grn-list still lists challans; discrepancies still lists challans; old route still answers.

- [ ] **Step 3: Edit `challans.ts`**

Add import near the top:

```ts
import GrnReceipt from '../models/GrnReceipt'
```

Replace the `/discrepancies` handler (`challans.ts:221-225`) body with:

```ts
  const items = await GrnReceipt.find({ orgId: res.locals.orgId, status: 'discrepancy' }).sort({ updatedAt: -1 }).limit(200).lean()
  res.json(items)
```

Replace the `/grn-list` handler (`challans.ts:230-276`) with a PO-receipt-backed version:

```ts
router.get('/grn-list', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const PAGE_SIZE = 25
  const page = Math.max(1, Number(req.query.page) || 1)
  const q = String(req.query.q ?? '').trim()
  const filter: Record<string, unknown> = { orgId }
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ poNumber: rx }, { clientName: rx }, { clientGstin: rx }]
  }
  const total = await GrnReceipt.countDocuments(filter)
  const receipts = await GrnReceipt.find(filter).sort({ updatedAt: -1 })
    .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean()
  const rows = (receipts as any[]).map(r => ({
    _id: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName ?? null,
    status: r.status, grnCount: (r.grns as any[])?.length ?? 0,
    grnValue: r.reconciliation ? Number(r.reconciliation.totalReceivedValue) : null,
    dispatchedValue: r.reconciliation ? Number(r.reconciliation.totalInvoiced) : null,
    variance: r.reconciliation ? Number(r.reconciliation.totalValueVariance) : null,
    updatedAt: r.updatedAt,
  }))
  res.json({ rows, page, pageSize: PAGE_SIZE, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) })
})
```

Delete the entire `POST /:id/grn` handler (`challans.ts:524-583`). Remove now-unused imports it alone used (`parseGrnPdf`, `reconcile`, `aggregateReceived`, `grnMatchStrategy`, `pdfHash`, `refreshCloseoutReconForChallan`) **only if** no other handler in the file references them — grep first: `grep -n "parseGrnPdf\|aggregateReceived\|grnMatchStrategy\|refreshCloseoutReconForChallan\|pdfHash\|\breconcile\b" src/routes/challans.ts`. Leave any that are still used.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx vitest run src/test-grn-routes-contract.ts && npx tsc --noEmit`
Expected: PASS; no type errors (including no "declared but never used" from a leftover import).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-grn-routes-contract.ts
git commit -m "feat(grn): grn-list + discrepancies read GrnReceipt; drop per-challan upload route"
```

---

## Phase C — Sweep, migration, purge

### Task 10: sweep re-key `challan_no_grn` → `po_no_grn`

**Files:**
- Modify: `backend/src/services/receiptReminderSweep.ts`
- Test: `backend/src/test-po-no-grn-sweep.ts`

**Interfaces:**
- Consumes: `GrnReceipt`.
- Produces: `ReminderItem.source` type becomes `'po_unreceived' | 'po_no_grn'`; new `poNoGrnItems(orgId, now)`; `collectReminderItems` uses it. A PO with ≥1 still-`dispatched` challan and no `GrnReceipt` uploads is an item, aged from its latest dispatch; owner = the challans' `dispatchedBy`/`createdBy` uids.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-po-no-grn-sweep.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { collectReminderItems } from './services/receiptReminderSweep'

const ORG = 'po-no-grn-sweep-test'
const GSTIN = '29AAAAA0000A1Z5'

test('a shipped PO with no GRN is a po_no_grn item, aged from latest dispatch', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  const now = new Date('2026-07-10T06:00:00Z')
  // Two partial loads; latest is 3 days before `now`.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedBy: 'disp-user', dispatchedAt: new Date('2026-07-05'), lines: [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'dispatched', gstMode: 'inter', createdBy: 's', dispatchedBy: 'disp-user', dispatchedAt: new Date('2026-07-07'), lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const items = await collectReminderItems(ORG, now)
  const it = items.find(i => i.source === 'po_no_grn')
  expect(it).toBeDefined()
  expect(it!.ageDays).toBe(3)                         // from 2026-07-07 (latest), IST whole days
  expect(it!.responsibleUids).toContain('disp-user')
  expect(it!.title).toContain('PO1')
})

test('a PO with a GRN uploaded is NOT nagged', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  // Challan already flipped to reconciled (as commitGrn does) → not in the dispatched set.
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, poNumbers: ['PO2'], status: 'reconciled', gstMode: 'inter', createdBy: 's', dispatchedAt: new Date('2026-07-01'), lines: [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
  await GrnReceipt.create({ orgId: ORG, poNumber: 'PO2', clientGstin: GSTIN, status: 'reconciled', isTest: false, grns: [{ uploadedAt: new Date(), uploadedBy: 'u', fileHash: 'h', parsedLines: [] }] })
  const items = await collectReminderItems(ORG, new Date('2026-07-10T06:00:00Z'))
  expect(items.find(i => i.source === 'po_no_grn')).toBeUndefined()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-no-grn-sweep.ts`
Expected: FAIL — `collectReminderItems` still emits `challan_no_grn`, not `po_no_grn`.

- [ ] **Step 3: Edit `receiptReminderSweep.ts`**

Add import:

```ts
import GrnReceipt from '../models/GrnReceipt'
```

Change the `ReminderItem.source` union (`receiptReminderSweep.ts:38`) from `'po_unreceived' | 'challan_no_grn'` to:

```ts
  source: 'po_unreceived' | 'po_no_grn'
```

Replace `challanNoGrnItems` (`receiptReminderSweep.ts:102-114`) with `poNoGrnItems`:

```ts
// A PO that has shipped (≥1 challan still in 'dispatched') but whose GRN hasn't been uploaded — once any
// GRN lands, commitGrn flips the PO's challans to reconciled/discrepancy so they leave this set. Aged from
// the PO's LATEST dispatch (a partial PO isn't nagged before its most recent load). Owned by the
// dispatcher(s) of its challans.
async function poNoGrnItems(orgId: string, now: Date): Promise<ReminderItem[]> {
  const chs = await Challan.find({ orgId, status: 'dispatched' })
    .select('poNumbers clientGstin clientName dispatchedBy createdBy dispatchedAt createdAt').lean()
  const byPo = new Map<string, { po: string; gstin: string; clientName: string; latest: Date; owners: Set<string> }>()
  for (const c of chs as any[]) {
    const po = ((c.poNumbers as string[]) ?? [])[0]
    if (!po) continue
    const gstin = (c.clientGstin as string) ?? ''
    const k = `${po}|||${gstin}`
    const at = new Date((c.dispatchedAt ?? c.createdAt) as Date)
    const e = byPo.get(k) ?? { po, gstin, clientName: (c.clientName as string) ?? 'client', latest: at, owners: new Set<string>() }
    if (at > e.latest) e.latest = at
    const owner = (c.dispatchedBy ?? c.createdBy) as string
    if (owner) e.owners.add(owner)
    byPo.set(k, e)
  }
  const items: ReminderItem[] = []
  for (const e of byPo.values()) {
    const gr = await GrnReceipt.findOne({ orgId, poNumber: e.po, clientGstin: e.gstin }).select('grns').lean() as any
    if (gr && (gr.grns as any[])?.length) continue
    items.push({
      source: 'po_no_grn',
      refId: `${e.po}|||${e.gstin}`,
      title: `PO ${e.po} to ${e.clientName} · GRN not uploaded`,
      sourceLabel: 'Shipped POs awaiting delivery proof (GRN)',
      ageDays: ageDaysIST(e.latest, now),
      responsibleUids: [...e.owners],
      responsibleRoles: [],
    })
  }
  return items
}
```

Update `collectReminderItems` (`receiptReminderSweep.ts:117-123`): rename the call and the destructured var from `challanNoGrnItems`/`challans` to `poNoGrnItems`/`poNoGrn`:

```ts
export async function collectReminderItems(orgId: string, now: Date = new Date()): Promise<ReminderItem[]> {
  const [pos, poNoGrn] = await Promise.all([
    poUnreceivedItems(orgId, now),
    poNoGrnItems(orgId, now),
  ])
  return [...pos, ...poNoGrn].filter(i => i.ageDays >= 1)
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx vitest run src/test-po-no-grn-sweep.ts && npx tsc --noEmit`
Expected: PASS; no type errors. Then confirm the existing receipt-reminder suite still passes (its `po_unreceived` cases are untouched):

Run: `npx vitest run src/test-receipt-reminder-sweep.ts` (if present — grep `src -name 'test-receipt-reminder*'`; run whatever matches). Expected: PASS, or update any test asserting the old `challan_no_grn` source string to `po_no_grn`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/receiptReminderSweep.ts backend/src/test-po-no-grn-sweep.ts
git commit -m "feat(grn): reminder sweep nags per-PO (po_no_grn) instead of per-challan"
```

---

### Task 11: migration `migrate-grn-to-po.ts`

**Files:**
- Create: `backend/src/migrate-grn-to-po.ts`
- Test: `backend/src/test-grn-migration.ts`

**Interfaces:**
- Consumes: `Challan`, `commitGrn` (grnReceipt).
- Produces: `migrateGrnToPo(orgId): Promise<{ challansScanned: number; grnsMigrated: number; posTouched: number }>`; runnable as a script (`npx ts-node src/migrate-grn-to-po.ts <orgId>`). Idempotent (re-run skips already-migrated `fileHash`es via `commitGrn`'s dedupe).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-grn-migration.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import GrnReceipt from './models/GrnReceipt'
import { migrateGrnToPo } from './migrate-grn-to-po'

const ORG = 'grn-migration-test'
const GSTIN = '29AAAAA0000A1Z5'

test('folds challan grns into a per-PO receipt; idempotent', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), GrnReceipt.deleteMany({ orgId: ORG })])
  await Challan.create({ orgId: ORG, clientGstin: GSTIN, clientName: 'Acme', poNumbers: ['PO1'], status: 'reconciled', gstMode: 'inter', createdBy: 's', isTest: true,
    lines: [{ clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }],
    grns: [{ uploadedAt: new Date('2026-07-01'), fileHash: 'legacy1', parsedLines: [{ clientSku: 'S1', receivedQty: 20 }] }] })

  const r1 = await migrateGrnToPo(ORG)
  expect(r1.grnsMigrated).toBe(1)
  const gr = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr.grns.length).toBe(1)
  expect(gr.grns[0].fileHash).toBe('legacy1')
  expect(gr.grns[0].fileUrl).toBeNull()          // legacy entries have no archived PDF
  expect(gr.isTest).toBe(true)
  expect(gr.status).toBe('reconciled')

  const r2 = await migrateGrnToPo(ORG)            // re-run
  expect(r2.grnsMigrated).toBe(0)                 // nothing new
  const gr2 = await GrnReceipt.findOne({ orgId: ORG, poNumber: 'PO1', clientGstin: GSTIN }).lean() as any
  expect(gr2.grns.length).toBe(1)                 // no duplication
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-grn-migration.ts`
Expected: FAIL — `migrate-grn-to-po` does not exist.

- [ ] **Step 3: Implement `backend/src/migrate-grn-to-po.ts`**

```ts
import 'dotenv/config'
import { connectDB } from './db'
import Challan from './models/Challan'
import { commitGrn } from './services/grnReceipt'

// One-time, idempotent, org-scoped fold of per-challan GRNs into per-PO GrnReceipts. Reads each challan's
// `grns[]` (or the legacy single `grn`), groups by (poNumber, clientGstin), and commits each upload through
// commitGrn — which dedupes by fileHash, so a re-run is a no-op. Legacy uploads carry no archived file
// (fileUrl stays null). Existing challan.grns/grnReconciliation are left in place (read-only legacy).
export async function migrateGrnToPo(orgId: string): Promise<{ challansScanned: number; grnsMigrated: number; posTouched: number }> {
  const challans = await Challan.find({ orgId, $or: [{ 'grns.0': { $exists: true } }, { 'grn.uploadedAt': { $exists: true } }] })
    .select('poNumbers clientGstin grns grn').lean()
  let grnsMigrated = 0
  const posTouched = new Set<string>()
  for (const c of challans as any[]) {
    const poNumber = ((c.poNumbers as string[]) ?? [])[0]
    const clientGstin = c.clientGstin as string
    if (!poNumber || !clientGstin) continue
    const uploads: any[] = ((c.grns as any[]) ?? []).slice()
    if (!uploads.length && c.grn?.uploadedAt) uploads.push({ uploadedAt: c.grn.uploadedAt, fileHash: c.grn.fileHash, parsedLines: c.grn.parsedLines ?? [] })
    for (const u of uploads) {
      if (!u.fileHash) continue
      const r = await commitGrn(orgId, poNumber, clientGstin, {
        uploadedBy: u.uploadedBy ?? 'migration', uploadedByName: null,
        fileHash: u.fileHash, fileUrl: u.fileUrl ?? null,
        parsedPoNumber: u.poNumber ?? poNumber, parsedLines: u.parsedLines ?? [],
      })
      if (r.ok) { grnsMigrated++; posTouched.add(`${poNumber}|||${clientGstin}`) }
    }
  }
  return { challansScanned: challans.length, grnsMigrated, posTouched: posTouched.size }
}

if (require.main === module) {
  const orgId = process.argv[2]
  if (!orgId) { console.error('usage: ts-node src/migrate-grn-to-po.ts <orgId>'); process.exit(1) }
  connectDB()
    .then(() => migrateGrnToPo(orgId))
    .then(r => { console.log('GRN migration:', r); process.exit(0) })
    .catch(e => { console.error(e); process.exit(1) })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-grn-migration.ts && npx tsc --noEmit`
Expected: PASS; no type errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/migrate-grn-to-po.ts backend/src/test-grn-migration.ts
git commit -m "feat(grn): one-time idempotent migration of challan GRNs → GrnReceipt"
```

---

### Task 12: add `GrnReceipt` to the demo purge

**Files:**
- Modify: `backend/src/demo/purgeDemo.ts`

**Interfaces:**
- Consumes: `GrnReceipt`.
- Produces: `purgeDemo()` also wipes `GrnReceipt` for the demo org (keeps the reset exhaustive so GRN data doesn't accumulate across reseeds).

- [ ] **Step 1: Edit `purgeDemo.ts`**

Add the import with the others:

```ts
import GrnReceipt from '../models/GrnReceipt'
```

Add inside the `Promise.all([...])`:

```ts
    GrnReceipt.deleteMany({ orgId: DEMO_ORG }),
```

(`GrnParseCache` is ephemeral — TTL-expired — and needs no purge line.)

- [ ] **Step 2: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/demo/purgeDemo.ts
git commit -m "chore(grn): purge GrnReceipt on demo reset"
```

---

## Phase D — Frontend

Frontend is verified by `npm run build` (`tsc -b && vite build`, the stricter check per CLAUDE.md) plus a `verifier-ui` smoke at the end — no component unit-test harness exists in this repo.

### Task 13: `storage.rules` GRN block + `uploadGrnPdf` helper

**Files:**
- Modify: `storage.rules`
- Modify: `frontend/src/photos/uploadPhoto.ts`

**Interfaces:**
- Produces: Storage prefix `grn/{orgId}/…` accepts PDFs (≤25 MB) for an authed user whose token orgId matches; `uploadGrnPdf(file, orgId): Promise<string>` (download URL).

- [ ] **Step 1: Add the storage rule**

In `storage.rules`, add a block mirroring the `lab-reports` one (it already allows PDF), before the final locked-down `match /{allPaths=**}`:

```
    // Client GRN PDFs archived at upload, matched to a PO. PDFs (a GRN is a document); 25 MB cap.
    match /grn/{orgId}/{allPaths=**} {
      allow read: if request.auth != null && request.auth.token.orgId == orgId;
      allow write: if request.auth != null
        && request.auth.token.orgId == orgId
        && request.resource.size < 25 * 1024 * 1024
        && (request.resource.contentType == 'application/pdf'
            || request.resource.contentType.matches('image/.*'));
    }
```

- [ ] **Step 2: Add the upload helper**

In `frontend/src/photos/uploadPhoto.ts`, append:

```ts
/** Client GRN PDF archived under grn/{orgId}/… — returns the download URL stored on the GrnReceipt. */
export const uploadGrnPdf = (file: File, orgId: string) => uploadPhoto(file, orgId, 'grn')
```

- [ ] **Step 3: Deploy the rules + typecheck**

Note the storage rules must be deployed for uploads to work in prod; that happens at the integration/deploy step (Rollout), not here. For now just build:

Run: `cd frontend && npm run build`
Expected: build succeeds (the new export typechecks).

- [ ] **Step 4: Commit**

```bash
git add storage.rules frontend/src/photos/uploadPhoto.ts
git commit -m "feat(grn): storage.rules grn/ PDF prefix + uploadGrnPdf helper"
```

---

### Task 14: `GrnUploadPage` — bulk upload, review, commit

**Files:**
- Create: `frontend/src/challans/GrnUploadPage.tsx`
- Modify: `frontend/src/App.tsx` (route)
- Modify: `frontend/src/nav/navItems.ts` (nav entry)

**Interfaces:**
- Consumes: `apiPost` (`/grn/resolve`, `/grn/commit`); `uploadGrnPdf`; `useAuth().user.orgId`.
- Produces: route `/dispatch/grn-upload`; nav item "Upload GRN" (roles `supervisor, ops_manager, plant_manager`).

- [ ] **Step 1: Create the page**

```tsx
// frontend/src/challans/GrnUploadPage.tsx
import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'

type Resolution = 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
interface Candidate { poNumber: string; clientGstin: string; clientName: string | null }
interface Row {
  fileName?: string; fileHash: string; parsedPoNumber: string | null
  resolution: Resolution; matchedPo?: Candidate; candidatePos?: Candidate[]
  error?: string
  // operator edits:
  poNumber: string; clientGstin: string
  committed?: 'ok' | string    // 'ok' or an error code
}

const badge: Record<Resolution, string> = {
  matched: 'bg-green-100 text-green-700', no_po: 'bg-amber-100 text-amber-700',
  ambiguous: 'bg-amber-100 text-amber-700', duplicate: 'bg-gray-200 text-gray-600',
}

async function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

export default function GrnUploadPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function onFiles(files: FileList | null) {
    if (!files?.length) return
    setBusy(true); setErr('')
    try {
      const payload = await Promise.all([...files].map(async f => ({
        fileName: f.name, fileUrl: await uploadGrnPdf(f, orgId), dataBase64: await toBase64(f),
      })))
      const { results } = await apiPost<{ results: any[] }>('/grn/resolve', { files: payload })
      setRows(results.map(r => ({
        ...r,
        poNumber: r.matchedPo?.poNumber ?? r.parsedPoNumber ?? '',
        clientGstin: r.matchedPo?.clientGstin ?? r.candidatePos?.[0]?.clientGstin ?? '',
      })))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  function edit(i: number, patch: Partial<Row>) {
    setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r))
  }

  const canCommit = (r: Row) => r.resolution !== 'duplicate' && !!r.poNumber.trim() && !!r.clientGstin.trim() && r.committed !== 'ok'

  async function commitAll() {
    setBusy(true); setErr('')
    try {
      const items = rows.filter(canCommit).map(r => ({ fileHash: r.fileHash, poNumber: r.poNumber.trim(), clientGstin: r.clientGstin.trim() }))
      if (!items.length) return
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string }[] }>('/grn/commit', { items })
      const byHash = new Map(results.map(x => [x.fileHash, x]))
      setRows(rs => rs.map(r => {
        const res = byHash.get(r.fileHash)
        return res ? { ...r, committed: res.ok ? 'ok' : (res.error ?? 'failed') } : r
      }))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <h1 className="text-lg font-semibold mb-1">Upload GRNs</h1>
      <p className="text-xs text-gray-400 mb-3">Drop one or many client GRN PDFs. Each is matched to its PO by the PO number on the document. Fix any that can't be matched, then commit.</p>

      <label className="inline-block px-3 py-2 rounded bg-gray-800 text-white text-sm cursor-pointer">
        {busy ? 'Working…' : 'Choose GRN PDFs'}
        <input type="file" accept="application/pdf" multiple className="hidden" disabled={busy}
          onChange={e => onFiles(e.target.files)} />
      </label>
      {err && <p className="text-sm text-red-600 mt-2">{err}</p>}

      {rows.length > 0 && (
        <>
          <div className="overflow-x-auto border border-gray-100 rounded mt-4">
            <table className="w-full">
              <thead className="bg-gray-50"><tr>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">File</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Parsed PO</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Match</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">PO / Client</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Result</th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.fileHash || i} className="border-t border-gray-100 align-top">
                    <td className="px-3 py-2 text-sm">{r.fileName ?? '—'}</td>
                    <td className="px-3 py-2 text-sm">{r.parsedPoNumber ?? <span className="text-gray-400">none</span>}</td>
                    <td className="px-3 py-2 text-sm">
                      <span className={`px-2 py-0.5 rounded text-xs ${badge[r.resolution]}`}>{r.resolution}</span>
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.resolution === 'matched' || r.resolution === 'duplicate'
                        ? <span>{r.poNumber} · <span className="text-gray-500">{r.matchedPo?.clientName ?? r.clientGstin}</span></span>
                        : r.resolution === 'ambiguous'
                          ? <select className="border rounded px-1 py-0.5 text-sm" value={r.clientGstin}
                              onChange={e => { const c = r.candidatePos?.find(x => x.clientGstin === e.target.value); edit(i, { clientGstin: e.target.value, poNumber: c?.poNumber ?? r.poNumber }) }}>
                              {(r.candidatePos ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.poNumber} · {c.clientName ?? c.clientGstin}</option>)}
                            </select>
                          : <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.committed === 'ok' ? <span className="text-green-600">✓ committed</span>
                        : r.committed ? <span className="text-red-600">{r.committed}</span>
                        : r.resolution === 'duplicate' ? <span className="text-gray-400">already uploaded</span>
                        : r.error ? <span className="text-red-600">{r.error}</span>
                        : <span className="text-gray-400">ready</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button onClick={commitAll} disabled={busy || !rows.some(canCommit)}
            className="mt-3 px-4 py-2 rounded bg-blue-600 text-white text-sm disabled:opacity-50">
            {busy ? 'Committing…' : `Commit ${rows.filter(canCommit).length} GRN(s)`}
          </button>
        </>
      )}
    </div>
  )
}
```

- [ ] **Step 2: Register the route in `App.tsx`**

Add the import with the other challans imports (near `App.tsx:56`):

```tsx
import GrnUploadPage from './challans/GrnUploadPage'
```

Add the route beside the other `/dispatch/*` routes (near `App.tsx:157`):

```tsx
            <Route path="/dispatch/grn-upload" element={<GrnUploadPage />} />
```

- [ ] **Step 3: Add the nav entry in `navItems.ts`**

Immediately after the `Dispatches` item (`navItems.ts:126`), add:

```ts
      { label: 'Upload GRN', path: '/dispatch/grn-upload', icon: Receipt, roles: ['supervisor', 'ops_manager', 'plant_manager'] },
```

(`Receipt` is already imported at the top of the file.)

- [ ] **Step 4: Build**

Run: `cd frontend && npm run build`
Expected: build succeeds (no TS errors).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/challans/GrnUploadPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(grn): bulk Upload GRN page (resolve → review → commit) + nav"
```

---

### Task 15: point Dispatch History + Discrepancies at the PO-level flow

**Files:**
- Modify: `frontend/src/challans/DispatchHistoryPage.tsx`
- Modify: `frontend/src/challans/DiscrepanciesPage.tsx`

**Interfaces:**
- Consumes: `/grn/resolve` + `/grn/commit`; the PO-keyed `/challans/discrepancies` payload (now `GrnReceipt` docs).
- Produces: the per-PO "Upload GRN" button resolves+commits one file against that row's PO (no `lastChallanId`); Discrepancies renders PO rows.

- [ ] **Step 1: Rework `uploadGrn` in `DispatchHistoryPage.tsx`**

The row already knows its PO (`r.poNumber`, `r.clientGstin`). Replace the `uploadGrn` function (`DispatchHistoryPage.tsx:56-80`) with a version that uploads the PDF, resolves, and commits to the row's PO directly:

```tsx
  // Upload one GRN for a specific PO row: archive the PDF, resolve (for the fileHash), commit to this PO.
  const uploadGrn = async (r: Row, file: File) => {
    const busyKey = `${r.poNumber}|${r.clientGstin}`
    setBusyId(busyKey); setErr('')
    try {
      const fileUrl = await uploadGrnPdf(file, user?.orgId ?? '')
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const rd = new FileReader()
        rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
        rd.onerror = () => reject(new Error('file_read_failed'))
        rd.readAsDataURL(file)
      })
      const { results } = await apiPost<{ results: any[] }>('/grn/resolve', { files: [{ fileName: file.name, fileUrl, dataBase64 }] })
      const first = results[0]
      if (!first?.fileHash) throw new Error(first?.error ?? 'resolve_failed')
      // Route to THIS row's PO regardless of what was parsed (the operator picked the row).
      const commit = await apiPost<{ results: { ok: boolean; error?: string }[] }>('/grn/commit', {
        items: [{ fileHash: first.fileHash, poNumber: r.poNumber, clientGstin: r.clientGstin }],
      })
      const c0 = commit.results[0]
      if (!c0?.ok) throw new Error(c0?.error ?? 'commit_failed')
      await load()
    } catch (e) {
      const msg = String((e as Error).message ?? e)
      setErr(msg === 'duplicate_grn' ? 'That GRN file is already uploaded.' : msg)
    } finally { setBusyId(null) }
  }
```

Add the imports at the top of the file:

```tsx
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'
```

Add inside the component body (near the other `useState`s): `const { user } = useAuth()`.

Update the two Upload GRN `<input onChange>` handlers (`DispatchHistoryPage.tsx:160` and `:184`) to call the new signature. The **PO-row** button (`:160`) becomes:

```tsx
                            onChange={e => { const f = e.target.files?.[0]; if (f) uploadGrn(r, f) }} />
```

and its `busyId` check becomes `busyId === \`${r.poNumber}|${r.clientGstin}\``; drop the `lastChallanId` variable (`:132`). The **child dispatch-event** rows (`:180-186`) no longer upload per-challan — remove their Upload GRN cell (replace with an empty `<td className={td}></td>`), since GRNs are now per-PO, uploaded from the parent row or the bulk page.

- [ ] **Step 2: Rework `DiscrepanciesPage.tsx` for PO rows**

The endpoint now returns `GrnReceipt` docs. Replace the `Challan` interface + render with:

```tsx
interface Recon { totalValueVariance?: number }
interface GrnReceiptRow {
  _id: string; poNumber: string; clientName?: string | null; clientGstin: string
  reconciliation?: Recon; updatedAt?: string
}
```

and in the component, type state as `GrnReceiptRow[]`, key/label each row by `poNumber` (not `challanNo`), show `₹{r.reconciliation?.totalValueVariance ?? 0}`, and change the click target from `/dispatch/${c._id}` to the dispatch-history filter for that PO — for now, navigate to `/dispatch-history` (the PO is visible there). Concretely:

```tsx
  const [items, setItems] = useState<GrnReceiptRow[]>([])
  // ...
  useEffect(() => { apiGet<GrnReceiptRow[]>('/challans/discrepancies').then(setItems).catch(e => setErr(String(e.message ?? e))) }, [])
  // ...
        {items.map(r => (
          <button key={r._id} onClick={() => nav('/dispatch-history')}
            className="w-full text-left bg-white rounded border p-2">
            <div className="flex justify-between">
              <span className="text-sm text-gray-900">{r.poNumber}</span>
              <span className="text-xs text-red-600">₹{r.reconciliation?.totalValueVariance ?? 0}</span>
            </div>
            <p className="text-[11px] text-gray-400">{r.clientName ?? r.clientGstin}</p>
          </button>
        ))}
```

- [ ] **Step 3: Neutralize the stale per-challan GRN panel in `ChallanDetailPage.tsx`**

`ChallanDetailPage.tsx` renders `challan.grnReconciliation` (per-challan). New GRNs live on the PO's `GrnReceipt`, so this panel now shows only legacy/stale data. Rather than rebuild a per-challan view, replace its GRN reconciliation block with a pointer to the PO-level surfaces. Find the block that reads `grnReconciliation` (grep `grnReconciliation` in the file) and replace it with:

```tsx
        <div className="text-xs text-gray-500">
          GRN reconciliation is now tracked per PO. See <a className="text-blue-600" href="/dispatch-history">Dispatch History</a> for this PO's received quantities and variance.
        </div>
```

Leave the rest of the challan detail (lines, dispatch info) unchanged. Remove any now-unused `grnReconciliation`-related state/vars flagged by the build.

- [ ] **Step 4: Build**

Run: `cd frontend && npm run build`
Expected: build succeeds (no TS errors — watch for the removed `lastChallanId`, the neutralized `grnReconciliation` block, and unused imports).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/challans/DispatchHistoryPage.tsx frontend/src/challans/DiscrepanciesPage.tsx frontend/src/challans/ChallanDetailPage.tsx
git commit -m "feat(grn): Dispatch History + Discrepancies + Challan detail use the PO-level GRN flow"
```

---

## Final verification (after all tasks)

- [ ] **Full backend test suite**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Expected: all GRN suites green; pre-existing failures unchanged from baseline (note: the repo has 4 known pre-existing date-test failures — anything beyond those is a regression to fix).

- [ ] **Frontend build**

Run: `cd frontend && npm run build`
Expected: succeeds.

- [ ] **Migration dry-run against prod data (Rollout step 2)** — run from the primary checkout after merge, NOT here:

```bash
cd backend && npx ts-node src/migrate-grn-to-po.ts millstory-bangalore
```
Verify a Dispatch History spot-check: received values match pre-migration for a few known POs.

- [ ] **`verifier-ui` smoke** — invoke the `verifier-ui` skill: log in as ops_manager, open Upload GRN, upload (a) a GRN whose PO exists → matched → commit → confirm the PO row's Received value + status update; (b) a GRN with no parsable PO → type the PO → commit; (c) re-upload the same file → duplicate is skipped.
