# Repack Consumption Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a repack (we-pack, e.g. haldi) job's stock deduction agree with its availability gate, so bulk material can't be silently under-deducted or drawn from the wrong lot.

**Architecture:** Three focused changes to the existing consumption path — no new models, no workflow changes. (1) The repack deduction (`consumeDeclaredForRun`) resolves each declared lot's material from the trusted `GrainLot` doc and cross-checks it against the SKU's expected material (`grainVariety` → `RawMaterial.varietyKey`), flagging mismatches — mirroring what in-house milling already does. (2) A repack SKU with no `grainVariety` (the material key) is surfaced as a flag, because without it the availability gate silently disables its bulk-stock check. (3) Delete the dead `consumeReceivedLot` / `receivedLotId` per-job model that never gets called, so this area stops looking more wired than it is.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Vitest + mongodb-memory-server (tests are `backend/src/test-*.ts`, run `cd backend && npx vitest run <file>`); backend type-check `cd backend && npx tsc --noEmit`.

## Global Constraints

- Deduction stays **advisory**: on any problem, emit a flag and continue — never throw, never block task completion (the fill handler wraps this call non-fatally at `taskEngine.ts:326`). Copy this behaviour from `consumeInHouseMilling`.
- The **trusted** `rawMaterialId` is the `GrainLot` doc's, never the client-sent `completionData` value (same rule already applied in `consumeInHouseMilling` at `rawConsumption.ts:110-112`).
- Material resolution for the cross-check MUST use the same key the gate uses: `RawMaterial.findOne({ orgId, varietyKey: job.grainVariety })` (see `availability.ts:88`).
- Flags go through `emitFlag` (`services/flags.ts`) — never `SystemFlag.create` directly. Reuse the existing `stock_discrepancy` type/shape from `flagDiscrepancy` (`rawConsumption.ts:87-92`) for deduction-time flags.
- `orgId` from the caller, never request body. No new fields on request bodies.

---

### Task 1: Trusted lot-material resolution + cross-check in the repack deduction

**Files:**
- Modify: `backend/src/services/rawConsumption.ts` — `consumeDeclaredForRun` (currently lines 57-80)
- Test: `backend/src/test-repack-consumption-crosscheck.ts` (create)

**Interfaces:**
- Consumes: `declaredLotsForJob(orgId, jobId)` → `{ lotId, rawMaterialId }[]` (`rawConsumption.ts:48`); `lotRemaining(orgId, lotId)` → number (`rawConsumption.ts:82`); `flagDiscrepancy(orgId, jobId, userId, message)` (`rawConsumption.ts:87`); models `GrainLot`, `RawMaterial`, `ProductionJob`, `RawMaterialLedger`.
- Produces: `consumeDeclaredForRun(orgId, jobId, qtyKg, userId)` keeps its signature `Promise<{ lotId: string; kg: number }[]>`. New behaviour: debits use the **lot doc's** `rawMaterialId`; when the job's `grainVariety` resolves to a `RawMaterial`, any declared lot whose material differs raises a `stock_discrepancy` flag (still deducted).

**Context:** Today `consumeDeclaredForRun` trusts `declared[i].rawMaterialId` (client `completionData`) and never checks it against the product. `consumeInHouseMilling` already does both hardening steps (`rawConsumption.ts:110-124`, `141-143`); we bring the repack path to parity.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-repack-consumption-crosscheck.ts`:

```typescript
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { consumeDeclaredForRun } from './services/rawConsumption'
import RawMaterial from './models/RawMaterial'
import RawMaterialLedger from './models/RawMaterialLedger'
import GrainLot from './models/GrainLot'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import mongoose from 'mongoose'

const ORG = 'org-repack-xcheck'
beforeAll(async () => { await connectDB() })

// Build a repack job + a received bulk lot + the QM incoming-goods declaration that points at it.
async function scaffold(opts: { grainVariety: string | null; lotMaterialVariety: string; declaredMaterialId?: string }) {
  const haldi = await RawMaterial.create({ orgId: ORG, name: opts.lotMaterialVariety, varietyKey: opts.lotMaterialVariety, category: 'other', createdBy: 'seed' })
  const lotId = 'LOT-' + new mongoose.Types.ObjectId().toString().slice(-6)
  await GrainLot.create({ orgId: ORG, lotId, rawMaterialId: haldi._id, status: 'open', receivedAt: new Date(1000), createdBy: 'seed' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: haldi._id, lotId, delta: 100, reason: 'inwarding', createdBy: 'seed' })
  const job = await ProductionJob.create({ orgId: ORG, productionMode: 'repack', grainVariety: opts.grainVariety, targetUnits: 100, packSizeGrams: 100, clientSku: 'HAL-100', batchCode: 'B1', createdBy: 'seed' })
  // The QM declares the lot at incoming-goods QC; declaredMaterialId lets us simulate a mis-declared material.
  await Task.create({ orgId: ORG, jobId: job._id, taskType: 'qm_incoming_goods_check', sequence: 1, roleRequired: 'quality_manager',
    completionData: { declaredLots: [{ lotId, rawMaterialId: String(opts.declaredMaterialId ?? haldi._id) }] } })
  return { job, haldi, lotId }
}

