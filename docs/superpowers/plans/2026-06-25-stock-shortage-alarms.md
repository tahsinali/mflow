# Stock Shortage Alarms & Capacity-Driven Completion — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically alarm on stock shortage (raw/intermediate/packing) and gate packing completion by real material capacity, so a job can never be marked done with 0 of N units.

**Architecture:** One new pure-cored service `services/availability.ts` is the single source of on-hand-vs-required truth. A capacity gate at the task-complete route consumes it (Fully/Partially/blocked-at-0); a procurement sweep consumes it to raise/resolve `low_stock` flags; a per-task evaluation raises/resolves `task_blocked` flags. Block state is derived live — only `SystemFlag`s persist.

**Tech Stack:** Express 5 + Mongoose, Vitest + mongodb-memory-server + supertest, React 19 + Vite + Tailwind v4.

## Global Constraints

- `orgId` from `res.locals.orgId`, `createdBy` from `res.locals.uid` — never request body.
- Explicit field allowlists on `Model.create()` — no `...req.body`.
- Backend green gate: `npx tsc --noEmit` before every commit; `npx vitest run` passes.
- Required-grain formula is the **markup** form: `flourTarget × (1 + (1 − yieldPct))` (0.92 → ×1.08).
- `yieldPct` default `0.92`.
- Work on branch `stock-shortage-alarms`. Do NOT deploy to `millstory-bangalore` (prod) without explicit sign-off + browser test.
- Tests live as `src/test-*.ts` (Vitest `include: src/**/test-*.ts`).

---

## File Structure

- Create `backend/src/services/availability.ts` — pure required/capacity helpers + async `evaluateTask`, `scanInventory`.
- Create `backend/src/test-availability.ts` — unit + integration tests.
- Modify `backend/src/models/ProductConfig.ts` — add `yieldPct`.
- Modify `backend/src/routes/productConfig.ts` — accept `yieldPct` on the upsert.
- Modify `backend/src/routes/tasks.ts` — capacity gate at `/:id/complete`.
- Modify `backend/src/services/taskBlocked.ts` (create) — emit/resolve `task_blocked` during task-list read; called from the task-list route.
- Modify `backend/src/services/inventorySweep.ts` (create) + `backend/src/index.ts` — procurement sweep + wiring.
- Modify `backend/src/models/SystemFlag.ts` — add `task_blocked` to the `type` enum if enum is closed.
- Frontend: `frontend/src/tasks/*` completion control + Waiting section; `frontend/src/config/ProductConfigPage.tsx` yieldPct + miller hint.

---

## PHASE 1 — Pure core (low risk, execute now)

### Task 1: Required-quantity + capacity helpers

**Files:**
- Create: `backend/src/services/availability.ts`
- Test: `backend/src/test-availability.ts`

**Interfaces:**
- Produces:
  - `requiredGrainKg(flourTargetKg: number, yieldPct: number): number`
  - `requiredFlourKg(targetUnits: number, packSizeGrams: number): number`
  - `capacityUnits(reqs: { onHand: number; perUnit: number }[]): number`

- [ ] **Step 1: Write failing tests**

```ts
// backend/src/test-availability.ts
import { test } from 'vitest'
import assert from 'assert'
import { requiredGrainKg, requiredFlourKg, capacityUnits } from './services/availability'

test('requiredGrainKg uses markup form (0.92 yield → ×1.08)', () => {
  assert.equal(requiredGrainKg(1000, 0.92), 1080)
  assert.equal(requiredGrainKg(500, 0.9), 550)   // ×1.10
})

test('requiredFlourKg = units × packSize/1000', () => {
  assert.equal(requiredFlourKg(250, 1000), 250)
  assert.equal(requiredFlourKg(16, 5000), 80)
})

test('capacityUnits is the binding constraint (floor per input, min across)', () => {
  // 200 pouches @1/unit → 200; flour 100kg @1kg/unit → 100; bind = 100
  assert.equal(capacityUnits([{ onHand: 200, perUnit: 1 }, { onHand: 100, perUnit: 1 }]), 100)
  assert.equal(capacityUnits([{ onHand: 5, perUnit: 2 }]), 2)   // floor(5/2)
  assert.equal(capacityUnits([]), 0)
  assert.equal(capacityUnits([{ onHand: 0, perUnit: 1 }]), 0)
})
```

