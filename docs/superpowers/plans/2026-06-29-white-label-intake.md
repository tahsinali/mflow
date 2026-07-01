# White-Labeled Goods Intake — Implementation Plan — Phase 2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.
>
> **Stacks on Phase 1** (`docs/superpowers/plans/2026-06-29-intermediate-intake.md`): branch from `feat/intermediate-intake`. The two merge to `main` together.

**Goal:** Ingest a pre-packed, pre-labelled finished good (e.g. makhana — already in our packaging + batch code) as a finished-goods lot from an **arrival** (no production), then fulfil customer orders for it by **drawing that FG stock at dispatch** — no bulk or packing-material deduction.

**Architecture (fork A — confirmed):** Extend `FinishedGoodsLot` to support a job-less "white_label" lot (vendor + arrival batch code, optional `jobId`). A makhana order still creates an **outsourced job** (existing pipeline), but its terminal Box & Carton step **skips** minting a production lot, and `recordDispatch` for an outsourced job **FIFO-draws white-label FG stock for that SKU** instead of a job-bound lot. The trace surfaces the source white-label lot (vendor + arrival batch code).

**Tech Stack:** Express 5 + TS + Mongoose; Vitest (`test-*.ts`); React 19 + Tailwind v4.

## Global Constraints

- Backend `cd backend && npx tsc --noEmit` clean before every commit. Frontend verify `cd frontend && npm run build`.
- `orgId`/`createdBy` from `res.locals`, never body; explicit field allowlists.
- Tests `backend/src/test-*.ts`; full suite `cd backend && npx vitest run`.
- Mode code for white-label is the existing `outsourced` (labelled "Dispatch only (arrives packed & labelled)" from Phase 1). No new productionMode.
- White-label deducts **nothing on input** — only finished units move (received on ingest, dispatched on challan).
- FG on-hand(lot) = Σ `FinishedGoodsLedger.delta`. FIFO = oldest `FinishedGoodsLot.receivedAt` (white-label) / `createdAt` first.

## Acceptance bar

Ingest 1000 makhana units (vendor + batch code) → FG stock = 1000. A 200-unit makhana order → outsourced job → dispatch deducts 200 from the white-label lot FIFO (no bulk/packing deduction); FG stock = 800. Trace of that order shows the source white-label lot: vendor + arrival batch code + received date.

## File Structure

- `backend/src/models/FinishedGoodsLot.ts` — add `source`, optional `jobId`, vendor/arrival fields, partial unique index (Task 1).
- `backend/src/models/FinishedGoodsLedger.ts` — add `'received'` reason (Task 1).
- `backend/src/services/finishedGoods.ts` — `recordWhiteLabelReceipt()`; make `recordDispatch` mode-aware; guard `recordProduction` against outsourced (Tasks 2, 4, 5).
- `backend/src/routes/finishedGoods.ts` — `POST /finished-goods/white-label-receipt` (Task 3).
- `frontend/src/intake/WhiteLabelIntakePage.tsx` + `navItems.ts` + `App.tsx` — ingest menu (Task 3).
- `backend/src/services/taskEngine.ts` — skip `recordProduction` for outsourced at Box & Carton (Task 4).
- `backend/src/services/traceAssembly.ts` + `frontend/src/trace/TracePage.tsx` — white-label source lot in trace (Task 6).

---

### Task 1: FG model — job-less white-label lots + `received` ledger reason

**Files:**
- Modify: `backend/src/models/FinishedGoodsLot.ts`, `backend/src/models/FinishedGoodsLedger.ts`
- Test: `backend/src/test-white-label-lot.ts`

**Interfaces:**
- Produces: `FinishedGoodsLot` accepts `{ source: 'production'|'white_label', jobId?, vendorId?, supplierBatchRef?, receivedAt?, ... }` with `jobId` optional; the `{orgId,jobId}` unique constraint applies only to production lots. `FinishedGoodsLedger.reason` includes `'received'`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-white-label-lot.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'

