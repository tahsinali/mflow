# PO Dispatch Phase 2 — Simplify dispatch (drop PDFs + logistics, add e-way bill) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce dispatch to a lightweight action — no delivery-challan/tax-invoice PDF, no driver/truck logistics editing — and capture an optional external **e-way bill number** (+ external invoice number) per consignment, since the e-way bill is generated outside MFlow.

**Architecture:** Keep the per-PO `Challan` record as the durable dispatch+GRN store (created per source PO via `POST /challans/split`). Strip the two PDF services + their routes, strip logistics from the draft-edit path and the dispatch UI, add two optional string fields captured at dispatch. Line pricing stays (the `pricing_missing` dispatch gate and MLOT need it).

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend, Vitest route-contract tests via `src/test/http.ts`); React 19 + Vite + Tailwind v4 (frontend, verified with `npm run build`).

## Global Constraints

- Backend: `npx tsc --noEmit` (from `backend/`) clean before each backend commit. Test files `src/test-*.ts` (Vitest).
- Frontend: verify with `npm run build` (`tsc -b && vite build`) from `frontend/` — NOT `tsc --noEmit`. The build's project-references `tsc -b` catches errors `--noEmit` misses.
- `orgId` from `res.locals.orgId`, `createdBy`/uid from `res.locals.uid` — never from `req.body`.
- Explicit field allowlists on writes — no `...req.body` spread.
- Do NOT change the GRN reconciliation flow, the `POST /split` per-PO split, or the `PoCloseout` snapshot logic — those are correct and out of scope here.

---

## File Structure

- **Modify** `backend/src/models/Challan.ts` — add `ewayBillNo`, `externalInvoiceNo` (optional strings).
- **Modify** `backend/src/routes/challans.ts` — dispatch captures the two new fields; PATCH drops logistics; delete the three PDF routes and their imports.
- **Delete** `backend/src/services/challanPdf.ts`, `backend/src/services/invoicePdf.ts`.
- **Modify** `backend/src/test-challans-routes-contract.ts` — add dispatch-captures-eway test; remove any PDF-route coverage if present.
- **Modify** `frontend/src/challans/ChallanDetailPage.tsx` — remove logistics form + both PDF buttons; add e-way bill / external-invoice inputs; keep line pricing + Dispatch + GRN.
- **Modify** `frontend/src/challans/CreateChallanPage.tsx` — remove the "Download all challans (one PDF)" button (combined.pdf route is gone).

---

### Task 1: Add `ewayBillNo` + `externalInvoiceNo` to the Challan model

**Files:**
- Modify: `backend/src/models/Challan.ts` (after line 36, near `invoiceNo`)
- Test: `backend/src/test-challan-eway.ts`

**Interfaces:**
- Produces: `Challan` docs accept optional `ewayBillNo: String`, `externalInvoiceNo: String`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-challan-eway.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'

