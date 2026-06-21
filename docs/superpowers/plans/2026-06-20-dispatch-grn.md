# M6 — Dispatch Documents & GRN Reconciliation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Assemble finished jobs into a single-client shipment (`Challan`), dispatch it in one atomic action, produce a delivery-challan PDF + a GST tax-invoice PDF, and reconcile the client's returned GRN against dispatched quantity and invoiced value.

**Architecture:** A new `Challan` entity is the shipment, anchoring both documents and the GRN reconciliation. The Create Challan page composes the shipment and its Dispatch action flips every included job to `dispatched`. Price/tax flow from the client PO line → `ProductionJob` (at job creation) → `Challan` line (snapshotted at dispatch, so issued invoices are immutable); no manual sell-price catalogue. GRN ingestion reuses the existing `poParse` Claude stack.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Anthropic SDK (`claude-opus-4-8`) for GRN parse; `pdfkit` for documents; React 19 + Vite + Tailwind v4.

## Global Constraints

- `orgId` from `res.locals.orgId`, `createdBy`/`uid` from `res.locals.uid` — NEVER from `req.body`.
- Explicit field allowlists on every `Model.create`/update — no `...req.body` spreads.
- Atomic `findOneAndUpdate` with condition filters for state transitions; opaque client error codes, details logged server-side only.
- Firebase Admin v14 modular imports only. Backend: `npx tsc --noEmit` clean. Frontend: `npm run build` (`tsc -b && vite build`) clean — NOT `tsc --noEmit`.
- Tests are `ts-node` `assert` scripts named `backend/src/test-*.ts`, appended to the `npm test` chain in `backend/package.json`. Favor **pure functions** in services so they're unit-testable (mirror `services/companyProfile.ts` + `test-company.ts`). Routes/UI are not unit-tested in this repo — verify those by build + manual run.
- Manager-gated endpoints check `MANAGER_ROLES = ['plant_manager','ops_manager']`; dispatch endpoints allow `['packer','dispatcher']` (mirror `routes/tasks.ts` `DISPATCH_ROLES`).
- Test-data convention: every standalone row sets `isTest`; wire new collections into `services/testData.ts`.
- Spec: `docs/superpowers/specs/2026-06-20-dispatch-grn-design.md` is the source of truth.
- **Sequencing:** Slice 1 → 2 → 3 → 4. Each slice produces working, testable software.

---

## File structure

- `backend/src/services/poParse.ts` — extend instruction/interface to extract `gstRate` (MODIFY).
- `backend/src/routes/po.ts` — copy price/tax/`clientGstin` onto the job at creation; allow `hsn`/`gstRate` line correction (MODIFY).
- `backend/src/services/gst.ts` — pure GST helpers: state code, intra/inter mode, tax split (CREATE).
- `backend/src/test-gst.ts` — gst pure-function assertions (CREATE).
- `frontend/src/po/*` — PO review screen: add `hsn`/`gstRate` correction inputs (MODIFY — locate the PO review page).
- `backend/src/models/Challan.ts` — the shipment entity (CREATE).
- `backend/src/models/ProductionJob.ts` — add `unitSellPrice`/`hsn`/`gstRate`/`coo`/`clientGstin`, `dispatchState`, `challanId` (MODIFY).
- `backend/src/models/Dispatch.ts` — DELETE (folded into `Challan.lines`).
- `backend/src/services/challanNumber.ts` — sequential challan/invoice numbering via `Counter` (CREATE).
- `backend/src/test-challan-number.ts` — numbering assertions (CREATE).
- `backend/src/routes/challans.ts` — eligible jobs, create draft, dispatch, PDFs, GRN (CREATE).
- `backend/src/services/taskEngine.ts` — dispatch branch: drop `Dispatch.create`, set `dispatchState` (MODIFY).
- `backend/src/index.ts` — register `challans` router (MODIFY).
- `backend/src/services/testData.ts` — purge `Challan` (MODIFY).
- `backend/src/services/pdfPrimitives.ts` — shared `sectionBar`/`kv`/`tableRow`/format helpers factored from `poPdf.ts` (CREATE).
- `backend/src/services/poPdf.ts` — import shared primitives (MODIFY).
- `backend/src/services/amountInWords.ts` — INR number → words (CREATE).
- `backend/src/test-amount-in-words.ts` — words assertions (CREATE).
- `backend/src/services/challanPdf.ts` — delivery challan PDF (CREATE).
- `backend/src/services/invoicePdf.ts` — tax invoice PDF (CREATE).
- `backend/src/services/grnParse.ts` — Claude GRN extraction (CREATE).
- `backend/src/services/grnReconcile.ts` — pure qty+value reconciliation (CREATE).
- `backend/src/test-grn-reconcile.ts` — reconciliation assertions (CREATE).
- `frontend/src/challans/CreateChallanPage.tsx`, `ChallanDetailPage.tsx`, `DiscrepanciesPage.tsx` (CREATE) — Slice 2 & 4.
- `frontend/src/nav/navItems.ts` — add Challans + Discrepancies entries (MODIFY).

---

## Slice 1 — Price/tax from the PO

Price and tax originate in the client PO. `poParse` already extracts `unitPrice` + `hsn`; this slice
adds `gstRate` extraction and carries all of it onto the `ProductionJob` at creation, so the challan
can later snapshot from the job. No manual sell-price catalogue.

### Task 1.1: Carry price/tax/clientGstin from PO line → ProductionJob

**Files:**
- Modify: `backend/src/services/poParse.ts` (extract `gstRate`)
- Modify: `backend/src/models/ProductionJob.ts` (price/tax/clientGstin fields)
- Modify: `backend/src/routes/po.ts` (copy onto job at creation; allow `hsn`/`gstRate` line correction)

**Interfaces — Produces:**
- `ParsedPoLine` gains `gstRate?: number | null`.
- `ProductionJob` gains `unitSellPrice?: number`, `hsn?: string`, `gstRate?: number`, `coo?: string` (default `'India'`), `clientGstin?: string`.

- [ ] **Step 1: Extend poParse to extract gstRate**

