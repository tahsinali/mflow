# Pack-from-Stock — Plan A: Never-block + honest negatives

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the floor un-blockable on material/stock shortage — every stock gate becomes soft (proceed + warn), on-hand is allowed to go negative and is shown, and an over-draw raises a `negative_stock` manager alarm.

**Architecture:** Remove the three `409` hard blocks (blend start, fill/code complete) and the UI's `blocked` disable; keep the shortage computation but surface it as a warning, not a stop. Extend the existing `runInventorySweep` (which already raises/resolves `low_stock` flags idempotently) to also raise/resolve a `negative_stock` flag per material/variety whose on-hand < 0.

**Tech Stack:** Express 5 + Mongoose + TS (backend), React 19 + Vite (frontend), Vitest.

**Spec:** `docs/superpowers/specs/2026-07-01-pack-from-stock-pool.md` (this is slice A of 3).

## Global Constraints

- Backend `tsc --noEmit` clean before every commit (strict/commonjs/ES2020); modular firebase-admin.
- Frontend verify with `npm run build` (`tsc -b && vite build`).
- Vitest: `cd backend && npx vitest run src/<file>.ts`.
- No gate hard-blocks on stock/material shortage — never return `409 task_blocked_insufficient_material` for fill, code, or blend. Shortage is advisory.
- On-hand is never clamped at 0; negatives pass through compute + display.
- `negative_stock` flag: type `'negative_stock'`, severity `warning`, audience `STOCK_ALARM_AUDIENCE`, source `'inventory_sweep'`, one open flag per `payload.kind`+`payload.refId`, self-resolving (like `low_stock`).
- This slice does NOT add checkout allocation or provisioning (Plans B/C) — it only removes blocking and surfaces negatives/alarms.

---

### Task 1: Drop the hard blocks in the task routes

**Files:**
- Modify: `backend/src/routes/tasks.ts` (blend start gate ~188-196; fill/code complete gate ~217-227)
- Test: `backend/src/test-soft-block.ts` (create)

**Interfaces:**
- Consumes: `evaluateTask`, `evaluateBlend` (unchanged — still called for shortage/variance info, just no longer used to block).
- Produces: `POST /tasks/:id/start` and `/:id/complete` never return `409 task_blocked_insufficient_material`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-soft-block.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { as, makeJob } from './test/http'

test('starting a blend with zero component stock is allowed (no 409 block)', async () => {
  await connectDB()
  const orgId = 'sb-blend'
  const job = await makeJob(orgId, { grainVariety: 'pancake', qty: 100 })
  const t = await Task.create({ orgId, jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'packer',
    sequence: 1, status: 'ready', readyAt: new Date() })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' }).post(`/api/tasks/${t._id}/start`).send({})
  assert.notEqual(res.status, 409)
  assert.equal((await Task.findById(t._id))!.get('status'), 'in_progress')
})

test('completing a fill with zero packing material / flour is allowed (no 409 block)', async () => {
  await connectDB()
  const orgId = 'sb-fill'
  const job = await makeJob(orgId, { clientSku: 'SB-1KG', targetUnits: 100, packSizeGrams: 1000, grainVariety: 'sharbati' })
  const t = await Task.create({ orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer',
    sequence: 1, status: 'in_progress', assignedTo: 'p', fillMethod: 'manual' })
  const res = await as({ roles: ['packer'], orgId, uid: 'p' })
    .post(`/api/tasks/${t._id}/complete`).send({ completionData: { total: 100, method: 'fill_logger' } })
  assert.notEqual(res.status, 409) // was task_blocked_insufficient_material
})
```

> If `makeJob`/complete need extra fields to reach the gate, add them to match the harness; the assertion is only that the response is not a 409 block.

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-soft-block.ts`
Expected: FAIL — start/complete return `409 task_blocked_insufficient_material`.

- [ ] **Step 3: Remove the blend start block**

In `backend/src/routes/tasks.ts`, the `blender_blend_mix` start gate currently reads:

```ts
    if (task.get('taskType') === 'blender_blend_mix') {
      const job = await ProductionJob.findById(task.get('jobId'))
      if (job) {
        const a = await evaluateBlend(res.locals.orgId, { _id: job._id, grainVariety: job.get('grainVariety'), qty: job.get('qty') })
        if (a.maxKg === 0 && a.remaining > 0) {
          return res.status(409).json({ error: 'task_blocked_insufficient_material', shortages: a.shortages })
        }
      }
    }
```