- [ ] **Step 2: Run, verify fail**

Run: `cd backend && npx vitest run src/test-availability.ts`
Expected: FAIL (module/exports not found).

- [ ] **Step 3: Implement helpers**

```ts
// backend/src/services/availability.ts

// Grain needed to yield `flourTargetKg`, markup form: add the loss fraction (1 − yield) as markup.
export function requiredGrainKg(flourTargetKg: number, yieldPct: number): number {
  const loss = 1 - yieldPct
  return flourTargetKg * (1 + loss)
}

// Flour (kg) a packing job consumes: units × packSize.
export function requiredFlourKg(targetUnits: number, packSizeGrams: number): number {
  return (targetUnits * packSizeGrams) / 1000
}

// Max whole units producible: floor(onHand/perUnit) per input, min across inputs. Empty → 0.
export function capacityUnits(reqs: { onHand: number; perUnit: number }[]): number {
  if (!reqs.length) return 0
  return Math.min(...reqs.map(r => (r.perUnit > 0 ? Math.floor(r.onHand / r.perUnit) : 0)))
}
```

- [ ] **Step 4: Run, verify pass**

Run: `cd backend && npx vitest run src/test-availability.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/availability.ts backend/src/test-availability.ts
git commit -m "feat(availability): required-qty + capacity helpers"
```

---

### Task 2: `ProductConfig.yieldPct` field + config route

**Files:**
- Modify: `backend/src/models/ProductConfig.ts`
- Modify: `backend/src/routes/productConfig.ts`
- Test: `backend/src/test-availability.ts` (append)

**Interfaces:**
- Produces: `ProductConfig.yieldPct` (Number, default 0.92), settable via the existing kg/drum upsert route.

- [ ] **Step 1: Write failing test** (append)

```ts
import ProductConfig from './models/ProductConfig'
import { connectDB } from './db'

test('ProductConfig.yieldPct defaults to 0.92', async () => {
  await connectDB()
  const c = await ProductConfig.create({ orgId: 'yp', productKey: 'sharbati', kgPerDrum: 25, updatedBy: 'qa' })
  assert.equal(c.get('yieldPct'), 0.92)
})
```

- [ ] **Step 2: Run, verify fail** — `npx vitest run src/test-availability.ts` → FAIL (yieldPct undefined).

- [ ] **Step 3: Add field**

In `backend/src/models/ProductConfig.ts`, after the `minStockKg` line:

```ts
  yieldPct: { type: Number, default: 0.92 },   // extraction/yield; raw grain required = flour × (1 + (1 − yieldPct))
```

In `backend/src/routes/productConfig.ts`, add `yieldPct` to the `$set` of the upsert (find the `findOneAndUpdate` with `kgPerDrum`), guarded:

```ts
        ...(req.body.yieldPct !== undefined ? { yieldPct: Number(req.body.yieldPct) } : {}),
```