describe('consumeDeclaredForRun — repack material cross-check', () => {
  beforeEach(async () => {
    for (const m of [RawMaterial, RawMaterialLedger, GrainLot, ProductionJob, Task, SystemFlag]) await m.deleteMany({ orgId: ORG })
  })

  it('deducts 10kg (100 units x 100g) from the declared lot, keyed to the LOT doc material', async () => {
    const { job, haldi, lotId } = await scaffold({ grainVariety: 'haldi', lotMaterialVariety: 'haldi' })
    const debits = await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    expect(debits).toEqual([{ lotId, kg: 10 }])
    const row = await RawMaterialLedger.findOne({ orgId: ORG, jobId: job._id, reason: 'consumption' })
    expect(String(row!.get('rawMaterialId'))).toBe(String(haldi._id))   // trusted lot material
    expect(row!.get('delta')).toBe(-10)
  })

  it('flags when the declared lot material differs from the SKU grainVariety, but still deducts', async () => {
    // Job says grainVariety 'haldi'; the declared lot is actually a 'dhaniya' material.
    const { job } = await scaffold({ grainVariety: 'haldi', lotMaterialVariety: 'dhaniya' })
    await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'stock_discrepancy' })
    expect(flag).toBeTruthy()
    expect(String(flag!.get('message'))).toMatch(/not the material configured/i)
    expect(await RawMaterialLedger.countDocuments({ orgId: ORG, reason: 'consumption' })).toBe(1) // still deducted
  })

  it('does NOT flag when grainVariety is blank (nothing to compare against)', async () => {
    const { job } = await scaffold({ grainVariety: null, lotMaterialVariety: 'haldi' })
    await consumeDeclaredForRun(ORG, String(job._id), 10, 'u1')
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'stock_discrepancy' })).toBe(0)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-repack-consumption-crosscheck.ts`
Expected: FAIL — the first test fails because the current code writes `declared[i].rawMaterialId` (equal to the lot material only by luck) and the second fails because no cross-check flag is emitted.

- [ ] **Step 3: Rewrite `consumeDeclaredForRun` to resolve the lot material + cross-check**

In `backend/src/services/rawConsumption.ts`, replace the body of `consumeDeclaredForRun` (lines 57-80) with:

```typescript
export async function consumeDeclaredForRun(
  orgId: string, jobId: string, qtyKg: number, userId: string,
): Promise<{ lotId: string; kg: number }[]> {
  if (await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })) return []
  if (!(qtyKg > 0)) return []
  const declared = await declaredLotsForJob(orgId, jobId)
  if (!declared.length) { await flagDiscrepancy(orgId, jobId, userId, `No lot declared at inspection — ${qtyKg} kg not deducted.`); return [] }

  // The SKU's expected material (same resolution the availability gate uses). Null when the repack
  // SKU has no grainVariety set — then we skip the cross-check (Task 2 surfaces that gap separately).
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('grainVariety').lean()
  const expected = job?.grainVariety
    ? await RawMaterial.findOne({ orgId, varietyKey: job.grainVariety as string }).select('_id').lean()
    : null
  const expectedId = expected ? String(expected._id) : null

  // Trust the GrainLot doc's material, not the client-sent completionData rawMaterialId.
  const lotDocs = await GrainLot.find({ orgId, lotId: { $in: declared.map(d => d.lotId) } }).select('lotId rawMaterialId status').lean()
  const lotById = new Map(lotDocs.map(l => [l.lotId as string, l]))

  const offMaterial: string[] = []
  const debits: { lotId: string; kg: number }[] = []
  let remaining = qtyKg
  for (let i = 0; i < declared.length && remaining > 0; i++) {
    const { lotId } = declared[i]
    const lot = lotById.get(lotId)
    if (!lot || lot.status !== 'open') {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lot ${lotId} is unknown, not in this org, or not open — skipped (no deduction).`)
      continue
    }
    const rawMaterialId = String(lot.rawMaterialId)
    if (expectedId && rawMaterialId !== expectedId) offMaterial.push(lotId)
    const avail = await lotRemaining(orgId, lotId)
    const isLast = i === declared.length - 1
    const take = isLast ? remaining : Math.min(avail, remaining)
    if (take <= 0) continue
    await RawMaterialLedger.create({ orgId, rawMaterialId, lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId })
    if (take >= avail) await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    if (isLast && take > avail) {
      await flagDiscrepancy(orgId, jobId, userId, `Declared lots short by ${Math.round(take - avail)} kg — drawn anyway; replenish.`)
    }
    debits.push({ lotId, kg: take }); remaining -= take
  }
  if (offMaterial.length) {
    await flagDiscrepancy(orgId, jobId, userId, `Declared lot(s) ${offMaterial.join(', ')} are not the material configured for this SKU (${job?.grainVariety}) — deducted as declared; verify what was packed.`)
  }
  return debits
}
```

Note: `RawMaterial` and `ProductionJob` are already imported in this file (lines 42, 44).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-repack-consumption-crosscheck.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Verify no regression in the existing consumption tests + type-check**

Run: `cd backend && npx vitest run src/test-raw-consumption.ts && npx tsc --noEmit`
Expected: PASS, TSC exit 0. (If `test-raw-consumption.ts` asserts the old "trust completionData rawMaterialId" behaviour, update those assertions to expect the lot-doc material — the trusted value — noting the change in the commit.)

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-repack-consumption-crosscheck.ts
git commit -m "fix(consumption): repack deduction uses trusted lot material + cross-checks SKU variety"
```

---

### Task 2: Surface repack SKUs missing a material key

**Files:**
- Modify: `backend/src/services/skuDetermination.ts` — `determineLine` (the flag block around lines 108-126)
- Test: `backend/src/test-repack-needs-material-key.ts` (create)

**Interfaces:**
- Consumes: `emitFlag` (`services/flags.ts`); `ClientSkuMapping`, `SystemFlag`.
- Produces: when `determineLine` upserts/returns a mapping with `productionMode === 'repack'` and `grainVariety == null`, it emits one open `needs_material_key` flag (deduped like the existing `needs_bom` flag). No behaviour change to the returned mapping.

**Context:** `availability.ts:84` skips the bulk-stock gate unless `job.grainVariety` is set, and the LLM proposes `grainVariety: null` for non-milled spices (`skuDetermination.ts:51`). So a repack SKU can silently have no material link and no gate. `determineLine` already emits `needs_config` for in-house varieties (`skuDetermination.ts:121-126`) and reads a `needs_bom` flag — we add the repack equivalent.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-repack-needs-material-key.ts`:

```typescript
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { determineLine } from './services/skuDetermination'
import ClientSkuMapping from './models/ClientSkuMapping'
import SystemFlag from './models/SystemFlag'

const ORG = 'org-repack-key'
beforeAll(async () => { await connectDB() })

// Force a confirmed repack mapping so determineLine takes the fast path with a known grainVariety.
async function seedMapping(grainVariety: string | null) {
  await ClientSkuMapping.create({
    orgId: ORG, clientGstin: 'G1', clientSku: 'HAL-100', productLabel: 'Haldi 100g',
    productionMode: 'repack', grainVariety, status: 'confirmed',
  })
}

describe('determineLine — repack SKU missing material key', () => {
  beforeEach(async () => {
    for (const m of [ClientSkuMapping, SystemFlag]) await m.deleteMany({ orgId: ORG })
  })

  it('flags a repack SKU whose grainVariety is null', async () => {
    await seedMapping(null)
    await determineLine(ORG, 'G1', 'Acme', 'HAL-100', 'Haldi 100g pouch')
    const flag = await SystemFlag.findOne({ orgId: ORG, type: 'needs_material_key', 'payload.clientSku': 'HAL-100' })
    expect(flag).toBeTruthy()
  })

  it('does NOT flag a repack SKU that has a grainVariety', async () => {
    await seedMapping('haldi')
    await determineLine(ORG, 'G1', 'Acme', 'HAL-100', 'Haldi 100g pouch')
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'needs_material_key' })).toBe(0)
  })
})
```

Note: confirm `determineLine`'s exact parameter order by reading `skuDetermination.ts:90-97` before running; adjust the call in the test to match its real signature (orgId, clientGstin, clientName, clientSku, description).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-repack-needs-material-key.ts`
Expected: FAIL — no `needs_material_key` flag is emitted today.

- [ ] **Step 3: Emit the flag in `determineLine`**

In `backend/src/services/skuDetermination.ts`, after the mapping is resolved and alongside the existing `needsProductConfig` flag block (near line 121), add:

```typescript
  // A repack SKU with no material key (grainVariety) means the fill-time bulk-stock gate is disabled
  // (availability.ts skips it when grainVariety is blank). Surface it so a manager sets the variety.
  if (mapping.get('productionMode') === 'repack' && !mapping.get('grainVariety')) {
    const existing = await SystemFlag.findOne({ orgId, type: 'needs_material_key', status: 'open', 'payload.clientSku': clientSku })
    if (!existing) {
      await emitFlag({
        orgId, type: 'needs_material_key', source: 'sku_determination', severity: 'warning',
        audience: ['plant_manager', 'ops_manager', 'inventory_manager'],
        message: `Repack SKU ${clientSku} has no material key — bulk-stock check is disabled until you set its grain/material variety in Finished Goods Config.`,
        payload: { clientSku },
      })
    }
  }
```

Confirm `emitFlag` and `SystemFlag` are imported in this file; if not, add `import { emitFlag } from './flags'` and `import SystemFlag from '../models/SystemFlag'`. Use `mapping.get(...)` or plain property access to match how the surrounding code reads the mapping (check lines 97-108).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-repack-needs-material-key.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Type-check + adjacent suite**

Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-sku-catalog-create.ts`
Expected: TSC exit 0; SKU tests still pass.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/skuDetermination.ts backend/src/test-repack-needs-material-key.ts
git commit -m "feat(sku): flag repack SKUs with no material key (bulk-stock gate disabled)"
```

---

### Task 3: Delete the dead per-job receipt consumption model

**Files:**
- Modify: `backend/src/services/rawConsumption.ts` — remove `findOrCreateRawMaterialForVariety` (lines 215-220) and `consumeReceivedLot` (lines 226-250) **only if** they have no non-test callers.
- Modify: `backend/src/models/ProductionJob.ts:51` — remove `receivedLotId: String` **only if** it has no non-test readers/writers.
- Modify: `backend/src/services/jobCascade.ts:28-30` — this reads `receivedLotId`; confirm whether that path is itself live before touching.

**Context:** Task-4 tracing found `consumeReceivedLot` has zero callers and `receivedLotId` is never written — an abandoned per-job receipt model that makes the repack path look wired when it isn't. Removing it prevents a future reader from "fixing" the wrong path.

- [ ] **Step 1: Prove they are dead**

Run:
```bash
cd backend
grep -rn "consumeReceivedLot\|findOrCreateRawMaterialForVariety" src/ | grep -v "test-\|rawConsumption.ts"
grep -rn "receivedLotId" src/ | grep -v "test-"
```
Expected: the first prints nothing (no live callers). The second prints only `models/ProductionJob.ts:51` (declaration) and `services/jobCascade.ts` + `rawConsumption.ts` (readers). **If any OTHER file writes `receivedLotId`, STOP** — the model is live; remove only `consumeReceivedLot`/`findOrCreateRawMaterialForVariety` and leave the field. Record what you found.

- [ ] **Step 2: Check `jobCascade` isn't relied on**

Read `backend/src/services/jobCascade.ts` around lines 20-35 and find its callers (`grep -rn "jobCascade\|<exported fn name>" src/ | grep -v test-`). If the `receivedLotId`-reading function has no live callers, it can be simplified/removed too; if it has live callers, leave the `receivedLotId` read in place and keep the field. Note the decision in the commit message.

- [ ] **Step 3: Remove the dead functions**

Delete `findOrCreateRawMaterialForVariety` (lines 215-220) and `consumeReceivedLot` (lines 226-250) plus the Slice-4b comment header (lines 207-214) from `backend/src/services/rawConsumption.ts`. Remove `receivedLotId` from `ProductionJob.ts:51` only if Step 1 + Step 2 proved it fully dead.

- [ ] **Step 4: Type-check + full suite**

Run: `cd backend && npx tsc --noEmit && npx vitest run`
Expected: TSC exit 0; suite green (allow the known environmental flakes — files failing at `src/test/setup.ts` with multi-hundred-second durations; re-run any such file in isolation to confirm it passes).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/models/ProductionJob.ts backend/src/services/jobCascade.ts
git commit -m "chore(consumption): remove dead per-job receivedLot model (never wired)"
```

---

## Notes / deliberately out of scope

- **#2 (no lot declared → silent under-deduction)** is already surfaced: `consumeDeclaredForRun` emits `stock_discrepancy` when no lot is declared. Task 1 preserves that. If you want it stronger, the deliberate alternative is a **hard gate at `qm_incoming_goods_check`** (can't complete QC for a repack job without declaring a lot) — a workflow change, not included here; decide separately.
- **Outsourced (white-label) is not in scope.** Post-Phase-2, outsourced goods draw white-label FG lots at *dispatch* (FIFO), not raw material at fill; they typically have no `packer_fill_pouches` task. This plan is about the repack (we-pack) path only.