In `poParse.ts`, add `gstRate?: number | null` to `ParsedPoLine`. In the instruction JSON, add a
field next to `unitPrice`:
```ts
            "gstRate": number|null,  // the line's GST rate as a percent (e.g. 5, 12, 18) from the CGST+SGST or IGST columns; null if absent
```
Change the trailing instruction from "leave tax columns out" to "extract gstRate as the total GST
percent for the line (CGST%+SGST% or IGST%); ignore tax *amounts*." In the post-parse `.map(...)`,
also coerce `gstRate`:
```ts
    .map(l => ({ ...l,
      unitPrice: Number.isFinite(l.unitPrice as number) && (l.unitPrice as number) >= 0 ? Number(l.unitPrice) : null,
      gstRate: Number.isFinite(l.gstRate as number) && (l.gstRate as number) >= 0 ? Number(l.gstRate) : null }))
```

- [ ] **Step 2: Add price/tax/clientGstin to ProductionJob**

In `ProductionJob.ts`, after `clientSku`:
```ts
  clientGstin: String,          // from the PO header — enables single-client challan filtering
  unitSellPrice: { type: Number },  // from the PO line; null for PO-less manual jobs
  hsn: { type: String },
  gstRate: { type: Number },        // percent
  coo: { type: String, default: 'India' },
```

- [ ] **Step 3: Persist gstRate on the PoDraft line + copy all fields onto the job**

The `PoDraft` line already carries `unitPrice` + `hsn`; add `gstRate: { type: Number, default: null }`
to `PoLineSchema` in `backend/src/models/PoDraft.ts`. In `po.ts` `POST /:id/create`, set it from the
parsed line (where the draft is built from `parsed` — find the `lines:` mapping in `POST /upload` and
add `gstRate: l.gstRate`). Then in the `ProductionJob.create({...})` call (`po.ts:275`), add:
```ts
        clientGstin: draft.get('clientGstin'),
        unitSellPrice: line.unitPrice ?? undefined,
        hsn: line.hsn ?? undefined,
        gstRate: line.gstRate ?? undefined,
        coo: 'India',
```

- [ ] **Step 4: Allow hsn/gstRate correction on the PO review line PATCH**

In `po.ts` `PATCH /:id/line/:idx`, alongside the existing `unitPrice` handling:
```ts
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
```

- [ ] **Step 5: Verify backend compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/poParse.ts backend/src/models/ProductionJob.ts backend/src/models/PoDraft.ts backend/src/routes/po.ts
git commit -m "feat(m6): carry unit price/HSN/GST/clientGstin from PO line onto the job"
```

### Task 1.2: Pure GST helpers (state code, intra/inter, tax split)

**Files:**
- Create: `backend/src/services/gst.ts`
- Test: `backend/src/test-gst.ts`

**Interfaces — Produces:**
- `stateCode(gstin?: string | null): string | null` — first 2 chars, or null.
- `gstMode(clientGstin?: string|null, orgGstin?: string|null): 'intra' | 'inter'` — `intra` only when both present and codes equal.
- `taxSplit(taxable: number, gstRate: number, mode: 'intra'|'inter'): { cgst: number; sgst: number; igst: number }` — rounded to 2 decimals.

- [ ] **Step 1: Write the failing test** (`test-gst.ts`)

```ts
import assert from 'assert'
import { stateCode, gstMode, taxSplit } from './services/gst'

assert.equal(stateCode('29AANCR7941R1Z5'), '29')
assert.equal(stateCode(''), null)
assert.equal(stateCode(undefined), null)

assert.equal(gstMode('29AAA', '29BBB'), 'intra')   // same state → intra
assert.equal(gstMode('07AAA', '29BBB'), 'inter')   // different state → inter
assert.equal(gstMode(undefined, '29BBB'), 'inter') // missing → treat as inter (safer for tax)

const intra = taxSplit(1000, 18, 'intra')
assert.deepEqual(intra, { cgst: 90, sgst: 90, igst: 0 })
const inter = taxSplit(1000, 18, 'inter')
assert.deepEqual(inter, { cgst: 0, sgst: 0, igst: 180 })

console.log('✓ gst pure-function assertions passed')
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-gst.ts`
Expected: FAIL — `Cannot find module './services/gst'`.

- [ ] **Step 3: Write the implementation** (`gst.ts`)

```ts
// Pure GST helpers for the M6 tax invoice. State code = first 2 chars of a GSTIN.
export function stateCode(gstin?: string | null): string | null {
  if (!gstin || gstin.length < 2) return null
  return gstin.slice(0, 2)
}

// Intra-state (CGST+SGST) only when both GSTINs are present and share a state code; else inter (IGST).
export function gstMode(clientGstin?: string | null, orgGstin?: string | null): 'intra' | 'inter' {
  const a = stateCode(clientGstin), b = stateCode(orgGstin)
  return a && b && a === b ? 'intra' : 'inter'
}

const r2 = (n: number): number => Math.round(n * 100) / 100

// Split a taxable amount into CGST/SGST (intra) or IGST (inter) at the given percent rate.
export function taxSplit(taxable: number, gstRate: number, mode: 'intra' | 'inter'): { cgst: number; sgst: number; igst: number } {
  const tax = (taxable * gstRate) / 100
  return mode === 'intra'
    ? { cgst: r2(tax / 2), sgst: r2(tax / 2), igst: 0 }
    : { cgst: 0, sgst: 0, igst: r2(tax) }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-gst.ts`
Expected: `✓ gst pure-function assertions passed`.

- [ ] **Step 5: Append to the npm test chain**

In `backend/package.json` `"test"`, append ` && ts-node src/test-gst.ts`.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/gst.ts backend/src/test-gst.ts backend/package.json
git commit -m "feat(m6): pure GST helpers (state code, intra/inter mode, tax split)"
```

### Task 1.3: PO review screen — HSN/GST correction inputs

**Files:**
- Modify: the PO review page (locate it: `grep -rl "line/" frontend/src` or look under `frontend/src/po*`; it already renders an editable `unitPrice` per line via `PATCH /api/po/:id/line/:idx`).

**Interfaces — Consumes:** `PATCH /api/po/:id/line/:idx` (now accepts `hsn`/`gstRate` — Task 1.1 Step 4).

- [ ] **Step 1: Read the page to match its edit pattern**

Find how the existing per-line `unitPrice` input is rendered and PATCHed, and reuse that exact
pattern — same change/save handler, same styling.

- [ ] **Step 2: Add HSN + GST rate inputs per line**

Next to the `unitPrice` input on each PO-review line, add a text input for `hsn` and a number input
for `gstRate` (percent), wired into the same `PATCH /line/:idx` handler. This is where a manager
corrects a misparsed HSN/GST before jobs are created. No new design system.

- [ ] **Step 3: Verify frontend builds**

Run: `cd frontend && npm run build`
Expected: `tsc -b && vite build` complete with no errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/po
git commit -m "feat(m6): HSN/GST correction on PO review lines"
```

---

## Slice 2 — Challan core (model, numbering, endpoints, page)

### Task 2.1: Challan model + ProductionJob dispatch state + purge wiring

**Files:**
- Create: `backend/src/models/Challan.ts`
- Modify: `backend/src/models/ProductionJob.ts`
- Modify: `backend/src/services/testData.ts`

**Interfaces — Produces:** `Challan` model with the schema below; `ProductionJob.dispatchState` + `challanId`.

- [ ] **Step 1: Create the Challan model** (`Challan.ts`)

```ts
import mongoose from 'mongoose'

// A shipment to one client: anchors the delivery-challan PDF, the tax-invoice PDF, and GRN
// reconciliation. Price/tax are snapshotted onto lines at dispatch so issued invoices are immutable.
const ChallanLineSchema = new mongoose.Schema({
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true },
  clientSku: String,
  productLabel: String,
  batchCode: String,
  packSizeGrams: Number,
  dispatchedUnits: { type: Number, required: true },
  dispatchedCartons: Number,
  dispatchedWeightKg: Number,
  unitSellPrice: Number,
  hsn: String,
  gstRate: Number,
  coo: String,
}, { _id: false })