- [ ] **Step 4: Run, verify pass.**

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/ProductConfig.ts backend/src/routes/productConfig.ts backend/src/test-availability.ts
git commit -m "feat(config): ProductConfig.yieldPct (default 0.92)"
```

---

### Task 3: `evaluateTask` + `scanInventory` (DB orchestrators)

**Files:**
- Modify: `backend/src/services/availability.ts`
- Test: `backend/src/test-availability.ts` (append, integration)

**Interfaces:**
- Produces:
  - `evaluateTask(orgId, job, taskType): Promise<{ maxUnits: number; remaining: number; shortages: Shortage[] }>`
  - `scanInventory(orgId): Promise<{ packing: ItemStatus[]; raw: ItemStatus[]; intermediate: ItemStatus[] }>`
  - types `Shortage = { kind: 'packing'|'flour'|'grain'; refId: string; name: string; required: number; onHand: number; deficit: number }`, `ItemStatus = { refId: string; name: string; onHand: number; reactiveShort: boolean; projectedShort: boolean }`

- [ ] **Step 1: Write failing integration test**

```ts
import { MaterialBom, /* etc as needed */ } from ... // use real models
// Seed: a fill job (clientSku, targetUnits=300, packSizeGrams=1000), a blank_pouch BOM (qtyPerUnit 1),
// MaterialLedger stock_in 200 pouches, flour variety on-hand 250kg (via SubLot/PackTally or StockAdjustment).
// evaluateTask(orgId, job, 'packer_fill_pouches') → maxUnits = min(floor(200/1),floor(250/1)) = 200,
// remaining = 300, shortages include blank_pouch (req 300, onHand 200, deficit 100) and flour (req 300, onHand 250, deficit 50).
```

(Full seed mirrors `test-inventory-valuation.ts` factory style; build the smallest dataset that exercises both the packing and flour bounds.)

- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement** `evaluateTask` (fetch BOM lines for the SKU via `MaterialBom`, on-hand via `computeOnHand(MaterialLedger)`, flour on-hand via `computeStock(orgId)[variety].onHand`; compose with `capacityUnits`/`requiredFlourKg`) and `scanInventory` (reactive via `evaluateStatus`/thresholds; projected via `expandBomDemand` over jobs with `deliveryDeadline` in horizon, plus flour `projectShortfall` and raw grain demand). Reuse existing services; no duplicated math.
- [ ] **Step 4: Run, verify pass.**
- [ ] **Step 5: Commit** `feat(availability): evaluateTask + scanInventory orchestrators`.

---

## PHASE 2 — Backend integration (needs browser test; execute with user)

### Task 4: Capacity gate at `POST /tasks/:id/complete`
- Modify `backend/src/routes/tasks.ts`. For gated task types (`packer_fill_pouches`, `packer_code_all_pouches`), before completing: compute `evaluateTask`; if `completionData.mode === 'full'` and `maxUnits < remaining` → 400 `task_blocked_insufficient_material`; if `maxUnits === 0` → 400 same code; partial allowed up to `maxUnits`. Tests: L2 contract (reject-full-over-capacity, allow-partial, reject-at-zero, accumulation across calls). Commit.

### Task 5: `task_blocked` emit/resolve on task-list read
- Create `backend/src/services/taskBlocked.ts`: `syncBlockedFlags(orgId, blockedTaskInfos)` — upsert one open `task_blocked` SystemFlag per `payload.taskId`, resolve those no longer blocked. Call from the task-list route after computing `evaluateTask` for ready gated tasks. Audience `['supervisor','plant_manager']`. Tests: raise-once dedup, auto-resolve on restock. Commit.

### Task 6: Procurement sweep
- Create `backend/src/services/inventorySweep.ts`: `runInventorySweep(orgId?)` calls `scanInventory`, upserts/resolves one `low_stock` SystemFlag per material/variety (dedup `payload.materialId`/`payload.variety`), audience `['inventory_manager','plant_manager']`. Add to `index.ts` `runSweep` chain; add `CRON_SECRET`-guarded `POST /inventory/shortage-sweep` for Cloud Scheduler (mirror existing sweep-endpoint auth). Tests: emit-when-short, resolve-when-restocked (mutation-verified), endpoint auth. Commit.

## PHASE 3 — Frontend (needs browser test; execute with user)

### Task 7: Capacity-aware completion control + Waiting section
- `frontend/src/tasks/*`: task payload carries `{ maxUnits, remaining }`; render **Fully Complete** (`maxUnits ≥ remaining`), **Partially Complete** (`0 < maxUnits < remaining`, shows `packed/target`), or move card into a collapsed **"⏳ Waiting on materials (N)"** section (`maxUnits === 0`). Send `completionData.mode`. Respect floor-stability: blocked cards go to the reserved section, not pinned to top.

### Task 8: yieldPct config + miller load hint
- `frontend/src/config/ProductConfigPage.tsx`: `yieldPct` input (show as %). Miller task card: load hint `Load ~{requiredGrainKg(target, yieldPct)} kg grain for {target} kg flour ({yieldPct*100}% yield)`.

---

## Self-Review

- **Spec coverage:** A (sweep) → Task 6; B (capacity gate) → Tasks 1,3,4,7; yieldPct → Tasks 2,8; task_blocked → Task 5; Waiting section → Task 7; load hint → Task 8; data preservation/PO-expiry → no code (existing). ✓
- **Placeholders:** Phase-1 tasks carry full code; Phase-2/3 are summarized by design (executed with user + browser testing) — acceptable since they touch the live workflow and will be refined at execution.
- **Type consistency:** `requiredGrainKg/requiredFlourKg/capacityUnits/evaluateTask/scanInventory` names consistent across tasks; `Shortage`/`ItemStatus` shared.
