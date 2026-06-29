# Repack/Outsourced Bulk Inwarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inward repack/outsourced materials (spices, makhana) as **shared bulk lots** that many job runs draw from — making the per-run flow identical to in-house grain (declare lot(s) at inspection, consume from declared lots).

**Architecture:** Bulk receipt reuses the **existing Raw Materials inwarding** (these are already `RawMaterial`s, category `other`; raw stock screens don't filter by category — vendor/cost/lot captured there). The per-job `inventory_receive_goods` step is **dropped**; the per-run `qm_incoming_goods_check` becomes a **clone of `qm_grain_inspection`** (declare lot(s), auto-pick the sole open lot, allow multiple, quick-pass on the drop ribbon). At the mode's trigger (fill for repack, dispatch for outsourced) the run's input kg is **drawn FIFO from the declared lots**, replacing the old whole-lot `consumeReceivedLot`.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Vitest (`test-*.ts`, mongodb-memory-server); React 19 + Tailwind v4.

## Global Constraints

- Backend: `npx tsc --noEmit` passes before every commit (`strict: true`).
- Frontend: verify with `npm run build` (NOT `tsc --noEmit`).
- `orgId` from `res.locals.orgId`; `userId` from `res.locals.uid` — never request body.
- Tests are `backend/src/test-*.ts`, run with `npx vitest run src/test-<name>.ts`.
- Run input kg (1:1, no yield) = `targetUnits × packSizeGrams ÷ 1000`.
- FIFO = oldest `GrainLot.receivedAt` first; lot `remaining = Σ RawMaterialLedger.delta for lotId`.
- **Shortage policy (this plan):** proceed even when short — draw-negative on the last declared lot + raise a discrepancy flag (matches grain today). NOTE: a separate slice will replace this with forced reconciliation across grain + intermediate + repack (tracked outside this plan).

## Design decisions (locked)

- Bulk inward via existing Raw Materials stock-in / Raw PO / vendor-invoice. No per-job receipt.
- Per-run inspection (`qm_incoming_goods_check`) === grain inspection behaviour: declare lot(s), auto-pick when exactly one open lot of the variety exists, allow multiple, quick-pass on the drop ribbon, QC readings.
- Consume the run's kg from the **declared** lots (FIFO within declared) at the existing trigger points.
- Migration: existing per-job lots + consumption rows stay as historical data. No backfill.
- Out of scope: the cross-cutting "reconcile-on-shortage" redesign (its own plan); unit-aware draws for non-kg materials.

## File Structure

- `backend/src/services/rawConsumption.ts` — add `consumeDeclaredForRun()`; generalize `declaredLotsForJob()` to read the run's inspection task for any mode; retire `consumeReceivedLot`.
- `backend/src/services/taskEngine.ts` — delete the `inventory_receive_goods` lot-creation branch (L357–377); replace the two `consumeReceivedLot` calls (L202 dispatch, L318 fill) with `consumeDeclaredForRun`; drop dead imports.
- `backend/src/workflows/flour.ts` — repack/outsourced graphs drop `inventory_receive_goods`; `qm_incoming_goods_check` becomes the root (no `dependsOn`).
- `frontend/src/tasks/` — route `qm_incoming_goods_check` to the grain-inspection lot-declaration form; ensure drop-ribbon quick-pass covers it.
- `frontend/src/trace/TracePage.tsx` — mode-aware lot heading.

---

### Task 1: `declaredLotsForJob` reads the run's inspection task for any mode

**Files:**
- Modify: `backend/src/services/rawConsumption.ts` (the `declaredLotsForJob` body, currently hardcoded to `taskType: 'qm_grain_inspection'`)
- Test: `backend/src/test-declared-lots-mode.ts`

**Interfaces:**
- Produces: `declaredLotsForJob(orgId, jobId)` returns declared lots from `qm_grain_inspection` OR `qm_incoming_goods_check` (whichever exists for the job) — unchanged return type `{ lotId, rawMaterialId }[]`.

- [ ] **Step 1: Failing test**

```ts
// backend/src/test-declared-lots-mode.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { declaredLotsForJob } from './services/rawConsumption'
import { makeJob, makeTask } from './test/http'
import mongoose from 'mongoose'

const ORG = 'org-declared-mode'
beforeAll(async () => { await connectDB() })

it('reads declared lots from the incoming-goods check (repack/outsourced)', async () => {
  const job = await makeJob(ORG, { productionMode: 'repack' })
  const rmId = new mongoose.Types.ObjectId().toString()
  await makeTask(ORG, { jobId: job._id, taskType: 'qm_incoming_goods_check', status: 'done',
    completionData: { declaredLots: [{ lotId: 'BULK-1', rawMaterialId: rmId }] } })
  const lots = await declaredLotsForJob(ORG, String(job._id))
  expect(lots).toEqual([{ lotId: 'BULK-1', rawMaterialId: rmId }])
})
```

- [ ] **Step 2: Run, expect FAIL** — `declaredLotsForJob` only reads `qm_grain_inspection`.
  Run: `npx vitest run src/test-declared-lots-mode.ts`

- [ ] **Step 3: Implement** — in `declaredLotsForJob`, change the lookup to either inspection task:

```ts
const insp = await Task.findOne({ orgId, jobId, taskType: { $in: ['qm_grain_inspection', 'qm_incoming_goods_check'] } })
  .select('completionData').lean()
```
(Leave the rest of the function — the `.map`/`.filter` over `completionData.declaredLots` — unchanged.)

- [ ] **Step 4: Run, expect PASS.**

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-declared-lots-mode.ts
git commit -m "feat(raw): declaredLotsForJob reads the run's inspection task for any mode"
```

---

### Task 2: `consumeDeclaredForRun` — draw the run's kg from declared lots

**Files:**
- Modify: `backend/src/services/rawConsumption.ts`
- Test: `backend/src/test-run-draw.ts`

**Interfaces:**
- Consumes: `declaredLotsForJob` (Task 1).
- Produces: `consumeDeclaredForRun(orgId, jobId, qtyKg, userId): Promise<{ lotId: string; kg: number }[]>` — idempotent per job (no-op if a `consumption` row already exists for the job); FIFO across declared lots in declared order; last lot absorbs any shortfall (negative) + raises a flag.

- [ ] **Step 1: Failing test**

```ts
// backend/src/test-run-draw.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { consumeDeclaredForRun } from './services/rawConsumption'
import { makeRawMaterial, makeJob, makeTask } from './test/http'

const ORG = 'org-run-draw'
beforeAll(async () => { await connectDB() })

it('draws qty across declared lots FIFO, one consumption row per lot', async () => {
  const raw = await makeRawMaterial(ORG, { varietyKey: 'turmeric', category: 'other' })
  for (const [lotId, qty, at] of [['L-OLD', 200, '2026-06-01'], ['L-NEW', 300, '2026-06-10']] as const) {
    await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId, qtyReceived: qty, receivedAt: new Date(at), receivedBy: 'seed' })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId, delta: qty, reason: 'receipt', createdBy: 'seed' })
  }
  const job = await makeJob(ORG, { productionMode: 'repack' })
  await makeTask(ORG, { jobId: job._id, taskType: 'qm_incoming_goods_check', status: 'done',
    completionData: { declaredLots: [{ lotId: 'L-OLD', rawMaterialId: String(raw._id) }, { lotId: 'L-NEW', rawMaterialId: String(raw._id) }] } })

  const debits = await consumeDeclaredForRun(ORG, String(job._id), 250, 'u')
  expect(debits).toEqual([{ lotId: 'L-OLD', kg: 200 }, { lotId: 'L-NEW', kg: 50 }])
  expect(await RawMaterialLedger.countDocuments({ orgId: ORG, jobId: job._id, reason: 'consumption' })).toBe(2)
})
```

- [ ] **Step 2: Run, expect FAIL** (not exported). `npx vitest run src/test-run-draw.ts`

- [ ] **Step 3: Implement** in `rawConsumption.ts` (reuses existing `lotRemaining`, `flagDiscrepancy`):

```ts
export async function consumeDeclaredForRun(
  orgId: string, jobId: string, qtyKg: number, userId: string,
): Promise<{ lotId: string; kg: number }[]> {
  if (await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })) return []
  if (!(qtyKg > 0)) return []
  const declared = await declaredLotsForJob(orgId, jobId)
  if (!declared.length) { await flagDiscrepancy(orgId, jobId, userId, `No lot declared at inspection — ${qtyKg} kg not deducted.`); return [] }
  const debits: { lotId: string; kg: number }[] = []
  let remaining = qtyKg
  for (let i = 0; i < declared.length && remaining > 0; i++) {
    const { lotId, rawMaterialId } = declared[i]
    const avail = await lotRemaining(orgId, lotId)
    const isLast = i === declared.length - 1
    const take = isLast ? remaining : Math.min(avail, remaining)
    if (take <= 0) continue
    await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId })
    if (take >= avail) await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    debits.push({ lotId, kg: take }); remaining -= take
  }
  if (remaining > 0.001) await flagDiscrepancy(orgId, jobId, userId, `Declared lots short by ${Math.round(remaining)} kg — drawn anyway; replenish.`)
  return debits
}
```

- [ ] **Step 4: Run, expect PASS.**

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-run-draw.ts
git commit -m "feat(raw): consumeDeclaredForRun draws run qty from declared lots"
```