const ReconLineSchema = new mongoose.Schema({
  challanLineIndex: Number,
  dispatchedUnits: Number,
  receivedUnits: Number,
  qtyStatus: { type: String, enum: ['match', 'short', 'excess', 'not_received'] },
  invoicedValue: Number,
  receivedValue: Number,
  valueVariance: Number,
}, { _id: false })

const ChallanSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true },
  clientName: String,
  challanNo: String,   // assigned at dispatch
  invoiceNo: String,   // assigned at dispatch
  driverName: String, driverPhone: String, truckPlate: String, insuranceNo: String, receiverPhone: String,
  gstMode: { type: String, enum: ['intra', 'inter'] },
  lines: { type: [ChallanLineSchema], default: [] },
  status: { type: String, enum: ['draft', 'dispatched', 'reconciled', 'discrepancy'], default: 'draft' },
  grn: {
    uploadedAt: Date,
    fileHash: String,
    parsedLines: [{ clientSku: String, batchCode: String, receivedQty: Number, damagedQty: Number, rejectedQty: Number, _id: false }],
    reconciliation: {
      lines: { type: [ReconLineSchema], default: undefined },
      totalInvoiced: Number,
      totalReceivedValue: Number,
      totalValueVariance: Number,
      hasDiscrepancy: Boolean,
    },
  },
  dispatchedBy: String,
  dispatchedAt: Date,
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: true, index: true },
}, { timestamps: true })

ChallanSchema.index({ orgId: 1, status: 1 })
export default mongoose.model('Challan', ChallanSchema)
```

- [ ] **Step 2: Add dispatch state to ProductionJob**

In `ProductionJob.ts`, after `closedAt`:
```ts
  dispatchState: { type: String, enum: ['not_dispatched', 'partially_dispatched', 'dispatched'], default: 'not_dispatched' },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan' },
```

- [ ] **Step 3: Wire Challan into the test-data purge**

In `services/testData.ts`, add `Challan` to the imported models and to the list of collections purged by `isTest` (mirror how `PackingMaterial`/`Vendor` are handled).

- [ ] **Step 4: Verify backend compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/Challan.ts backend/src/models/ProductionJob.ts backend/src/services/testData.ts
git commit -m "feat(m6): Challan model + job dispatch state + purge wiring"
```

### Task 2.2: Sequential challan/invoice numbering (Counter)

**Files:**
- Create: `backend/src/services/challanNumber.ts`
- Test: `backend/src/test-challan-number.ts`

**Interfaces — Produces:**
- `financialYear(now: Date): string` — Indian FY label like `2026-27` (April–March, IST).
- `assignChallanNumbers(orgId, now?): Promise<{ challanNo: string; invoiceNo: string }>` — atomic, FY-scoped, e.g. `CH/2026-27/12` + `INV/2026-27/12`.

- [ ] **Step 1: Write the failing test** (`test-challan-number.ts`)

```ts
import assert from 'assert'
import { financialYear } from './services/challanNumber'

// Indian FY runs Apr 1 – Mar 31. Jun 2026 → 2026-27; Feb 2027 → 2026-27; Apr 2027 → 2027-28.
assert.equal(financialYear(new Date('2026-06-20T00:00:00+05:30')), '2026-27')
assert.equal(financialYear(new Date('2027-02-10T00:00:00+05:30')), '2026-27')
assert.equal(financialYear(new Date('2027-04-01T00:00:00+05:30')), '2027-28')

console.log('✓ challan-number FY assertions passed')
```

(Note: `assignChallanNumbers` hits Mongo via `Counter`, so it is not unit-tested here; only the pure `financialYear` is. Verify the full assignment in Task 2.4's manual run.)

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-challan-number.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation** (`challanNumber.ts`)

```ts
import Counter from '../models/Counter'

// Indian financial year (Apr–Mar), in IST, formatted "YYYY-YY".
export function financialYear(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  const y = ist.getUTCFullYear()
  const m = ist.getUTCMonth() // 0=Jan
  const startYear = m >= 3 ? y : y - 1 // Apr (3) starts the FY
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`
}