Delete this whole block (the start proceeds regardless; the `negative_stock` sweep + the fill card's warning cover the shortage). `evaluateBlend` stays exported for Plans B/C and the card.

- [ ] **Step 4: Remove the fill/code complete block**

In the `/:id/complete` handler, the material gate currently reads:

```ts
        if (avail.maxUnits === 0 && avail.remaining > 0) {
          return res.status(409).json({ error: 'task_blocked_insufficient_material', shortages: avail.shortages })
        }
```

Delete only those three lines. **Keep** the surrounding `evaluateTask(...)` call and the `varianceCtx` assignment that follows it (they feed completion-variance recording) — just remove the early 409 return so completion proceeds.

- [ ] **Step 5: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-soft-block.ts`
Expected: PASS (2 tests). Then `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/tasks.ts backend/src/test-soft-block.ts
git commit -m "feat(stock): soft-block — remove 409 blocks on blend start + fill/code complete"
```

---

### Task 2: `negative_stock` alarm in the inventory sweep

**Files:**
- Modify: `backend/src/services/inventorySweep.ts`
- Test: `backend/src/test-negative-stock-sweep.ts` (create)

**Interfaces:**
- Consumes: `scanInventory(orgId)` → `ItemStatus[]` (each has `kind`, `refId`, `name`, `onHand`).
- Produces: `runInventorySweep` also raises/resolves a `negative_stock` flag per item whose `onHand < 0` (same idempotent lifecycle as `low_stock`).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-negative-stock-sweep.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import SystemFlag from './models/SystemFlag'
import { runInventorySweep } from './services/inventorySweep'

test('a material driven negative raises one negative_stock flag; resolves when back >= 0', async () => {
  await connectDB()
  const orgId = 'neg-stock'
  const m = await PackingMaterial.create({ orgId, category: 'blank_pouch', name: 'Pouch', tracking: 'manual', createdBy: 'qa' } as any)
  // net -20 on hand
  await MaterialLedger.create({ orgId, materialId: m._id, delta: 30, reason: 'stock_in', createdBy: 'qa' })
  await MaterialLedger.create({ orgId, materialId: m._id, delta: -50, reason: 'consumption', createdBy: 'qa' })

  await runInventorySweep(orgId)
  let flags = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(flags.length, 1)
  assert.equal(flags[0].get('severity'), 'warning')

  await runInventorySweep(orgId) // idempotent
  flags = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(flags.length, 1)

  // bring it positive → resolves
  await MaterialLedger.create({ orgId, materialId: m._id, delta: 40, reason: 'stock_in', createdBy: 'qa' })
  await runInventorySweep(orgId)
  const open = await SystemFlag.find({ orgId, type: 'negative_stock', status: 'open', 'payload.refId': String(m._id) })
  assert.equal(open.length, 0)
})
```

> Confirm `scanInventory` returns packing materials with a signed `onHand` (it wraps `computeOnHand`, which nets deltas without clamping). If a specific material category is excluded from `scanInventory`, use one it includes; the test only needs any item that can go negative.

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-negative-stock-sweep.ts`
Expected: FAIL — no `negative_stock` flag emitted.

- [ ] **Step 3: Add negative detection to `runInventorySweep`**

In `backend/src/services/inventorySweep.ts`, inside the `for (const it of items)` loop, after the existing `low_stock` raise/resolve block, add a parallel `negative_stock` block:

```ts
    // Negative on-hand = over-draw (consumed more than recorded). Soft-block model lets this happen;
    // flag it for reconciliation. Same idempotent lifecycle as low_stock, distinct flag type.
    const negExisting = await SystemFlag.findOne({
      orgId, type: 'negative_stock', status: 'open', source: SOURCE,
      'payload.kind': it.kind, 'payload.refId': it.refId,
    })
    if (it.onHand < 0) {
      const negMsg = `Negative stock: ${it.name} at ${Math.round(it.onHand)} on hand — reconcile (over-drawn)`
      const negPayload = { kind: it.kind, refId: it.refId, onHand: it.onHand }
      if (negExisting) {
        negExisting.set('message', negMsg); negExisting.set('payload', negPayload); await negExisting.save()
      } else {
        await SystemFlag.create({
          orgId, type: 'negative_stock', severity: 'warning', source: SOURCE,
          audience: STOCK_ALARM_AUDIENCE, message: negMsg, payload: negPayload, createdBy: 'system',
        })
        raised++
      }
    } else if (negExisting) {
      negExisting.set('status', 'resolved'); negExisting.set('resolvedBy', 'system'); negExisting.set('resolvedAt', new Date())
      await negExisting.save()
      resolved++
    }
```

(`SystemFlag`, `SOURCE`, `STOCK_ALARM_AUDIENCE` are already imported/defined in this file.)

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-negative-stock-sweep.ts`
Expected: PASS. Then `npx tsc --noEmit` clean, and `npx vitest run src/test-inventory-sweep.ts` (existing low_stock tests) still pass.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/inventorySweep.ts backend/src/test-negative-stock-sweep.ts
git commit -m "feat(stock): negative_stock alarm in inventory sweep (raise/resolve, idempotent)"
```

---

### Task 3: Frontend — warn instead of disable; show negatives

No frontend test infra — verify with the build.

**Files:**
- Modify: `frontend/src/tasks/TaskCard.tsx` (and/or the fill/blend form) — stop disabling the complete/start action on the `blocked`/shortage flag; show a shortage **warning** instead.
- Modify: stock display components if any clamp negatives (audit `frontend/src/materials/*`, `frontend/src/stock/*`, raw/FG stock pages for `Math.max(0` on displayed on-hand).

**Interfaces:**
- Consumes: the `/tasks/availability` payload (`{ maxUnits, remaining, blocked, shortages }`) — still returned; the UI now treats `blocked`/shortage as advisory.

- [ ] **Step 1: Find where the UI blocks on availability**

Run: `cd frontend && grep -rn "blocked\|Waiting on materials\|shortage\|disabled=" src/tasks | head -30`
Identify where a fill/blend/code card disables its action button or shows a hard "Waiting on materials" stop based on `blocked`/`maxUnits === 0`.

- [ ] **Step 2: Convert the block to a non-blocking warning**

Where the action is disabled or replaced by a "Waiting on materials" stop, change it to: keep the action **enabled**, and render a shortage **warning banner** (amber) listing the short inputs from `shortages` (name + deficit), e.g.:

```tsx
{avail?.shortages?.length ? (
  <div className="text-xs bg-amber-50 text-amber-800 rounded px-2 py-1 mb-2">
    ⚠ Short: {avail.shortages.map(s => `${s.name} (−${Math.round(s.deficit)})`).join(', ')} — you can proceed; stock will go negative and be flagged.
  </div>
) : null}
```

Remove any `disabled={... blocked ...}` / `maxUnits === 0` guard on the complete/start button for these tasks. (Keep the existing progress/target logic.)

- [ ] **Step 3: Ensure stock pages render negatives**

Audit the stock display components for `Math.max(0, …)` on the value shown as on-hand (grep from Step 1's neighbors). Remove any such clamp so a negative on-hand renders as a negative number (optionally styled red). If none clamp, note that in the report.

- [ ] **Step 4: Build**

Run: `cd frontend && npm run build`
Expected: PASS (`tsc -b && vite build` clean).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/tasks frontend/src/materials frontend/src/stock
git commit -m "feat(stock): fill/blend cards warn (not block) on shortage; show negative on-hand"
```

---

## Final Verification
- [ ] `cd backend && npm test` → all pass (existing + 2 new suites).
- [ ] `cd backend && npx tsc --noEmit` clean; `cd frontend && npm run build` clean.
- [ ] Manual (hand to Tahsin): a fill with no pouches/flour completes (no hard stop), the material's on-hand shows negative on its stock page, and a `negative_stock` flag appears on `/flags` after a sweep (`POST /watchtower/sweep` or the inventory sweep cron), clearing once stock is corrected.

## Self-Review
- **Spec coverage (slice A):** soft-block everywhere → Task 1 (blend+fill) + Task 3 (UI); negative stock shown → Task 3; `negative_stock` alarm → Task 2. Checkout/lot-draw/provisioning are explicitly Plans B/C. ✓
- **Placeholder scan:** Task 3 is exploratory-by-necessity (frontend has no fixed anchor), but each step names the exact grep + the concrete change; no TBDs in backend tasks. ✓
- **Type consistency:** `negative_stock` flag shape (type/severity/audience/source/payload kind+refId) matches the existing `low_stock` pattern in the same file. ✓