const ORG = 'org-wl-lot'
beforeAll(async () => { await connectDB() })

it('creates a job-less white-label lot and a received ledger row, and allows multiple', async () => {
  const a = await FinishedGoodsLot.create({ orgId: ORG, source: 'white_label', clientSku: 'MK-200', productLabel: 'Makhana 200g', producedQty: 1000, batchCode: 'VEND-MK-1', receivedAt: new Date(), createdBy: 'seed' })
  await FinishedGoodsLedger.create({ orgId: ORG, lotId: a._id, delta: 1000, reason: 'received', createdBy: 'seed' })
  // a SECOND white-label lot (no jobId) must NOT collide on the unique index
  const b = await FinishedGoodsLot.create({ orgId: ORG, source: 'white_label', clientSku: 'MK-200', productLabel: 'Makhana 200g', producedQty: 500, batchCode: 'VEND-MK-2', receivedAt: new Date(), createdBy: 'seed' })
  expect(String(a._id)).not.toBe(String(b._id))
  expect(await FinishedGoodsLot.countDocuments({ orgId: ORG, source: 'white_label' })).toBe(2)
})
```

- [ ] **Step 2: Run, expect FAIL** — `npx vitest run src/test-white-label-lot.ts` (jobId required → validation error; and/or `received` not a valid reason).

- [ ] **Step 3: Edit `FinishedGoodsLot.ts`** — make `jobId` optional, add fields + partial unique index:
```ts
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },   // optional: absent for white-label arrivals
  source: { type: String, enum: ['production', 'white_label'], default: 'production' },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  supplierBatchRef: { type: String },
  receivedAt: { type: Date },
```
Replace `FinishedGoodsLotSchema.index({ orgId: 1, jobId: 1 }, { unique: true })` with a partial unique index so it only binds production lots:
```ts
FinishedGoodsLotSchema.index({ orgId: 1, jobId: 1 }, { unique: true, partialFilterExpression: { jobId: { $exists: true } } })
```

- [ ] **Step 4: Edit `FinishedGoodsLedger.ts`** — add `'received'` to the `reason` enum: `enum: ['produced', 'received', 'dispatched', 'adjustment']`.

- [ ] **Step 5: Run focused + full suite + tsc**

Run: `npx vitest run src/test-white-label-lot.ts && npx vitest run && npx tsc --noEmit`
Expected: pass; suite green; tsc clean.

- [ ] **Step 6: Commit** — `git add backend/src/models/FinishedGoodsLot.ts backend/src/models/FinishedGoodsLedger.ts backend/src/test-white-label-lot.ts && git commit -m "feat(fg): job-less white-label lots + received ledger reason"`

> **PROD MIGRATION NOTE (record for Tahsin, not a code step):** the existing prod `finishedgoodslots` collection already has a plain unique `{orgId, jobId}` index; it must be dropped and the partial one rebuilt (`db.finishedgoodslots.dropIndex('orgId_1_jobId_1')` then restart, or `syncIndexes()`), or white-label inserts with null jobId will violate the old index.

---

### Task 2: `recordWhiteLabelReceipt` service

**Files:** Modify `backend/src/services/finishedGoods.ts`; Test `backend/src/test-white-label-receipt.ts`.

**Interfaces:**
- Consumes: the Task-1 model.
- Produces: `recordWhiteLabelReceipt(orgId, input, userId): Promise<lot>` where `input = { clientSku, productLabel, grainVariety?, packSizeGrams?, packForm?, qty, batchCode, vendorId?, supplierBatchRef?, receivedAt?, unitCost?, mrp?, unitSellPrice?, expiryDate? }` — creates a `source:'white_label'` `FinishedGoodsLot` (no jobId) + a `+received` `FinishedGoodsLedger` row; returns the lot.

- [ ] **Step 1: Failing test** — receipt creates the lot + a `+qty received` ledger row; FG on-hand for the SKU = qty.

```ts
// backend/src/test-white-label-receipt.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import { recordWhiteLabelReceipt } from './services/finishedGoods'