---

### Task 3: Rewire workflow + triggers; drop the receipt step

**Files:**
- Modify: `backend/src/workflows/flour.ts` (INBOUND_STEPS / repack+outsourced graphs), `backend/src/services/taskEngine.ts` (L11 imports, L202, L318, delete L357–377)
- Test: `backend/src/test-repack-consume.ts`

- [ ] **Step 1: Failing test** — a repack job consumes its run kg from the declared lot at fill, with no `inventory_receive_goods` task in its graph.

```ts
// backend/src/test-repack-consume.ts (sketch — mirror an existing completeTask test for arg order)
// seed: raw('haldi','other') + GrainLot BULK-1 500kg + receipt row;
// job(repack, grainVariety:'haldi', targetUnits:100, packSizeGrams:500); // 50kg
// makeTask qm_incoming_goods_check done w/ declaredLots [{BULK-1, rawId}];
// makeTask packer_fill_pouches in_progress; completeTask(fill) →
// expect 1 consumption row delta -50 on BULK-1; expect NO 'inventory_receive_goods' task type used.
```

- [ ] **Step 2: Run, expect FAIL.** `npx vitest run src/test-repack-consume.ts`

- [ ] **Step 3: Implement**
  - `flour.ts`: set `INBOUND_STEPS` to just `qm_incoming_goods_check` with `dependsOn: []` (drop `inventory_receive_goods`). In `repackWorkflow`/`outsourcedWorkflow` the existing `dependsOn: ['qm_incoming_goods_check']` wiring already holds.
  - `taskEngine.ts`: delete the `if (task.taskType === 'inventory_receive_goods') { ... }` branch (L357–377). Replace each `consumeReceivedLot(orgId/ task.orgId, jobId, userId)` (L202, L318) with:

```ts
const j = await ProductionJob.findById(jobId).select('targetUnits packSizeGrams productionMode').lean()
if (j && (j.productionMode === 'repack' || j.productionMode === 'outsourced')) {
  const runKg = ((Number(j.targetUnits) || 0) * (Number(j.packSizeGrams) || 0)) / 1000
  await consumeDeclaredForRun(orgId /* or task.orgId */, jobId, runKg, userId)
}
```
  - Update the L11 import: drop `consumeReceivedLot`, add `consumeDeclaredForRun`.

- [ ] **Step 4: Run focused test + full suite + tsc.**

Run: `npx vitest run src/test-repack-consume.ts && npx vitest run && npx tsc --noEmit`
Expected: PASS; full suite green (fix any legacy `consumeReceivedLot`/receive-lot tests to the new behaviour); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/workflows/flour.ts backend/src/services/taskEngine.ts backend/src/test-repack-consume.ts
git commit -m "feat(workflow): repack/outsourced declare+draw from shared lots, drop per-job receipt"
```

---

### Task 4: Front-end — incoming check uses the grain-inspection lot form

**Files:**
- Locate the form router + grain-inspection form: `grep -rl "qm_grain_inspection\|declaredLots\|GrainInspection" frontend/src/tasks`
- Modify: the task-type→form switch so `qm_incoming_goods_check` renders the same lot-declaration + QC form as `qm_grain_inspection`; ensure the drop-ribbon quick-pass list includes `qm_incoming_goods_check`.

- [ ] **Step 1:** Point `qm_incoming_goods_check` at the grain-inspection form component (auto-pick single open lot, multi-lot entry, QC). The form already writes `completionData.declaredLots`, which Tasks 1–2 consume.
- [ ] **Step 2:** Add `qm_incoming_goods_check` to whatever set drives the drop-ribbon quick-pass (so a single-lot run can be passed in one tap, identical to grain inspection).
- [ ] **Step 3:** `cd frontend && npm run build` — expect clean.
- [ ] **Step 4: Commit** `git commit -am "feat(ui): incoming-goods check uses grain-inspection lot form + quick pass"`

---

### Task 5: Trace mode-aware label + vendor on bulk inwarding

**Files:** `frontend/src/trace/TracePage.tsx`; verify `frontend/src/rawmaterials/` inwarding captures `vendorId`.

- [ ] **Step 1:** Heading: `{job.productionMode === 'in_house' ? 'Grain lots consumed' : 'Source lots consumed'}`.
- [ ] **Step 2:** Confirm the Raw Materials inward flow passes `vendorId` into `recordInwarding` (add a vendor `<select>` from `GET /materials/vendors` if missing) — this is what makes the supplier name appear in the trace.
- [ ] **Step 3:** `cd frontend && npm run build`; e2e smoke: bulk-inward 500 kg turmeric (vendor set) → run two repack jobs → each trace shows the SAME lot + vendor; lot remaining drops per run.
- [ ] **Step 4: Commit.**

---

## Self-Review

- **Coverage:** bulk receipt (existing raw inwarding, Task 5) ✓; declare-at-inspection like grain (Tasks 1,4) ✓; many-jobs-one-lot draw (Task 2) ✓; drop per-job receipt (Task 3) ✓; supplier in trace (Task 5) ✓; mode-aware label (Task 5) ✓.
- **Shortage:** proceed + draw-negative + flag everywhere — to be superseded by the separate reconcile-on-shortage slice.
- **Types:** `consumeDeclaredForRun(orgId, jobId, qtyKg, userId)` consistent across Tasks 2–3; `declaredLotsForJob` return type unchanged (Task 1).