// Atomic per (org, FY) sequence shared by challan + invoice so the same shipment carries the same number.
export async function assignChallanNumbers(orgId: string, now: Date = new Date()): Promise<{ challanNo: string; invoiceNo: string }> {
  const fy = financialYear(now)
  const key = `challan:${orgId}:${fy}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  const seq = c.get('seq')
  return { challanNo: `CH/${fy}/${seq}`, invoiceNo: `INV/${fy}/${seq}` }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-challan-number.ts`
Expected: `✓ challan-number FY assertions passed`.

- [ ] **Step 5: Append to npm test chain + commit**

Append ` && ts-node src/test-challan-number.ts` to `backend/package.json` `"test"`.
```bash
git add backend/src/services/challanNumber.ts backend/src/test-challan-number.ts backend/package.json
git commit -m "feat(m6): sequential FY-scoped challan/invoice numbering"
```

### Task 2.3: Eligible-jobs + create-draft endpoints

**Files:**
- Create: `backend/src/routes/challans.ts`
- Modify: `backend/src/index.ts` (register `app.use('/api/challans', requireAuth-bearing router)`)

**Interfaces — Produces:**
- `GET /api/challans/eligible?clientGstin=` → packed jobs with `dispatchState !== 'dispatched'`; when `clientGstin` given, only that client's; each row includes `_id, shortId, clientName, clientGstin, clientSku, productLabel, batchCode, packSizeGrams, packedUnits, cartonCount, packedTotalKg, dispatchState`.
- `POST /api/challans` (body: `{ jobIds: string[] }`) → creates a `draft` Challan: validates all jobs are the **same client** (reject `mixed_client`), builds one line per job (defaults `dispatchedUnits = packedUnits`), returns the draft.
- `GET /api/challans` → list; `GET /api/challans/:id` → one.

- [ ] **Step 1: Scaffold the router + register it**

Create `challans.ts` with `requireAuth` on all routes, `DISPATCH_ROLES = ['packer','dispatcher']` and `MANAGER_ROLES = ['plant_manager','ops_manager']` gating (mirror `routes/tasks.ts` / `routes/skuCatalog.ts`). In `index.ts`, register `app.use('/api/challans', challansRouter)` next to the other route registrations.

- [ ] **Step 2: Implement `GET /eligible`**

```ts
router.get('/eligible', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const jobs = await ProductionJob.find(filter)
    .select('shortId clientName clientGstin clientSku product batchCode packSizeGrams packedUnits cartonCount packedTotalKg dispatchState')
    .sort({ deliveryDeadline: 1 }).limit(500)
  res.json(jobs)
})
```
(`ProductionJob.clientGstin` is populated in Task 1.1, so this filter works directly.)

- [ ] **Step 3: Implement `POST /` create-draft**

```ts
router.post('/', requireAuth, async (req, res) => {
  if (!DISPATCH_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const jobIds: string[] = Array.isArray(req.body?.jobIds) ? req.body.jobIds.map(String) : []
  if (jobIds.length === 0) return res.status(400).json({ error: 'no_jobs' })
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId })
  if (jobs.length !== jobIds.length) return res.status(400).json({ error: 'job_not_found' })
  const clients = new Set(jobs.map(j => j.get('clientGstin')))
  if (clients.size > 1) return res.status(400).json({ error: 'mixed_client' })
  const lines = jobs.map(j => ({
    jobId: j._id, clientSku: j.get('clientSku'), productLabel: j.get('product'),
    batchCode: j.get('batchCode'), packSizeGrams: j.get('packSizeGrams'),
    dispatchedUnits: j.get('packedUnits') ?? 0, dispatchedCartons: j.get('cartonCount'),
    dispatchedWeightKg: j.get('packedTotalKg'),
    // Price/tax carried from the PO via the job (Task 1.1); editable inline for PO-less jobs.
    unitSellPrice: j.get('unitSellPrice'), hsn: j.get('hsn'),
    gstRate: j.get('gstRate'), coo: j.get('coo') ?? 'India',
  }))
  const c = await Challan.create({
    orgId, clientGstin: jobs[0].get('clientGstin'), clientName: jobs[0].get('clientName'),
    lines, createdBy: res.locals.uid, isTest: jobs[0].get('isTest') ?? true,
  })
  res.json(c)
})
```

- [ ] **Step 4: Implement `GET /` and `GET /:id`** (org-scoped, manager-or-dispatch gated).

- [ ] **Step 5: Verify backend compiles + manual smoke**

Run: `cd backend && npx tsc --noEmit` (expect clean). Then with dev server up, `POST /api/challans` with two same-client job ids → 200 draft; with two different-client jobs → 400 `mixed_client`.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/index.ts
git commit -m "feat(m6): challan eligible-jobs + create-draft endpoints"
```

### Task 2.4: Dispatch action (atomic snapshot + job flip + task completion)

**Files:**
- Modify: `backend/src/routes/challans.ts` (add `PATCH /:id` for logistics/qty edits + `POST /:id/dispatch`)
- Modify: `backend/src/services/taskEngine.ts` (dispatch branch)

**Interfaces — Consumes:** `assignChallanNumbers` (2.2), `gstMode` (1.2); `Challan.lines` price/tax carried from the job (2.3).
**Produces:** `POST /api/challans/:id/dispatch` → assigns numbers, validates per-line pricing, flips jobs, completes dispatch tasks.

- [ ] **Step 1: Add `PATCH /:id` for editable fields**

Allowlist driver/truck/receiver strings and, per line, `dispatchedUnits` (number, `>= 0`,
`<= packedUnits`) plus the **inline price fallback** for PO-less jobs: `unitSellPrice` (number `>= 0`),
`hsn` (string), `gstRate` (number `>= 0`). Only when `status === 'draft'`. No `...req.body`.

- [ ] **Step 2: Implement `POST /:id/dispatch`**

```ts
router.post('/:id/dispatch', requireAuth, async (req, res) => {
  if (!DISPATCH_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId, status: 'draft' })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const org = await Organization.findById(orgId)
  const orgGstin = org?.get('company')?.gstin
  // Price/tax already live on each line (carried from the job at draft, or entered inline for
  // PO-less jobs). Block dispatch if any line is still missing what the invoice needs.
  const missing = c.get('lines')
    .filter((ln: any) => ln.unitSellPrice == null || ln.gstRate == null || !ln.hsn)
    .map((ln: any) => ln.clientSku)
  if (missing.length) return res.status(400).json({ error: 'pricing_missing', skus: missing })
  const { challanNo, invoiceNo } = await assignChallanNumbers(orgId)
  c.set({ challanNo, invoiceNo, gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched',
          dispatchedBy: res.locals.uid, dispatchedAt: new Date() })
  await c.save()
  // Flip jobs + complete their dispatch tasks.
  for (const ln of c.get('lines')) {
    const job = await ProductionJob.findById(ln.jobId)
    if (!job) continue
    const full = (ln.dispatchedUnits ?? 0) >= (job.get('packedUnits') ?? 0)
    await ProductionJob.findByIdAndUpdate(ln.jobId, {
      dispatchState: full ? 'dispatched' : 'partially_dispatched',
      challanId: c._id, ...(full ? { status: 'dispatched' } : {}),
    })
    await completeDispatchTask(orgId, String(ln.jobId), res.locals.uid)
  }
  res.json(c)
})
```

- [ ] **Step 3: Add `completeDispatchTask` to taskEngine + drop `Dispatch.create`**

In `taskEngine.ts`, replace the `dispatcher_dispatch` branch's `Dispatch.create({...})` (lines ~239–252) with nothing — the challan now owns logistics. Keep `maybeCompletePo`. Export a helper the challan route calls to mark the job's dispatch task done and run `maybeCompletePo`:
```ts
export async function completeDispatchTask(orgId: string, jobId: string, userId: string): Promise<void> {
  await Task.findOneAndUpdate(
    { orgId, jobId, taskType: 'dispatcher_dispatch', status: { $ne: 'done' } },
    { status: 'done', completedBy: userId, completedAt: new Date() })
  try { await maybeCompletePo(orgId, jobId) } catch (err) { console.error('[maybeCompletePo] non-fatal:', err) }
}
```
Remove the now-unused `import Dispatch` and delete `backend/src/models/Dispatch.ts`. Grep for other `Dispatch` importers and clean them: `grep -rn "models/Dispatch" backend/src`.

- [ ] **Step 4: Verify backend compiles + run tests**

Run: `cd backend && npx tsc --noEmit && npm test`
Expected: clean compile; all assert scripts pass.

- [ ] **Step 5: Manual smoke**

With dev server: create a draft from a packed job whose SKU has pricing → `POST /:id/dispatch` → 200, challan has `challanNo`/`invoiceNo`/`gstMode`, job `dispatchState='dispatched'`, dispatch task `done`. A draft with an unpriced SKU → 400 `pricing_missing`.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(m6): atomic challan dispatch (snapshot pricing, flip jobs, complete tasks); retire Dispatch model"
```