const ORG = 'org-wl-receipt'
beforeAll(async () => { await connectDB() })

it('mints a white-label lot + a received ledger row', async () => {
  const lot = await recordWhiteLabelReceipt(ORG, { clientSku: 'MK-200', productLabel: 'Makhana 200g', qty: 1000, batchCode: 'VEND-MK-1', supplierBatchRef: 'SBR-9' }, 'u')
  expect(lot.get('source')).toBe('white_label')
  const rows = await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot._id }).lean()
  expect(rows).toHaveLength(1)
  expect(rows[0].reason).toBe('received')
  expect(rows[0].delta).toBe(1000)
})
```

- [ ] **Step 2: Run, expect FAIL** (not exported). **Step 3: Implement** in `finishedGoods.ts` (read the existing `recordProduction` for the create/ledger pattern and mirror it; the lot's `producedQty` field stores the received qty):
```ts
export async function recordWhiteLabelReceipt(orgId: string, input: {
  clientSku: string; productLabel: string; grainVariety?: string; packSizeGrams?: number; packForm?: string;
  qty: number; batchCode: string; vendorId?: string; supplierBatchRef?: string; receivedAt?: Date;
  unitCost?: number; mrp?: number; unitSellPrice?: number; expiryDate?: Date;
}, userId: string) {
  const lot = await FinishedGoodsLot.create({
    orgId, source: 'white_label', clientSku: input.clientSku, productLabel: input.productLabel,
    grainVariety: input.grainVariety, packSizeGrams: input.packSizeGrams, packForm: input.packForm,
    producedQty: input.qty, batchCode: input.batchCode, vendorId: input.vendorId, supplierBatchRef: input.supplierBatchRef,
    receivedAt: input.receivedAt ?? new Date(), unitCost: input.unitCost, mrp: input.mrp, unitSellPrice: input.unitSellPrice,
    expiryDate: input.expiryDate, createdBy: userId,
  })
  await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: input.qty, reason: 'received', createdBy: userId })
  return lot
}
```
(Ensure `FinishedGoodsLot`/`FinishedGoodsLedger` are imported in the file — they already are for `recordProduction`.)

- [ ] **Step 4: Run focused + full suite + tsc** → green. **Step 5: Commit** `feat(fg): recordWhiteLabelReceipt`.

---

### Task 3: White-label receipt route + "Ingest White-Labeled Goods" page

**Files:** Modify `backend/src/routes/finishedGoods.ts` (new POST), `backend/src/test-finished-goods-routes-contract.ts` (or create a small contract test); Create `frontend/src/intake/WhiteLabelIntakePage.tsx`; Modify `frontend/src/nav/navItems.ts`, `frontend/src/App.tsx`.

**Interfaces:**
- Produces: `POST /finished-goods/white-label-receipt` body `{ clientSku, productLabel, qty, batchCode, vendorId?, supplierBatchRef?, packSizeGrams?, unitCost?, mrp?, receivedAt? }` → 200 with the lot; managers/inventory only.

- [ ] **Step 1: Backend route — failing contract test** (mirror an existing finished-goods route test; assert non-manager 403, manager 200 creating a lot). Then implement in `finishedGoods.ts` route file:
```ts
router.post('/white-label-receipt', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })   // use the file's manager-role set
  const b = req.body ?? {}
  if (!String(b.clientSku || '').trim() || !(Number(b.qty) > 0) || !String(b.batchCode || '').trim())
    return res.status(400).json({ error: 'invalid_value' })
  try {
    const lot = await recordWhiteLabelReceipt(res.locals.orgId, {
      clientSku: String(b.clientSku).trim(), productLabel: String(b.productLabel || b.clientSku).trim(),
      qty: Number(b.qty), batchCode: String(b.batchCode).trim(),
      vendorId: b.vendorId || undefined, supplierBatchRef: b.supplierBatchRef || undefined,
      packSizeGrams: b.packSizeGrams != null ? Number(b.packSizeGrams) : undefined,
      unitCost: b.unitCost != null ? Number(b.unitCost) : undefined, mrp: b.mrp != null ? Number(b.mrp) : undefined,
      receivedAt: b.receivedAt ? new Date(b.receivedAt) : undefined,
    }, res.locals.uid)
    res.json({ ok: true, lotId: String(lot._id) })
  } catch (err) { console.error('[fg white-label receipt]', err); res.status(400).json({ error: 'wl_receipt_failed' }) }
})
```
(Confirm `recordWhiteLabelReceipt` import + the file's manager-role const name by reading the top of `routes/finishedGoods.ts`.) Run the contract test + full suite → green. Commit.

- [ ] **Step 2: Frontend page** — create `WhiteLabelIntakePage.tsx` mirroring Phase 1's `IntermediateIntakePage.tsx`, but: list `outsourced` SKUs from `GET /sku-catalog` (filter `productionMode === 'outsourced'`) for the SKU dropdown, and post to `/finished-goods/white-label-receipt` with `{ clientSku, productLabel, qty, batchCode, vendorId?, supplierBatchRef?, unitCost?, receivedAt? }`. The batch-code field is required (it's the code the goods arrive with). Build clean.

- [ ] **Step 3: Nav + route** — `navItems.ts` add `{ label: 'Ingest White-Labeled Goods', path: '/intake/white-label', icon: <a distinct icon already imported>, section: 'Inventory', roles: ['inventory_manager','plant_manager','ops_manager'] }`; `App.tsx` add the route. Build clean. Commit.

---

### Task 4: Outsourced terminal does NOT mint a production FG lot

**Files:** Modify `backend/src/services/taskEngine.ts` (the `packer_box_and_carton` → `recordProduction` call, ~L267-277) OR `backend/src/services/finishedGoods.ts` `recordProduction`; Test `backend/src/test-outsourced-no-fg-lot.ts`.

**Interfaces:** Consumes the job's `productionMode`. Produces: completing Box & Carton on an `outsourced` job creates NO `FinishedGoodsLot`.

- [ ] **Step 1: Failing test** — stage an outsourced job to Box & Carton complete (mirror an existing taskEngine completion test) and assert `FinishedGoodsLot.countDocuments({ orgId, jobId }) === 0`.
- [ ] **Step 2: Run, expect FAIL** (currently mints a lot).
- [ ] **Step 3: Implement** — guard the production-lot creation: in `recordProduction` (`finishedGoods.ts`), early-return when the job's `productionMode === 'outsourced'` (read the job's mode; it already fetches the job). Concretely, after loading the job, add: `if (job?.productionMode === 'outsourced') return`. (White-label stock is the source of truth; the order job must not also mint a production lot.)
- [ ] **Step 4: Run focused + full suite + tsc** → green (update any existing test that asserted outsourced *produces* a lot). **Step 5: Commit** `feat(fg): outsourced terminal skips production-lot minting`.

---

### Task 5: `recordDispatch` FIFO-draws white-label stock for outsourced jobs

**Files:** Modify `backend/src/services/finishedGoods.ts` (`recordDispatch`); Test `backend/src/test-white-label-dispatch.ts`.

**Interfaces:** Consumes Tasks 1-2. Produces: dispatching an `outsourced` job's units deducts them FIFO from `source:'white_label'` lots of the same `clientSku` (oldest `receivedAt` first), writing `-dispatched` ledger rows; production jobs keep the existing job-bound deduction.

- [ ] **Step 1: Failing test**
```ts
// backend/src/test-white-label-dispatch.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import { recordWhiteLabelReceipt, recordDispatch } from './services/finishedGoods'
import { makeJob } from './test/http'