test('Challan stores ewayBillNo + externalInvoiceNo', async () => {
  await connectDB()
  await Challan.deleteMany({ orgId: 'eway-test' })
  const c = await Challan.create({
    orgId: 'eway-test', clientGstin: 'G1', createdBy: 'seed', status: 'draft', lines: [],
    ewayBillNo: 'EWB123456789012', externalInvoiceNo: 'ACME/2026/42',
  })
  const reloaded = await Challan.findById(c._id).lean()
  expect(reloaded!.ewayBillNo).toBe('EWB123456789012')
  expect(reloaded!.externalInvoiceNo).toBe('ACME/2026/42')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-challan-eway.ts`
Expected: FAIL — the two fields aren't persisted (undefined on reload).

- [ ] **Step 3: Write minimal implementation**

In `backend/src/models/Challan.ts`, immediately after the `invoiceNo: String,` line (line 36), add:

```ts
  ewayBillNo: String,        // external e-way bill number (generated outside MFlow; legally required >Rs.50k)
  externalInvoiceNo: String, // optional external/accounting invoice number for this consignment
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-challan-eway.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/Challan.ts backend/src/test-challan-eway.ts
git commit -m "feat(dispatch): add ewayBillNo + externalInvoiceNo to Challan"
```

---

### Task 2: Dispatch captures e-way fields; PATCH drops logistics

**Files:**
- Modify: `backend/src/routes/challans.ts` — `POST /:id/dispatch` (lines 270-302), `PATCH /:id` (lines 243-268)
- Test: `backend/src/test-challans-routes-contract.ts` (append)

**Interfaces:**
- Consumes: the model fields from Task 1.
- Produces: `POST /api/challans/:id/dispatch` reads optional `ewayBillNo`/`externalInvoiceNo` from the body and sets them; `PATCH /api/challans/:id` no longer accepts logistics fields (only line pricing).

- [ ] **Step 1: Write the failing test** (append to `test-challans-routes-contract.ts`)

```ts
it('dispatch captures ewayBillNo + externalInvoiceNo from the body', async () => {
  const job = await makeJob(ORG_A, { packedUnits: 10 })
  const c = await makeChallan(ORG_A, { poNumbers: ['PO-E'], lines: [pricedLine(job._id)] })
  const res = await as(packerA).post(`/api/challans/${c._id}/dispatch`).send({ ewayBillNo: 'EWB999', externalInvoiceNo: 'EXT/7' })
  expect(res.status).toBe(200)
  const reloaded = await Challan.findById(c._id).lean()
  expect(reloaded!.status).toBe('dispatched')
  expect(reloaded!.ewayBillNo).toBe('EWB999')
  expect(reloaded!.externalInvoiceNo).toBe('EXT/7')
})
```

(Use the existing `pricedLine`, `makeJob`, `makeChallan`, `as`, `packerA`, `ORG_A` from this file. If `packerA` isn't already defined in the file, use the existing operator identity the other dispatch tests use.)

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-challans-routes-contract.ts -t "captures ewayBillNo"`
Expected: FAIL — the fields are undefined on the reloaded challan.

- [ ] **Step 3: Write minimal implementation**

In `backend/src/routes/challans.ts`, in the `POST /:id/dispatch` handler, change the `c.set({...})` call (lines 284-285) to also read the two optional body fields. Replace:

```ts
    c.set({ invoiceNo: await assignInvoiceNo(orgId), gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched', dispatchedBy: res.locals.uid, dispatchedAt: new Date() })
```

with:

```ts
    const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined
    const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : undefined
    c.set({ invoiceNo: await assignInvoiceNo(orgId), gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched', dispatchedBy: res.locals.uid, dispatchedAt: new Date(),
            ...(ewayBillNo ? { ewayBillNo } : {}), ...(externalInvoiceNo ? { externalInvoiceNo } : {}) })
```

In the `PATCH /:id` handler, remove logistics editing. Delete the logistics string-field loop (lines ~248-250 that trim `['driverName', 'driverPhone', 'truckPlate', 'insuranceNo', 'receiverPhone', 'attn', 'vehicleStorageNote']`) and the `vehicleStorageCondition` handling (line ~252). Keep ONLY the per-line pricing patch block (`b.lines[]` with `dispatchedUnits`/`dispatchedCartons`/`unitSellPrice`/`hsn`/`gstRate`) and the `markModified('lines')` + save. (The `set` object may end up containing only `lines`; that's fine.)

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-challans-routes-contract.ts && npx tsc --noEmit`
Expected: PASS (new test + existing dispatch/pricing tests still green); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-challans-routes-contract.ts
git commit -m "feat(dispatch): capture e-way/external-invoice at dispatch; drop logistics from PATCH"
```

---

### Task 3: Delete the PDF services + routes

**Files:**
- Delete: `backend/src/services/challanPdf.ts`, `backend/src/services/invoicePdf.ts`
- Modify: `backend/src/routes/challans.ts` — remove `GET /combined.pdf` (38-52), `GET /:id/challan.pdf` (305-310), `GET /:id/invoice.pdf` (313-319), and the two PDF imports (lines 10-11)

**Interfaces:**
- Consumes: nothing new. This is pure removal.

- [ ] **Step 1: Confirm the only importers are this route file**

Run: `cd backend && grep -rn "challanPdf\|invoicePdf\|streamChallanPdf\|streamChallansPdf\|streamInvoicePdf" src --include=*.ts | grep -v test`
Expected: matches only in `src/routes/challans.ts` (imports at 10-11 and calls at 51, 309, 318). (invoicePdf imports `DocCompany` from challanPdf — both are being deleted together, so that internal edge is fine.)

- [ ] **Step 2: Delete the services and remove the routes + imports**

```bash
cd backend && rm src/services/challanPdf.ts src/services/invoicePdf.ts
```

In `backend/src/routes/challans.ts`:
- Remove the import lines (10-11): `import { streamChallanPdf, streamChallansPdf } from '../services/challanPdf'` and `import { streamInvoicePdf } from '../services/invoicePdf'`.
- Remove the entire `GET /combined.pdf` handler (lines 38-52).
- Remove the entire `GET /:id/challan.pdf` handler (lines 305-310).
- Remove the entire `GET /:id/invoice.pdf` handler (lines 313-319).

- [ ] **Step 3: Verify nothing else references them + tsc clean**

Run: `cd backend && grep -rn "challanPdf\|invoicePdf\|streamChallan\|streamInvoice\|combined.pdf\|challan.pdf\|invoice.pdf" src --include=*.ts | grep -v test` — expected: NO matches.
Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-challans-routes-contract.ts`
Expected: tsc clean; contract tests green (no test depended on the PDF routes; if one did, remove that test case as part of this task).

- [ ] **Step 4: Commit**

```bash
git add -A backend/src
git commit -m "feat(dispatch): remove challan + tax-invoice PDF services and routes (e-way bill is external)"
```

---

### Task 4: Simplify the Challan detail page (frontend)

**Files:**
- Modify: `frontend/src/challans/ChallanDetailPage.tsx`

**Interfaces:**
- Consumes: `POST /challans/:id/dispatch` now accepts `{ ewayBillNo?, externalInvoiceNo? }` (Task 2); the PDF routes no longer exist (Task 3).

- [ ] **Step 1: Remove logistics + PDF, add e-way inputs**

Edit `frontend/src/challans/ChallanDetailPage.tsx`:
1. **Remove the PDF buttons block** (lines ~108-115: the "Download Challan" and "Download Tax Invoice" buttons). Remove `apiDownload` from the import on line 1 if it's now unused in this file.
2. **Remove the draft logistics form** (lines ~117-139: the driver/truck/insurance/receiver/attn inputs and the vehicle-storage-condition block).
3. **Remove logistics fields from the `save` body** (lines ~48-53): the body should send ONLY `{ lines: [...] }` (the per-line pricing). Drop `driverName`/`driverPhone`/`truckPlate`/`insuranceNo`/`receiverPhone`/`attn`/`vehicleStorageCondition`/`vehicleStorageNote`.
4. **Add e-way inputs** to the draft view (where the logistics form was), two text inputs bound to local state:

```tsx
// add to state near line 27:
const [eway, setEway] = useState('')
const [extInv, setExtInv] = useState('')
```

```tsx
// render in the draft block (replacing the removed logistics form):
{draft && (
  <div className="grid grid-cols-2 gap-2 mb-3">
    <input className={inp} placeholder="E-way bill no. (optional)" value={eway} onChange={e => setEway(e.target.value)} />
    <input className={inp} placeholder="External invoice no. (optional)" value={extInv} onChange={e => setExtInv(e.target.value)} />
  </div>
)}
```

5. **Send the e-way fields on dispatch.** In the `dispatch` handler (lines ~58-69), change the dispatch POST to include the body:

```tsx
await apiPost<Challan>(`/challans/${id}/dispatch`, { ewayBillNo: eway.trim() || undefined, externalInvoiceNo: extInv.trim() || undefined })
```

6. **Show the recorded e-way number after dispatch** — in the non-draft header area (near the invoice line ~103), add: `{c.ewayBillNo && <span className="text-xs text-gray-500"> · E-way {c.ewayBillNo}</span>}`. Add `ewayBillNo?: string; externalInvoiceNo?: string` to the `Challan` interface (lines 6-24).

Keep everything else (line pricing cards, Save, Dispatch button, the post-dispatch GRN block).

- [ ] **Step 2: Build to verify**

Run: `cd frontend && npm run build`
Expected: `tsc -b && vite build` succeed with no type errors (no references to removed `apiDownload`/logistics fields).

- [ ] **Step 3: Commit**

```bash
git add frontend/src/challans/ChallanDetailPage.tsx
git commit -m "feat(dispatch): simplify challan detail — drop logistics + PDF, add e-way bill input"
```

---

### Task 5: Remove the combined-PDF button from Create Challan (frontend)

**Files:**
- Modify: `frontend/src/challans/CreateChallanPage.tsx`

**Interfaces:**
- Consumes: `GET /challans/combined.pdf` no longer exists (Task 3).

- [ ] **Step 1: Remove the download button**

In `frontend/src/challans/CreateChallanPage.tsx`, in the split-result view (lines ~70-88), remove the "Download all challans (one PDF)" button (lines ~83-84) that calls `apiDownload('/challans/combined.pdf?ids=...')`. Remove `apiDownload` from the import (line 1) if now unused. Keep the per-challan `Link`s and the "Back to dispatch" button. Update the heading/help text if it references a combined PDF.

- [ ] **Step 2: Build to verify**

Run: `cd frontend && npm run build`
Expected: build succeeds, no unused-import or missing-symbol errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/challans/CreateChallanPage.tsx
git commit -m "feat(dispatch): drop combined-PDF download from Create Challan"
```

---

## Final verification

- [ ] **Backend suite + frontend build**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Run: `cd frontend && npm run build`
Expected: backend all green + tsc clean; frontend build clean. If any pre-existing test referenced a deleted PDF route or a logistics PATCH field, update it as part of the task that removed the capability (not here).

## Notes for Phase 3 (separate plan)

Phase 3 builds the **Dispatch History** page (rename "GRN Reconciliation", one row per PO from `PoDraft`/`PoCloseout`, MLOT column, today-default date filters, drop the old "Challan History" page + the 90d preset). It reads the `ewayBillNo` and the `PoCloseout` snapshots this and Phase 1 produce; it does not depend on further backend dispatch changes.