### Task 2.5: Create Challan page + nav

**Files:**
- Create: `frontend/src/challans/CreateChallanPage.tsx`
- Create: `frontend/src/challans/ChallanDetailPage.tsx` (shell; PDFs/GRN added in Slices 3–4)
- Modify: `frontend/src/App.tsx` (routes under AppShell), `frontend/src/nav/navItems.ts`

**Interfaces — Consumes:** `GET /eligible`, `POST /`, `PATCH /:id`, `POST /:id/dispatch`.

- [ ] **Step 1: Build CreateChallanPage**

Fetch `GET /api/challans/eligible`. Render the job list with checkboxes. On first selection, lock the client and grey/hide other-client jobs (client-side guard mirroring the server's `mixed_client`). Show a soft inline warning on a job where `packedUnits < targetUnits` ("not all units packed — ship anyway?"). Per selected line, a number input for dispatched units (default `packedUnits`, max `packedUnits`). Driver/truck/receiver inputs (reuse `Driver`/`Truck` registry endpoints if a lookup exists — check `routes/drivers.ts`/`trucks.ts`). "Create draft" → `POST /` → navigate to `ChallanDetailPage`. On the detail page, each line shows its carried-from-PO `unitSellPrice`/`hsn`/`gstRate`; for a line missing any (PO-less manual job), show **inline editable** price/HSN/GST inputs that `PATCH /:id`. A **Dispatch** button → `POST /:id/dispatch`; on `pricing_missing`, highlight the offending lines' inline price inputs (no SKU-Catalog round-trip).

- [ ] **Step 2: Add routes + nav entry**

Add `/challans/new` and `/challans/:id` routes under the M1 `AppShell` layout route in `App.tsx`. Add a "Challans" entry to `nav/navItems.ts` for `dispatcher`/`packer`/`ops_manager` (mirror existing entry shape).

- [ ] **Step 3: Verify frontend builds**

Run: `cd frontend && npm run build`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/challans frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(m6): Create Challan page + dispatch action UI + nav"
```

---

## Slice 3 — Documents (delivery challan PDF + tax invoice PDF)

### Task 3.1: Factor shared PDF primitives out of poPdf.ts

**Files:**
- Create: `backend/src/services/pdfPrimitives.ts`
- Modify: `backend/src/services/poPdf.ts` (import the primitives)

**Interfaces — Produces:** `sectionBar(doc,label,x,y,w)`, `kv(doc,label,value,x,y,w): number`, `tableRow(doc,cols,cells,x0,y,header)`, `D(v): string`, `N(v): string`, `PH` — moved verbatim from `poPdf.ts`.

- [ ] **Step 1: Move the helpers**

Cut `sectionBar`, `kv`, `tableRow`, `D`, `N`, and `const PH` from `poPdf.ts` into `pdfPrimitives.ts` and `export` each. Keep their bodies byte-for-byte identical (these are tested implicitly by the existing PO PDF; no behavior change).

- [ ] **Step 2: Import them back into poPdf.ts**

Replace the removed definitions with `import { sectionBar, kv, tableRow, D, N, PH } from './pdfPrimitives'`.

- [ ] **Step 3: Verify backend compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/pdfPrimitives.ts backend/src/services/poPdf.ts
git commit -m "refactor(m6): extract shared PDF primitives from poPdf"
```

### Task 3.2: Amount-in-words helper (INR)

**Files:**
- Create: `backend/src/services/amountInWords.ts`
- Test: `backend/src/test-amount-in-words.ts`

**Interfaces — Produces:** `amountInWords(amount: number): string` — Indian numbering (lakh/crore), e.g. `1234.50 → "One Thousand Two Hundred Thirty Four Rupees and Fifty Paise Only"`.

- [ ] **Step 1: Write the failing test** (`test-amount-in-words.ts`)

```ts
import assert from 'assert'
import { amountInWords } from './services/amountInWords'

assert.equal(amountInWords(0), 'Zero Rupees Only')
assert.equal(amountInWords(5), 'Five Rupees Only')
assert.equal(amountInWords(100), 'One Hundred Rupees Only')
assert.equal(amountInWords(1234.5), 'One Thousand Two Hundred Thirty Four Rupees and Fifty Paise Only')
assert.equal(amountInWords(100000), 'One Lakh Rupees Only')
assert.equal(amountInWords(12345678), 'One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Rupees Only')

console.log('✓ amount-in-words assertions passed')
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-amount-in-words.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation** (`amountInWords.ts`)

```ts
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']

// 0–99 → words.
function two(n: number): string {
  if (n < 20) return ONES[n]
  const t = Math.floor(n / 10), o = n % 10
  return TENS[t] + (o ? ' ' + ONES[o] : '')
}
// 0–999 → words.
function three(n: number): string {
  const h = Math.floor(n / 100), r = n % 100
  return (h ? ONES[h] + ' Hundred' + (r ? ' ' : '') : '') + (r ? two(r) : '')
}

// Indian-system integer (crore/lakh/thousand) → words.
function intWords(n: number): string {
  if (n === 0) return 'Zero'
  const crore = Math.floor(n / 10000000); n %= 10000000
  const lakh = Math.floor(n / 100000); n %= 100000
  const thousand = Math.floor(n / 1000); n %= 1000
  const rest = n
  const parts: string[] = []
  if (crore) parts.push(three(crore) + ' Crore')
  if (lakh) parts.push(three(lakh) + ' Lakh')
  if (thousand) parts.push(three(thousand) + ' Thousand')
  if (rest) parts.push(three(rest))
  return parts.join(' ').trim()
}

// Full INR amount → "<rupees> Rupees [and <paise> Paise] Only".
export function amountInWords(amount: number): string {
  const rupees = Math.floor(amount)
  const paise = Math.round((amount - rupees) * 100)
  let s = intWords(rupees) + ' Rupees'
  if (paise > 0) s += ' and ' + two(paise) + ' Paise'
  return s + ' Only'
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-amount-in-words.ts`
Expected: `✓ amount-in-words assertions passed`.

- [ ] **Step 5: Append to npm test chain + commit**

Append ` && ts-node src/test-amount-in-words.ts` to `backend/package.json` `"test"`.
```bash
git add backend/src/services/amountInWords.ts backend/src/test-amount-in-words.ts backend/package.json
git commit -m "feat(m6): INR amount-in-words helper"
```

### Task 3.3: Delivery challan PDF + route

**Files:**
- Create: `backend/src/services/challanPdf.ts`
- Modify: `backend/src/routes/challans.ts` (`GET /:id/challan.pdf`)

**Interfaces — Consumes:** `pdfPrimitives` (3.1), `Organization.company`, `Challan`.
**Produces:** `streamChallanPdf(res, { company, challan })` + `GET /api/challans/:id/challan.pdf`.

- [ ] **Step 1: Implement `streamChallanPdf`**

Model on `streamPoPdf`: A4, our `company` letterhead (logo, legalName, GSTIN), title "Delivery Challan", a "Consignee" block (clientName + clientGstin), a "Dispatch Details" block (challanNo, date, driver, truck, receiver). Quantity-only line table: columns `Sr, Item, SKU, Batch, Pack(g), Units, Cartons, Weight(kg)`. Totals row (sum units/cartons/weight). **No price columns.** Reuse `sectionBar`/`kv`/`tableRow`/`D`/`N`. Set `Content-Disposition` filename to `${challanNo}.pdf` (fall back to `_id` when draft).

- [ ] **Step 2: Add the route**

```ts
router.get('/:id/challan.pdf', requireAuth, async (req, res) => {
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  const org = await Organization.findById(res.locals.orgId)
  streamChallanPdf(res, { company: org?.get('company') ?? {}, challan: c.toObject() })
})
```

- [ ] **Step 3: Verify compile + manual**

Run: `cd backend && npx tsc --noEmit` (clean). With dev server, open `GET /api/challans/<id>/challan.pdf` → a valid challan PDF, no prices.

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/challanPdf.ts backend/src/routes/challans.ts
git commit -m "feat(m6): delivery challan PDF + route"
```

### Task 3.4: Tax invoice PDF + route

**Files:**
- Create: `backend/src/services/invoicePdf.ts`
- Modify: `backend/src/routes/challans.ts` (`GET /:id/invoice.pdf`)

**Interfaces — Consumes:** `pdfPrimitives` (3.1), `taxSplit`/`gstMode` (1.2), `amountInWords` (3.2).
**Produces:** `streamInvoicePdf(res, { company, challan })` + `GET /api/challans/:id/invoice.pdf` (only when `status !== 'draft'`).

- [ ] **Step 1: Implement `streamInvoicePdf`**

Model on `streamPoPdf`: our letterhead, title "Tax Invoice", "Bill To" = client (name + GSTIN), invoiceNo + date, our GSTIN/PAN. Priced line table: per line compute `taxable = unitSellPrice * dispatchedUnits`, then `taxSplit(taxable, gstRate, challan.gstMode)`. Columns adapt to `gstMode`: intra shows `CGST, SGST`; inter shows `IGST`. Footer: sum of taxable + tax = `grandTotal`; render `Amount in Words: ${amountInWords(grandTotal)}`; the verbatim signature row + "electronically generated" note (reuse the strings from `poPdf.ts`). Filename `${invoiceNo}.pdf`.

- [ ] **Step 2: Add the route (block drafts)**

```ts
router.get('/:id/invoice.pdf', requireAuth, async (req, res) => {
  const c = await Challan.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') === 'draft') return res.status(400).json({ error: 'not_dispatched' })
  const org = await Organization.findById(res.locals.orgId)
  streamInvoicePdf(res, { company: org?.get('company') ?? {}, challan: c.toObject() })
})
```

- [ ] **Step 3: Wire both PDF buttons into ChallanDetailPage**

In `ChallanDetailPage.tsx`, add "Download Challan" (always) and "Download Tax Invoice" (only when `status !== 'draft'`) linking to the two endpoints.

- [ ] **Step 4: Verify compile + frontend build + manual**

Run: `cd backend && npx tsc --noEmit` and `cd frontend && npm run build` (both clean). Manually open a dispatched challan's invoice PDF → correct GST split (intra vs inter), totals, amount-in-words.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/invoicePdf.ts backend/src/routes/challans.ts frontend/src/challans/ChallanDetailPage.tsx
git commit -m "feat(m6): GST tax invoice PDF (auto split + amount-in-words) + route"
```

---

## Slice 4 — GRN ingestion + reconciliation

### Task 4.1: GRN parse service (Claude)

**Files:**
- Create: `backend/src/services/grnParse.ts`

**Interfaces — Produces:** `parseGrnPdf(base64Pdf): Promise<{ lines: { clientSku: string; batchCode?: string; receivedQty: number; damagedQty?: number; rejectedQty?: number }[] }>`.

- [ ] **Step 1: Implement, mirroring `poParse.ts`**

Copy the structure of `parsePoPdf` (same Anthropic client, `model: 'claude-opus-4-8'`, document+text content, JSON-slice parse, line filter). Instruction:
```ts
const instruction = `Extract this Goods Receipt Note (GRN). Return ONLY a JSON object, no prose:
{"lines": [{"clientSku": string,     // the SKU / item code received
            "batchCode": string|null,
            "receivedQty": number,    // units actually received/accepted
            "damagedQty": number|null,
            "rejectedQty": number|null}]}
Quantities are integers. Ignore prices. If a column is absent, use null.`
```
Filter: keep lines where `clientSku` and `Number.isFinite(receivedQty)`.

- [ ] **Step 2: Verify backend compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: clean. (No unit test — network call, like `poParse`.)

- [ ] **Step 3: Commit**

```bash
git add backend/src/services/grnParse.ts
git commit -m "feat(m6): GRN PDF parse via Claude (mirrors poParse)"
```

### Task 4.2: Reconciliation pure function (qty + value)

**Files:**
- Create: `backend/src/services/grnReconcile.ts`
- Test: `backend/src/test-grn-reconcile.ts`

**Interfaces — Consumes:** `taxSplit` (1.2).
**Produces:**
```ts
type ChallanLineLite = { clientSku: string; batchCode?: string; dispatchedUnits: number; unitSellPrice: number; gstRate: number }
type GrnLineLite = { clientSku: string; batchCode?: string; receivedQty: number }
reconcile(lines: ChallanLineLite[], grn: GrnLineLite[], mode: 'intra'|'inter'): {
  lines: { challanLineIndex: number; dispatchedUnits: number; receivedUnits: number; qtyStatus: 'match'|'short'|'excess'|'not_received'; invoicedValue: number; receivedValue: number; valueVariance: number }[]
  totalInvoiced: number; totalReceivedValue: number; totalValueVariance: number; hasDiscrepancy: boolean
}
```

- [ ] **Step 1: Write the failing test** (`test-grn-reconcile.ts`)

```ts
import assert from 'assert'
import { reconcile } from './services/grnReconcile'

const lines = [
  { clientSku: 'A', dispatchedUnits: 100, unitSellPrice: 10, gstRate: 18 },
  { clientSku: 'B', dispatchedUnits: 50, unitSellPrice: 20, gstRate: 18 },
]
// A received in full; B short by 10.
const r = reconcile(lines, [{ clientSku: 'A', receivedQty: 100 }, { clientSku: 'B', receivedQty: 40 }], 'intra')

assert.equal(r.lines[0].qtyStatus, 'match')
assert.equal(r.lines[1].qtyStatus, 'short')
assert.equal(r.lines[1].receivedUnits, 40)
// A: taxable 1000 + 18% = 1180 invoiced & received → variance 0
assert.equal(r.lines[0].invoicedValue, 1180)
assert.equal(r.lines[0].valueVariance, 0)
// B: invoiced 50*20=1000 +18% =1180; received 40*20=800 +18% =944; variance 236
assert.equal(r.lines[1].invoicedValue, 1180)
assert.equal(r.lines[1].receivedValue, 944)
assert.equal(r.lines[1].valueVariance, 236)
assert.equal(r.totalValueVariance, 236)
assert.equal(r.hasDiscrepancy, true)

// excess + not_received classification
const r2 = reconcile(
  [{ clientSku: 'A', dispatchedUnits: 10, unitSellPrice: 5, gstRate: 0 }, { clientSku: 'B', dispatchedUnits: 5, unitSellPrice: 5, gstRate: 0 }],
  [{ clientSku: 'A', receivedQty: 12 }], 'intra')
assert.equal(r2.lines[0].qtyStatus, 'excess')
assert.equal(r2.lines[1].qtyStatus, 'not_received')
assert.equal(r2.lines[1].receivedUnits, 0)

console.log('✓ grn-reconcile assertions passed')
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-grn-reconcile.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation** (`grnReconcile.ts`)

```ts
import { taxSplit } from './gst'

export type ChallanLineLite = { clientSku: string; batchCode?: string; dispatchedUnits: number; unitSellPrice: number; gstRate: number }
export type GrnLineLite = { clientSku: string; batchCode?: string; receivedQty: number }

const r2 = (n: number): number => Math.round(n * 100) / 100
function lineValue(units: number, price: number, gstRate: number, mode: 'intra' | 'inter'): number {
  const taxable = units * price
  const t = taxSplit(taxable, gstRate, mode)
  return r2(taxable + t.cgst + t.sgst + t.igst)
}

// Match GRN lines to challan lines by clientSku (+ batchCode when both present); classify qty + value.
export function reconcile(lines: ChallanLineLite[], grn: GrnLineLite[], mode: 'intra' | 'inter') {
  const used = new Set<number>()
  const out = lines.map((ln, i) => {
    const gi = grn.findIndex((g, j) => !used.has(j) && g.clientSku === ln.clientSku &&
      (!ln.batchCode || !g.batchCode || g.batchCode === ln.batchCode))
    const received = gi >= 0 ? (used.add(gi), grn[gi].receivedQty) : 0
    let qtyStatus: 'match' | 'short' | 'excess' | 'not_received'
    if (received === 0) qtyStatus = 'not_received'
    else if (received < ln.dispatchedUnits) qtyStatus = 'short'
    else if (received > ln.dispatchedUnits) qtyStatus = 'excess'
    else qtyStatus = 'match'
    const invoicedValue = lineValue(ln.dispatchedUnits, ln.unitSellPrice, ln.gstRate, mode)
    const receivedValue = lineValue(received, ln.unitSellPrice, ln.gstRate, mode)
    return { challanLineIndex: i, dispatchedUnits: ln.dispatchedUnits, receivedUnits: received,
             qtyStatus, invoicedValue, receivedValue, valueVariance: r2(invoicedValue - receivedValue) }
  })
  const totalInvoiced = r2(out.reduce((s, l) => s + l.invoicedValue, 0))
  const totalReceivedValue = r2(out.reduce((s, l) => s + l.receivedValue, 0))
  return { lines: out, totalInvoiced, totalReceivedValue,
           totalValueVariance: r2(totalInvoiced - totalReceivedValue),
           hasDiscrepancy: out.some(l => l.qtyStatus !== 'match') }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-grn-reconcile.ts`
Expected: `✓ grn-reconcile assertions passed`.

- [ ] **Step 5: Append to npm test chain + commit**

Append ` && ts-node src/test-grn-reconcile.ts` to `backend/package.json` `"test"`.
```bash
git add backend/src/services/grnReconcile.ts backend/src/test-grn-reconcile.ts backend/package.json
git commit -m "feat(m6): pure GRN reconciliation (qty + value)"
```

### Task 4.3: GRN upload + reconcile endpoint

**Files:**
- Modify: `backend/src/routes/challans.ts` (`POST /:id/grn`)

**Interfaces — Consumes:** `parseGrnPdf` (4.1), `reconcile` (4.2), `pdfHash` (`services/poDedup`).
**Produces:** `POST /api/challans/:id/grn` (body `{ dataBase64 }`) → parses, reconciles, stores `grn` + sets status.

- [ ] **Step 1: Implement the endpoint**

```ts
router.post('/:id/grn', requireAuth, async (req, res) => {
  if (!DISPATCH_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') === 'draft') return res.status(400).json({ error: 'not_dispatched' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  try {
    const fileHash = pdfHash(dataBase64)
    const parsed = await parseGrnPdf(dataBase64)
    const lite = c.get('lines').map((l: any) => ({ clientSku: l.clientSku, batchCode: l.batchCode,
      dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice ?? 0, gstRate: l.gstRate ?? 0 }))
    const recon = reconcile(lite, parsed.lines, c.get('gstMode') ?? 'inter')
    c.set({ grn: { uploadedAt: new Date(), fileHash, parsedLines: parsed.lines, reconciliation: recon },
            status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled' })
    await c.save()
    res.json(c)
  } catch (err) {
    console.error('[challan grn]', err)
    res.status(400).json({ error: 'grn_parse_failed' })
  }
})
```

(Optional: a `GET /api/challans/discrepancies` returning `status: 'discrepancy'` challans, manager-gated, for Task 4.4's list.)

- [ ] **Step 2: Add the discrepancies list endpoint**

```ts
router.get('/discrepancies', requireAuth, async (_req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const items = await Challan.find({ orgId: res.locals.orgId, status: 'discrepancy' }).sort({ dispatchedAt: -1 }).limit(200)
  res.json(items)
})
```
(Register `/discrepancies` **before** `/:id` to avoid route shadowing — see the guard comments in `routes/po.ts`.)

- [ ] **Step 3: Verify compile + manual**

Run: `cd backend && npx tsc --noEmit` (clean). With dev server, `POST /:id/grn` with a GRN PDF base64 → challan gets `grn.reconciliation`; matching → `reconciled`, mismatch → `discrepancy`.

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/challans.ts
git commit -m "feat(m6): GRN upload + reconcile endpoint + discrepancies list"
```

### Task 4.4: GRN UI on challan detail + Discrepancies page

**Files:**
- Modify: `frontend/src/challans/ChallanDetailPage.tsx`
- Create: `frontend/src/challans/DiscrepanciesPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/nav/navItems.ts`

**Interfaces — Consumes:** `POST /:id/grn`, `GET /discrepancies`, `GET /:id`.

- [ ] **Step 1: GRN section on ChallanDetailPage**

When `status !== 'draft'`: a file input that reads the PDF as base64 and `POST`s to `/:id/grn`. After response, render the reconciliation table — per line `dispatchedUnits`, `receivedUnits`, a colored `qtyStatus` badge (match=green, short/not_received=red, excess=amber), and `valueVariance`; footer shows `totalValueVariance` as "Short-payment exposure: ₹X".

- [ ] **Step 2: DiscrepanciesPage**

Fetch `GET /api/challans/discrepancies`; list discrepancy challans (challanNo, client, dispatchedAt, totalValueVariance) linking to each `ChallanDetailPage`. Manager-only.

- [ ] **Step 3: Route + nav**

Add `/challans/discrepancies` under `AppShell` in `App.tsx`; add a "Discrepancies" nav entry for `ops_manager`/`plant_manager` in `nav/navItems.ts`.

- [ ] **Step 4: Verify frontend builds**

Run: `cd frontend && npm run build`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/challans frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(m6): GRN upload UI + reconciliation view + Discrepancies page"
```

---

## Final verification

- [ ] `cd backend && npx tsc --noEmit && npm test` — clean compile + all assert scripts pass.
- [ ] `cd frontend && npm run build` — clean.
- [ ] End-to-end manual: ingest a PO with prices (→ jobs carry `unitSellPrice`/`hsn`/`gstRate`) → pack two same-client jobs → Create Challan → Dispatch (numbers assigned, jobs `dispatched`, dispatch tasks `done`) → download challan PDF (no prices) + invoice PDF (correct GST split + amount-in-words) → upload a GRN with one short line → challan flips to `discrepancy`, exposure figure shown, appears on Discrepancies page. Also: a PO-less manual job blocks dispatch until its inline price is entered.
- [ ] Confirm the old per-job `Dispatch` model is fully removed and no importers remain (`grep -rn "models/Dispatch" backend/src` → no hits).

## Self-review notes (author)

- **Spec coverage:** §1 data model → Tasks 1.1, 2.1; §1.2 price/tax-from-PO → Task 1.1; §2 Create Challan flow → 2.3–2.5; §3 documents → 3.1–3.4; §4 GRN + reconciliation → 4.1–4.4; §5 roles → gating in each route task; §6 build slices map 1:1 to Slices 1–4; §7 deferred items intentionally absent.
- **Open items from spec resolved here:** Counter key = `challan:<org>:<FY>` with FY reset (2.2); partial-dispatch remainder handled via `dispatchState='partially_dispatched'` + `/eligible` re-surfacing `$ne:'dispatched'` jobs (2.3/2.4); `isTest` purge wired (2.1).
- **Price/tax source:** flows client PO line → `ProductionJob` (Task 1.1) → `Challan` line snapshot (2.3/2.4). `poParse` already extracts `unitPrice`/`hsn`; Task 1.1 adds `gstRate` extraction. No manual sell-price catalogue — inline per-line entry is the only fallback, for PO-less manual jobs.