const ORG = 'org-wl-dispatch'
beforeAll(async () => { await connectDB() })

it('an outsourced dispatch FIFO-draws white-label FG stock for the SKU', async () => {
  const lot = await recordWhiteLabelReceipt(ORG, { clientSku: 'MK-200', productLabel: 'Makhana', qty: 1000, batchCode: 'VEND-MK-1' }, 'seed')
  const job = await makeJob(ORG, { productionMode: 'outsourced', clientSku: 'MK-200' })
  await recordDispatch(ORG, String(job._id), 200, undefined as any)   // match recordDispatch's real signature
  const onHand = (await FinishedGoodsLedger.find({ orgId: ORG, lotId: lot._id }).lean()).reduce((s, r) => s + (r.delta as number), 0)
  expect(onHand).toBe(800)   // 1000 received − 200 dispatched
})
```

- [ ] **Step 2: Run, expect FAIL** (current `recordDispatch` keyed by jobId finds no lot → no-op → on-hand stays 1000).
- [ ] **Step 3: Implement** — read `recordDispatch`'s real signature/body first. Make it mode-aware: load the job; if `productionMode === 'outsourced'`, FIFO over `FinishedGoodsLot.find({ orgId, source:'white_label', clientSku: job.clientSku, status: 'open'/available }).sort({ receivedAt: 1 })`, deducting `units` across lots (last lot absorbs any shortfall, mirror `consumeDeclaredForRun`'s shortfall handling), each a `reason:'dispatched'` ledger row with `challanId`/`jobId`. Else keep the existing job-bound path unchanged.
- [ ] **Step 4: Run focused + full suite + tsc** → green. **Step 5: Commit** `feat(fg): outsourced dispatch draws white-label stock FIFO`.

---

### Task 6: Trace surfaces the white-label source lot

**Files:** Modify `backend/src/services/traceAssembly.ts`; Modify `frontend/src/trace/TracePage.tsx`; Test extend `backend/src/test-trace-grain-lots.ts` (or new `test-trace-white-label.ts`).

**Interfaces:** Produces: for an outsourced job, `assembleTrace` returns the white-label source lot(s) it dispatched from (vendor + arrival batch code + received date), surfaced in the Batch card like the grain-lot block.

- [ ] **Step 1: Failing test** — an outsourced job that dispatched from a white-label lot: `assembleTrace(org, <job shortId/batchCode>)` returns a `whiteLabelSource` (or reuse the `grain.lots` shape) listing `{ batchCode, vendorName, receivedAt, units }` for the drawn lot.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** — in `assembleTrace`, when the job is outsourced, find the `FinishedGoodsLedger` `dispatched` rows for the job → their `FinishedGoodsLot`s (source white_label) → `.populate('vendorId','name')`; return them (extend `TraceResult` with `whiteLabelSource: { batchCode, vendorName, receivedAt, units }[]`).
- [ ] **Step 4: Frontend** — in `TracePage.tsx`, when `trace.whiteLabelSource?.length`, render a "Sourced (white-labeled)" block in the Batch card mirroring the grain-lots block (lot/batch code · vendor · received date). Build clean.
- [ ] **Step 5: Run backend focused + suite + tsc; frontend build** → green. **Step 6: Commit** `feat(trace): white-label source lot in the batch trace`.

---

## Self-Review

- **Coverage:** FG-receipt model (T1) ✓; ingest service+route+page (T2,T3) ✓; no double-counting via skipped production lot (T4) ✓; dispatch draws white-label stock FIFO (T5) ✓; trace shows source (T6) ✓; no input deduction (white-label never touches bulk/packing — guaranteed by the outsourced graph having no fill + T4/T5) ✓.
- **Migration:** the prod unique-index swap (Task 1 note) is the one ops step — flag to Tahsin at deploy.
- **Open for Tahsin:** white-label SKUs must be set `outsourced` in Finished Goods Config (the Phase-1 relabel covers the label).
- **Type consistency:** `recordWhiteLabelReceipt(orgId, input, userId)` identical in Tasks 2/3/5; `source:'white_label'` + `reason:'received'`/`'dispatched'` consistent across Tasks 1,2,5,6.
