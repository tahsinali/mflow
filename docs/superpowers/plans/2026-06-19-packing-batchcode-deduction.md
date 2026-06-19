# Packing Batch-Code + Per-Task Deduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Branch seq-22 batch coding by article type (sticker vs printed pouch), deduct each packing material at the task that consumes it, handle partial-fulfillment leftovers, and give supervisors stock visibility + ad-hoc PO power.

**Architecture:** Packaging mode and the consuming-task per material are both *derived* from BOM material categories — no new schema fields. Deduction moves from a single fill-time write to per-task writes (code-step debits labels/printed-pouch; fill-step debits blank pouch). A fill-completion hook in `taskEngine` emits a `packing_leftover` flag when coded > filled; an inventory manager resolves it (reuse credits the ledger, discard records disposal). Supervisors gain nav access, alerts, and an ad-hoc single-item PO path.

**Tech Stack:** Express 5 + Mongoose backend (pure logic in `services/materials.ts`, tested via ts-node `assert` suites); React 19 + Vite + Tailwind v4 frontend (verified via `tsc -b` + browser).

## Global Constraints

- `orgId` always from `res.locals.orgId`; `createdBy`/uid from `res.locals.uid` — never from `req.body`.
- Explicit field allowlists on all `Model.create()` — no `...req.body` spreads.
- Backend: `strict: true`, `module: commonjs`. Firebase Admin v14 modular imports only.
- Backend commands run from `backend/` (`.env` lives there). `npm test` runs the ts-node suites; `npx tsc --noEmit` before every backend commit.
- Frontend: Tailwind v4 (`@import "tailwindcss"`); `tsc -b` clean before every frontend commit.
- ts-node backend is NOT hot-reloaded — restart via `./dev.sh`. Vite hot-reloads.
- Material categories (fixed enum): `printed_pouch`, `blank_pouch`, `front_label`, `back_label`, `consumable`. Jars are modeled as `blank_pouch`. No carton category.
- Deduction map: `front_label`/`back_label`/`printed_pouch` → `packer_code_all_pouches`; `blank_pouch` → `packer_fill_pouches`; `consumable` → never auto-deducted.
- PO role model: raise/edit = supervisor + inventory_manager + plant_manager; approve = inventory_manager + plant_manager; PDF/receive = inventory_manager + plant_manager.

---

## File Structure

**Backend**
- `backend/src/services/materials.ts` — MODIFY: add `categoriesForTask`, `leftoverDelta`, `reuseCreditDeltas` pure helpers.
- `backend/src/test-materials.ts` — MODIFY: unit tests for the three new helpers.
- `backend/src/models/MaterialLedger.ts` — MODIFY: add `leftover_reuse` to the `reason` enum.
- `backend/src/routes/packTally.ts` — MODIFY: per-task deduction (code + fill), category validation.
- `backend/src/services/taskEngine.ts` — MODIFY: fill-completion leftover-detection hook.
- `backend/src/routes/materials.ts` — MODIFY: leftover GET + resolve endpoints; PO role widening + ad-hoc PO; alerts gate; BOM mode-unambiguity validation.

**Frontend**
- `frontend/src/tasks/forms/IncrementalCountLogger.tsx` — MODIFY: `categories` prop filters BOM lines.
- `frontend/src/tasks/forms/BatchcodeForm.tsx` — MODIFY: pass coding categories + productSku.
- `frontend/src/tasks/forms/FillForm.tsx` — MODIFY: pass fill categories.
- `frontend/src/tasks/forms/ConsumableFlagButton.tsx` — CREATE: packer "flag consumable out" control.
- `frontend/src/materials/MaterialsView.tsx` — MODIFY: role-aware controls, alerts banner, leftover decision cards.
- `frontend/src/materials/MaterialPoPage.tsx` — MODIFY: ad-hoc PO form, role-aware approve.
- `frontend/src/tasks/TaskQueue.tsx` — MODIFY: nav links to `/materials` for supervisor + inventory_manager.

---

## Task 1: Pure deduction-map + leftover helpers

**Files:**
- Modify: `backend/src/services/materials.ts` (append after `consumptionDeltas`)
- Modify: `backend/src/models/MaterialLedger.ts:10` (enum)
- Test: `backend/src/test-materials.ts` (append before the final `console.log`)

**Interfaces:**
- Produces: `categoriesForTask(taskType: string): string[]` — categories whose materials are consumed at `taskType`; `[]` for tasks with no auto-deduction.
- Produces: `leftoverDelta(coded: number, filled: number): number` — `Math.max(0, coded - filled)`.
- Produces: `reuseCreditDeltas(picked: { materialId: string; qtyPerUnit: number }[], units: number): LedgerDelta[]` — positive deltas, mirror of `consumptionDeltas`.

- [ ] **Step 1: Write failing tests** — append to `backend/src/test-materials.ts` before the final `console.log`:

```ts
// categoriesForTask: coding consumes labels + printed pouch; fill consumes blank pouch; others none.
assert.deepEqual(categoriesForTask('packer_code_all_pouches').sort(),
  ['back_label', 'front_label', 'printed_pouch'])
assert.deepEqual(categoriesForTask('packer_fill_pouches'), ['blank_pouch'])
assert.deepEqual(categoriesForTask('packer_seal_pouches'), [])
assert.deepEqual(categoriesForTask('packer_box_and_carton'), [])

// leftoverDelta: clamps at 0.
assert.equal(leftoverDelta(1000, 800), 200)
assert.equal(leftoverDelta(800, 800), 0)
assert.equal(leftoverDelta(700, 800), 0)

// reuseCreditDeltas: positive deltas = qtyPerUnit * units (reverses consumptionDeltas).
const rc = reuseCreditDeltas(
  [{ materialId: 'front', qtyPerUnit: 1 }, { materialId: 'back', qtyPerUnit: 1 }], 200)
assert.deepEqual(rc, [{ materialId: 'front', delta: 200 }, { materialId: 'back', delta: 200 }])
```

Add the three names to the existing import at the top of `test-materials.ts` (the line `import { computeOnHand, … } from './services/materials'`): append `, categoriesForTask, leftoverDelta, reuseCreditDeltas`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: compile error / `categoriesForTask is not a function`.

- [ ] **Step 3: Implement the helpers** — append to `backend/src/services/materials.ts`:

```ts
// Which packing-material categories are physically consumed at each packing task.
// Labels + printed pouch are coded at seq-22; blank pouch (incl. jars) is filled at seq-23.
// Consumables are never auto-deducted (manual flag only); seal/carton consume nothing tracked.
const TASK_CATEGORIES: Record<string, string[]> = {
  packer_code_all_pouches: ['front_label', 'back_label', 'printed_pouch'],
  packer_fill_pouches: ['blank_pouch'],
}

export function categoriesForTask(taskType: string): string[] {
  return TASK_CATEGORIES[taskType] ?? []
}

// Coded-but-unfilled articles after a partial fill. Clamped at 0.
export function leftoverDelta(coded: number, filled: number): number {
  return Math.max(0, coded - filled)
}

// Positive ledger deltas crediting reused (re-dated) leftover articles back to stock.
export function reuseCreditDeltas(
  picked: { materialId: string; qtyPerUnit: number }[], units: number,
): LedgerDelta[] {
  return picked.map(p => ({ materialId: p.materialId, delta: Math.round(p.qtyPerUnit * units) }))
}
```

- [ ] **Step 4: Add the ledger reason** — in `backend/src/models/MaterialLedger.ts`, change the enum line to:

```ts
    enum: ['receipt', 'consumption', 'misprint', 'stock_in', 'write_off', 'leftover_reuse'] },
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && npx ts-node src/test-materials.ts`
Expected: `✓ materials pure-function assertions passed`

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add backend/src/services/materials.ts backend/src/test-materials.ts backend/src/models/MaterialLedger.ts
git commit -m "feat: per-task deduction map + leftover helpers (pure)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 2: Per-task deduction in pack-tally route

Replace the fill-only deduction with code-AND-fill deduction, filtered + validated by category. Validation happens **before** the tally is created so a rejected entry leaves no orphan tally.

**Files:**
- Modify: `backend/src/routes/packTally.ts:54-86` (the POST handler)

**Interfaces:**
- Consumes: `categoriesForTask` (Task 1), existing `consumptionDeltas`.

- [ ] **Step 1: Add the import** — in `backend/src/routes/packTally.ts:7`, change:

```ts
import { consumptionDeltas, categoriesForTask } from '../services/materials'
```

Also add the PackingMaterial model import near the top imports:

```ts
import PackingMaterial from '../models/PackingMaterial'
```

- [ ] **Step 2: Replace the POST handler body** — replace lines 54-86 (the entire `router.post('/', …)` block) with:

```ts
// Add a tally entry (packer). Deducts the materials this task consumes (per categoriesForTask),
// validating that every submitted material belongs to a category legal for this task.
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'packer') return res.status(403).json({ error: 'forbidden' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const jobId = new mongoose.Types.ObjectId(String((req.body as Record<string, unknown>)?.jobId))
    const job = await ProductionJob.findOne({ _id: jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })

    const used = Array.isArray(req.body.materialsUsed) ? req.body.materialsUsed : []
    const allowedCats = categoriesForTask(fields.taskType)
    // Validate submitted materials are legal for this task BEFORE creating the tally.
    if (used.length) {
      if (!allowedCats.length) return res.status(400).json({ error: 'invalid_value' })
      const ids = used.map((u: any) => String(u.materialId))
      const mats = await PackingMaterial.find({ _id: { $in: ids }, orgId: res.locals.orgId })
        .select('category').lean()
      const catById = new Map(mats.map(m => [String(m._id), m.category as string]))
      const allLegal = used.every((u: any) => allowedCats.includes(catById.get(String(u.materialId)) ?? ''))
      if (!allLegal) return res.status(400).json({ error: 'invalid_value' })
    }

    const tally = await PackTally.create({
      orgId: res.locals.orgId,
      jobId: job._id,
      taskType: fields.taskType,
      count: fields.count,
      cartons: fields.cartons,
      unitsPerCarton: fields.unitsPerCarton,
      loggedByName: fields.loggedByName,
      addedBy: res.locals.uid,
    })

    if (used.length && allowedCats.length && tally.count > 0) {
      const deltas = consumptionDeltas(used.map((u: any) =>
        ({ materialId: String(u.materialId), qtyPerUnit: Number(u.qtyPerUnit) })), tally.count)
      await MaterialLedger.insertMany(deltas.map(d => ({
        orgId: res.locals.orgId, materialId: d.materialId, delta: d.delta,
        reason: 'consumption', jobId: tally.jobId, createdBy: res.locals.uid,
      })))
    }
    res.json(tally)
  } catch (err) {
    console.error('[packtally create]', err)
    res.status(400).json({ error: 'packtally_create_failed' })
  }
})
```

This deducts for both `packer_code_all_pouches` (labels/printed-pouch) and `packer_fill_pouches` (blank pouch). Printed-pouch mode debits once automatically: its BOM has no `blank_pouch` line, so the fill entry carries no fill-category materials.

- [ ] **Step 3: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Browser-test (manual, Tahsin)** — restart backend (`./dev.sh`), run a sticker-mode SKU: confirm the code step debits front+back labels and the fill step debits the blank pouch (check `/materials` on-hand drops at the right step). Run a printed-pouch SKU: confirm the printed pouch debits once at the code step and fill debits nothing.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add backend/src/routes/packTally.ts
git commit -m "feat: deduct packing materials per consuming task (code + fill)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 3: Leftover-detection hook on fill completion

When the fill task completes, compare coded vs filled tallies and emit a `packing_leftover` flag (audience inventory_manager) carrying the coding-step materials so reuse credit is self-contained.

**Files:**
- Modify: `backend/src/services/taskEngine.ts` (imports + `applyCompletionEffects`)

**Interfaces:**
- Consumes: `categoriesForTask`, `leftoverDelta` (Task 1); `emitFlag` (`services/flags.ts`); `MaterialBom`, `PackingMaterial` models.

- [ ] **Step 1: Add imports** — in `backend/src/services/taskEngine.ts` top imports, add:

```ts
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import { emitFlag } from './flags'
import { categoriesForTask, leftoverDelta } from './materials'
```

- [ ] **Step 2: Add the leftover block** — in `applyCompletionEffects`, immediately after the `packer_box_and_carton` block (ends at `backend/src/services/taskEngine.ts:192`), insert:

```ts
  // Fill completion: coded-but-unfilled articles (partial fulfillment) → leftover flag for the
  // inventory manager to resolve (reuse credits stock / discard records disposal). Carries the
  // seq-22 (coding) materials so the reuse credit is computed without re-deriving on resolve.
  if (task.taskType === 'packer_fill_pouches') {
    const tallies = await PackTally.find({
      orgId: task.orgId, jobId: task.jobId,
      taskType: { $in: ['packer_code_all_pouches', 'packer_fill_pouches'] },
    })
    const sumFor = (tt: string) => tallies
      .filter(t => (t.get('taskType') as string) === tt)
      .reduce((s, t) => s + (t.get('count') as number), 0)
    const coded = sumFor('packer_code_all_pouches')
    const filled = sumFor('packer_fill_pouches')
    const delta = leftoverDelta(coded, filled)
    if (delta > 0) {
      const job = await ProductionJob.findById(task.jobId).select('clientSku batchCode')
      const sku = job?.get('clientSku') as string | undefined
      const codingCats = categoriesForTask('packer_code_all_pouches')
      const codingMats = await PackingMaterial.find({ orgId: task.orgId, category: { $in: codingCats } })
        .select('_id').lean()
      const codingIds = new Set(codingMats.map(m => String(m._id)))
      const bom = sku ? await MaterialBom.findOne({ orgId: task.orgId, productSku: sku }).lean() : null
      const materials = (bom?.lines ?? [])
        .filter((l: any) => codingIds.has(String(l.materialId)))
        .map((l: any) => ({ materialId: String(l.materialId), qtyPerUnit: Number(l.qty) }))
      await emitFlag({
        orgId: task.orgId, type: 'packing_leftover', severity: 'warning',
        audience: ['inventory_manager'], source: 'packing',
        message: `${delta} coded ${sku ?? 'article'}(s) left over — reuse or discard`,
        payload: { jobId: String(task.jobId), batchCode: job?.get('batchCode') ?? null, coded, filled, delta, materials },
        createdBy: userId,
      })
    }
  }
```

- [ ] **Step 3: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Run the full suite** (confirms no regression in workflow tests)

Run: `cd backend && npm test`
Expected: all ts-node suites pass.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add backend/src/services/taskEngine.ts
git commit -m "feat: emit packing_leftover flag when coded > filled on fill completion

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 4: Leftover list + resolve endpoints

**Files:**
- Modify: `backend/src/routes/materials.ts` (add two routes; add import)

**Interfaces:**
- Consumes: `reuseCreditDeltas` (Task 1).
- Produces: `GET /materials/leftovers` → `{ items: [{ flagId, jobId, batchCode, delta, materials: [{ materialId, name, qtyPerUnit }] }] }`.
- Produces: `POST /materials/leftover/:flagId/resolve` body `{ decision: 'reuse' | 'discard' }` → `{ ok: true }`.

- [ ] **Step 1: Add the import** — in `backend/src/routes/materials.ts:11`, append `reuseCreditDeltas` to the `services/materials` import:

```ts
import { computeOnHand, evaluateStatus, flagsForOnHand, expandBomDemand, suggestOrderQty, groupLowByVendor, applyReceipt, reuseCreditDeltas } from '../services/materials'
```

- [ ] **Step 2: Add both routes** — insert after the `flag-low` route (after `backend/src/routes/materials.ts:199`):

```ts
// GET /materials/leftovers — open packing_leftover flags with material names. INV_ROLES.
router.get('/leftovers', requireAuth, async (_req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const flags = await SystemFlag.find({ orgId, type: 'packing_leftover', status: 'open' })
      .sort({ createdAt: -1 }).lean()
    const matIds = flags.flatMap(f => ((f.payload as any)?.materials ?? []).map((m: any) => m.materialId))
    const mats = await PackingMaterial.find({ _id: { $in: matIds }, orgId }).select('name').lean()
    const nameById = new Map(mats.map(m => [String(m._id), m.name as string]))
    const items = flags.map(f => {
      const p = f.payload as any
      return {
        flagId: String(f._id), jobId: p?.jobId ?? null, batchCode: p?.batchCode ?? null,
        delta: p?.delta ?? 0,
        materials: (p?.materials ?? []).map((m: any) => ({
          materialId: m.materialId, name: nameById.get(String(m.materialId)) ?? m.materialId,
          qtyPerUnit: m.qtyPerUnit,
        })),
      }
    })
    res.json({ items })
  } catch (err) {
    console.error('[materials leftovers]', err)
    res.status(400).json({ error: 'materials_leftovers_failed' })
  }
})

// POST /materials/leftover/:flagId/resolve — reuse (credit ledger) or discard (record only). INV_ROLES.
router.post('/leftover/:flagId/resolve', requireAuth, async (req, res) => {
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const decision = req.body?.decision
  if (decision !== 'reuse' && decision !== 'discard') return res.status(400).json({ error: 'invalid_value' })
  try {
    const orgId = res.locals.orgId
    const flag = await SystemFlag.findOne({ _id: req.params.flagId, orgId, type: 'packing_leftover', status: 'open' })
    if (!flag) return res.status(404).json({ error: 'leftover_not_found' })
    const p = flag.get('payload') as any
    if (decision === 'reuse') {
      const materials = (p?.materials ?? []) as { materialId: string; qtyPerUnit: number }[]
      const delta = Number(p?.delta) || 0
      if (delta > 0 && materials.length) {
        const credits = reuseCreditDeltas(materials, delta)
        await MaterialLedger.insertMany(credits.map(c => ({
          orgId, materialId: c.materialId, delta: c.delta, reason: 'leftover_reuse',
          jobId: p?.jobId ?? undefined, createdBy: res.locals.uid,
        })))
      }
    }
    flag.set('status', 'resolved')
    flag.set('resolvedBy', res.locals.uid)
    flag.set('resolvedAt', new Date())
    flag.set('payload', { ...p, decision })
    await flag.save()
    res.json({ ok: true })
  } catch (err) {
    console.error('[materials leftover resolve]', err)
    res.status(400).json({ error: 'materials_leftover_resolve_failed' })
  }
})
```

- [ ] **Step 3: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/routes/materials.ts
git commit -m "feat: leftover list + reuse/discard resolve endpoints

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 5: PO role model + ad-hoc single-item PO

Widen PO raise/edit/list to supervisors, approve to inventory_manager, and add an ad-hoc PO endpoint (used both for manual item picks and "create PO from flag").

**Files:**
- Modify: `backend/src/routes/materials.ts` (role constants + PO routes + new ad-hoc route)

**Interfaces:**
- Produces: `POST /materials/po/adhoc` body `{ vendorId, lines: [{ materialId, qtyOrdered }] }` → `{ id }`.

- [ ] **Step 1: Add a role constant** — after `backend/src/routes/materials.ts:17` (the `READ_ROLES` line), add:

```ts
const PO_RAISE_ROLES = ['plant_manager', 'inventory_manager', 'supervisor']
```

- [ ] **Step 2: Widen PO raise/edit/list gates** — in these four routes change the gate from `INV_ROLES` to `PO_RAISE_ROLES`:
  - `POST /po/draft` (`materials.ts:251`)
  - `GET /po` (`materials.ts:282`)
  - `PATCH /po/:id` (`materials.ts:294`)

Each line currently reads `if (!INV_ROLES.includes(res.locals.role)) return res.status(403)...` — change `INV_ROLES` to `PO_RAISE_ROLES` in those three.

- [ ] **Step 3: Widen approve to managers** — in `POST /po/:id/approve` (`materials.ts:309`), change:

```ts
  if (!INV_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
```

(from the current `res.locals.role !== 'plant_manager'`). PDF and receive stay `INV_ROLES`.

- [ ] **Step 4: Add the ad-hoc PO route** — insert immediately after the `POST /po/draft` route (after `materials.ts:279`):

```ts
// POST /materials/po/adhoc — raise a draft PO for explicitly chosen lines (manual pick or
// "create from flag"). Supervisor/INV. One PO, one vendor.
router.post('/po/adhoc', requireAuth, async (req, res) => {
  if (!PO_RAISE_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const vendorId = String(req.body?.vendorId || '')
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : []
    const lines = rawLines
      .map((l: any) => ({ materialId: String(l.materialId), qtyOrdered: Math.max(0, Number(l.qtyOrdered) || 0) }))
      .filter((l: { materialId: string; qtyOrdered: number }) => l.materialId && l.qtyOrdered > 0)
    if (!vendorId || lines.length === 0) return res.status(400).json({ error: 'invalid_value' })
    const po = await MaterialPO.create({
      orgId: res.locals.orgId, vendorId, createdBy: res.locals.uid, status: 'draft',
      poNumber: `PM-${Date.now()}`,
      lines,
    })
    res.json({ id: po._id })
  } catch (err) {
    console.error('[material po adhoc]', err)
    res.status(400).json({ error: 'materials_po_adhoc_failed' })
  }
})
```

- [ ] **Step 5: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add backend/src/routes/materials.ts
git commit -m "feat: supervisors raise POs, managers approve; ad-hoc single-item PO

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 6: Supervisor alerts + BOM mode-unambiguity validation

**Files:**
- Modify: `backend/src/routes/materials.ts` (`/alerts` gate; `PUT /bom/:sku` validation)

- [ ] **Step 1: Add supervisor to the alerts gate** — in `GET /materials/alerts` (`materials.ts:202`), change:

```ts
  if (![...INV_ROLES, 'supervisor'].includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
```

- [ ] **Step 2: Validate BOM packaging-mode unambiguity** — in `PUT /materials/bom/:sku`, after the `lines` are built and before the `findOneAndUpdate`, insert a check that the BOM has exactly one article-category family (labels XOR printed pouch):

```ts
    // Packaging mode must be unambiguous: a BOM may carry labels (sticker mode) OR a printed
    // pouch (printed-pouch mode), never both and never neither article-category.
    if (lines.length) {
      const mats = await PackingMaterial.find({
        _id: { $in: lines.map((l: any) => l.materialId) }, orgId: res.locals.orgId,
      }).select('category').lean()
      const cats = new Set(mats.map(m => m.category as string))
      const hasLabel = cats.has('front_label') || cats.has('back_label')
      const hasPrinted = cats.has('printed_pouch')
      if (hasLabel === hasPrinted) return res.status(400).json({ error: 'ambiguous_packaging_mode' })
    }
```

(`hasLabel === hasPrinted` is true when both are present or both absent — either case is rejected.)

- [ ] **Step 3: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/routes/materials.ts
git commit -m "feat: supervisor alerts access + BOM packaging-mode validation

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 7: Per-step BOM filtering in the packing forms

`IncrementalCountLogger` currently loads the whole BOM and posts every line. Add a `categories` prop so each step shows + posts only its own materials. BOM lines lack categories, so filter by joining to the already-fetched `materialCatalog`.

**Files:**
- Modify: `frontend/src/tasks/forms/IncrementalCountLogger.tsx`
- Modify: `frontend/src/tasks/forms/BatchcodeForm.tsx`
- Modify: `frontend/src/tasks/forms/FillForm.tsx`

**Interfaces:**
- `IncrementalCountLogger` gains optional prop `categories?: string[]` — when set (with `productSku`), only BOM lines whose material category is in this list are shown/substitutable/posted.

- [ ] **Step 1: Add the prop** — in `IncrementalCountLogger.tsx`, add to the `Props` interface (after `productSku?: string`):

```ts
  categories?: string[]
```

and to the destructured params (line 25): `({ jobId, taskType, target, onTotalChange, productSku, categories }: Props)`.

- [ ] **Step 2: Filter the BOM by category** — in the `useEffect` that loads the BOM (the `apiGet<{ lines: BomLine[] }>` block, ~lines 45-50), the catalog is fetched separately and may arrive after the BOM. To filter reliably, replace the BOM-defaults `useEffect` body so it stores raw default lines, and derive the filtered `materialsUsed` once the catalog is present. Replace lines 44-54 (the `if (productSku) { … }` block inside the mount effect) with:

```ts
    if (productSku) {
      Promise.all([
        apiGet<{ lines: BomLine[] }>(`/materials/bom/${encodeURIComponent(productSku)}`),
        apiGet<{ items: Material[] }>('/materials'),
      ]).then(([{ lines }, { items }]) => {
        setMaterialCatalog(items)
        const catById = new Map(items.map(m => [m._id, m.category]))
        const defaults = lines.filter(l => l.isDefault)
          .filter(l => !categories || categories.includes(catById.get(String(l.materialId)) ?? ''))
        setMaterialsUsed(defaults.map(l => ({ materialId: String(l.materialId), qtyPerUnit: l.qty })))
      }).catch(() => {})
    }
```

This replaces the two separate `apiGet` calls with one combined load so the category join is always available. Remove the now-duplicate standalone `apiGet<{ items: Material[] }>('/materials')` call that previously set the catalog (it is folded into the Promise.all above).

- [ ] **Step 3: Update BatchcodeForm** — replace the `IncrementalCountLogger` usage in `frontend/src/tasks/forms/BatchcodeForm.tsx` (line 16) with:

```tsx
      <IncrementalCountLogger jobId={jobId} taskType="packer_code_all_pouches" target={target}
        onTotalChange={setTotal} productSku={task.jobId?.clientSku ?? undefined}
        categories={['front_label', 'back_label', 'printed_pouch']} />
```

- [ ] **Step 4: Update FillForm** — replace the `IncrementalCountLogger` usage in `frontend/src/tasks/forms/FillForm.tsx` (line ~14) with:

```tsx
      <IncrementalCountLogger jobId={jobId} taskType="packer_fill_pouches" target={target}
        onTotalChange={setTotal} productSku={productSku} categories={['blank_pouch']} />
```

- [ ] **Step 5: Type-check**

Run: `cd frontend && npx tsc -b`
Expected: no errors.

- [ ] **Step 6: Browser-test (manual, Tahsin)** — open a sticker-mode job: the **code** card shows front/back labels (not the pouch); the **fill** card shows only the blank pouch. Open a printed-pouch job: the code card shows the printed pouch; the fill card shows no packaging line. Substitution still works per step.

- [ ] **Step 7: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/forms/IncrementalCountLogger.tsx frontend/src/tasks/forms/BatchcodeForm.tsx frontend/src/tasks/forms/FillForm.tsx
git commit -m "feat: show + post only the per-step materials in packing forms

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 8: Packer consumable "flag out of stock" control

A small control on the packer's coding/fill cards that lists consumable-category materials and flags one out via the existing `flag-low` endpoint.

**Files:**
- Create: `frontend/src/tasks/forms/ConsumableFlagButton.tsx`
- Modify: `frontend/src/tasks/forms/BatchcodeForm.tsx` and `FillForm.tsx` (render it)

**Interfaces:**
- `ConsumableFlagButton` — no props; self-contained. Fetches `/materials`, filters to `category === 'consumable'`, posts `/materials/:id/flag-low`.

- [ ] **Step 1: Create the component** — `frontend/src/tasks/forms/ConsumableFlagButton.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../../api/client'

interface Material { _id: string; name: string; category: string }

// Lets any packer flag a consumable (tape, ribbon, etc.) as out of stock — raises a low_stock
// SystemFlag for the inventory/plant managers. Consumables are not auto-deducted, so this manual
// signal is their only stock alert.
export default function ConsumableFlagButton() {
  const [consumables, setConsumables] = useState<Material[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [done, setDone] = useState<Set<string>>(new Set())

  useEffect(() => {
    apiGet<{ items: Material[] }>('/materials')
      .then(({ items }) => setConsumables(items.filter(m => m.category === 'consumable')))
      .catch(() => {})
  }, [])

  if (consumables.length === 0) return null

  const flag = async (id: string) => {
    setBusy(id)
    try { await apiPost(`/materials/${id}/flag-low`); setDone(prev => new Set(prev).add(id)) }
    catch { /* ignore */ } finally { setBusy(null) }
  }

  return (
    <div className="mt-2 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2">
      <button type="button" onClick={() => setOpen(o => !o)} className="text-xs text-amber-700 font-medium">
        ⚠ Out of a consumable?
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {consumables.map(m => (
            <div key={m._id} className="flex items-center justify-between text-xs">
              <span className="text-gray-700">{m.name}</span>
              {done.has(m._id) ? (
                <span className="text-green-600">flagged ✓</span>
              ) : (
                <button type="button" onClick={() => flag(m._id)} disabled={busy === m._id}
                  className="text-amber-600 border border-amber-200 rounded px-2 py-0.5 disabled:opacity-40">
                  {busy === m._id ? '…' : 'Flag out'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 2: Render it in both forms** — in `BatchcodeForm.tsx` and `FillForm.tsx`, add the import `import ConsumableFlagButton from './ConsumableFlagButton'` and place `<ConsumableFlagButton />` just before the closing `</div>` of the form's root container (after the complete button).

- [ ] **Step 3: Type-check**

Run: `cd frontend && npx tsc -b`
Expected: no errors.

- [ ] **Step 4: Browser-test (manual, Tahsin)** — as a packer on the coding/fill card, expand "Out of a consumable?", flag one, and confirm a `low_stock` flag appears for the inventory manager.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/forms/ConsumableFlagButton.tsx frontend/src/tasks/forms/BatchcodeForm.tsx frontend/src/tasks/forms/FillForm.tsx
git commit -m "feat: packer can flag a consumable out of stock

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 9: Nav access + MaterialsView leftover cards & role-trim

Give supervisor + inventory_manager a nav path to `/materials`, surface the leftover reuse/discard decisions there, and make the page's INV-only controls and back-link role-aware.

**Files:**
- Modify: `frontend/src/tasks/TaskQueue.tsx:131-136` (header nav)
- Modify: `frontend/src/materials/MaterialsView.tsx`

- [ ] **Step 1: Add the nav link** — in `TaskQueue.tsx`, inside the header `<div className="flex items-center gap-2">` (after the existing Config link block at line 134), add:

```tsx
          {['supervisor', 'inventory_manager'].includes(user?.role ?? '') && (
            <a href="/materials" className="text-sm text-blue-600 mr-3">Materials</a>
          )}
```

- [ ] **Step 2: Make MaterialsView role-aware** — at the top of `MaterialsView.tsx`, add the auth import and read the role:

```tsx
import { useAuth } from '../auth/AuthContext'
```

Inside the component (after the existing `useState` declarations), add:

```tsx
  const { user } = useAuth()
  const isInv = user?.role === 'inventory_manager' || user?.role === 'plant_manager'
```

- [ ] **Step 3: Role-aware back link** — replace the `<a href="/admin" …>← System Admin</a>` line (`MaterialsView.tsx:170`) with:

```tsx
      <a href={isInv ? '/admin' : '/tasks'} className="text-sm text-blue-600">← Back</a>
```

- [ ] **Step 4: Hide INV-only controls from supervisors** — wrap the two `{/* Stock-in form */}` and `{/* Write-off form */}` blocks (and the `+ Config` link at line 168) so they render only when `isInv`. For each, change e.g. `{/* Stock-in form */}\n      <div …>` to `{isInv && (\n      <div …>\n      )}`. Apply the same `{isInv && ( … )}` wrap to the write-off block and to the `+ Config` link. The on-hand table, alerts banner, and `Flag low` buttons stay visible to all.

- [ ] **Step 5: Add leftover decision cards** — add state + loader. After the `loadAlerts` function, add:

```tsx
  interface LeftoverItem { flagId: string; jobId: string | null; batchCode: string | null; delta: number; materials: { materialId: string; name: string; qtyPerUnit: number }[] }
  const [leftovers, setLeftovers] = useState<LeftoverItem[]>([])
  const [resolving, setResolving] = useState<string | null>(null)
  const loadLeftovers = async () => {
    try { const r = await apiGet<{ items: LeftoverItem[] }>('/materials/leftovers'); setLeftovers(r.items) }
    catch { /* non-INV roles 403 silently */ }
  }
  const resolveLeftover = async (flagId: string, decision: 'reuse' | 'discard') => {
    setResolving(flagId)
    try { await apiPost(`/materials/leftover/${flagId}/resolve`, { decision }); await Promise.all([loadLeftovers(), load()]) }
    catch { /* ignore */ } finally { setResolving(null) }
  }
```

Add `loadLeftovers()` to the mount `useEffect` (alongside `load()` and `loadAlerts()`).

- [ ] **Step 6: Render the cards** — immediately after the projected-shortfall alert block (after `MaterialsView.tsx:188`), add (gated to INV since only they can resolve):

```tsx
      {isInv && leftovers.length > 0 && (
        <div className="space-y-2">
          {leftovers.map(l => (
            <div key={l.flagId} className="rounded-lg border border-purple-300 bg-purple-50 px-4 py-3 space-y-2">
              <p className="text-sm font-semibold text-purple-800">
                {l.delta} coded article{l.delta !== 1 ? 's' : ''} left over
                {l.batchCode ? ` · batch ${l.batchCode}` : ''}
              </p>
              <p className="text-xs text-purple-700">{l.materials.map(m => m.name).join(', ')}</p>
              <div className="flex gap-2">
                <button onClick={() => resolveLeftover(l.flagId, 'reuse')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs bg-green-600 text-white rounded-lg py-2 font-medium disabled:opacity-40">
                  Reuse (credit stock)
                </button>
                <button onClick={() => resolveLeftover(l.flagId, 'discard')} disabled={resolving === l.flagId}
                  className="flex-1 text-xs border border-red-300 text-red-700 rounded-lg py-2 font-medium disabled:opacity-40">
                  Discard
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
```

- [ ] **Step 7: Type-check**

Run: `cd frontend && npx tsc -b`
Expected: no errors.

- [ ] **Step 8: Browser-test (manual, Tahsin)** — as supervisor: `/tasks` shows a "Materials" link → `/materials` shows on-hand + alerts banner but no stock-in/write-off/config. As inventory_manager: a partial-fill job shows a leftover card; "Reuse" credits the ledger (on-hand rises); "Discard" just clears the card.

- [ ] **Step 9: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/TaskQueue.tsx frontend/src/materials/MaterialsView.tsx
git commit -m "feat: supervisor materials nav + leftover reuse/discard cards

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 10: Ad-hoc PO form + role-aware approve

Add a manual single-item PO form to the PO page (so a flagged consumable can be ordered), and let managers — not just plant_manager — approve. Widen the vendors gate so supervisors can pick a vendor.

**Files:**
- Modify: `backend/src/routes/materials.ts` (`GET /vendors` gate)
- Modify: `frontend/src/materials/MaterialPoPage.tsx`

- [ ] **Step 1: Widen the vendors gate** — in `GET /materials/vendors` (`materials.ts:77`), change `INV_ROLES` to `PO_RAISE_ROLES` (defined in Task 5):

```ts
  if (!PO_RAISE_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
```

- [ ] **Step 2: Type-check backend + commit**

Run: `cd backend && npx tsc --noEmit` (expected: no errors)

```bash
cd ~/code/mflow && git add backend/src/routes/materials.ts
git commit -m "feat: allow PO-raising roles to read vendors

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

- [ ] **Step 3: Add ad-hoc form state + handler** — in `MaterialPoPage.tsx`, add state near the other `useState` calls:

```tsx
  const [vendors, setVendors] = useState<{ _id: string; name: string }[]>([])
  const [adhoc, setAdhoc] = useState<{ vendorId: string; materialId: string; qty: string }>({ vendorId: '', materialId: '', qty: '' })
  const [adhocBusy, setAdhocBusy] = useState(false)
  const [adhocErr, setAdhocErr] = useState<string | null>(null)
```

In the `load()` function, fetch vendors alongside the existing calls — add to its `Promise.all`:

```tsx
        apiGet<{ vendors: { _id: string; name: string }[] }>('/materials/vendors'),
```

and capture the third element, then `setVendors(vendorRes.vendors ?? [])`. (Adjust the destructure to `const [poRes, matRes, vendorRes] = await Promise.all([...])`.)

Add the submit handler:

```tsx
  const submitAdhoc = async (e: React.FormEvent) => {
    e.preventDefault()
    setAdhocErr(null)
    const qty = Number(adhoc.qty)
    if (!adhoc.vendorId || !adhoc.materialId || !(qty > 0)) { setAdhocErr('Pick vendor, item and qty > 0.'); return }
    setAdhocBusy(true)
    try {
      await apiPost('/materials/po/adhoc', { vendorId: adhoc.vendorId, lines: [{ materialId: adhoc.materialId, qtyOrdered: qty }] })
      setAdhoc({ vendorId: '', materialId: '', qty: '' })
      await load()
    } catch (e: unknown) { setAdhocErr(e instanceof Error ? e.message : 'Failed to create PO.') }
    finally { setAdhocBusy(false) }
  }
```

- [ ] **Step 4: Render the ad-hoc form** — immediately after the "Generate drafts" card (after `MaterialPoPage.tsx:~245`, the closing `</div>` of that card), add:

```tsx
      {/* Ad-hoc single-item PO */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-sm font-medium text-gray-700">Raise a PO for one item</p>
        <form onSubmit={submitAdhoc} className="space-y-2">
          <select value={adhoc.vendorId} onChange={e => setAdhoc(a => ({ ...a, vendorId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">— vendor —</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select>
          <select value={adhoc.materialId} onChange={e => setAdhoc(a => ({ ...a, materialId: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">— item —</option>
            {[...nameMap.entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <div className="flex gap-2">
            <input type="number" min={1} placeholder="Qty" value={adhoc.qty}
              onChange={e => setAdhoc(a => ({ ...a, qty: e.target.value }))}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums" />
            <button type="submit" disabled={adhocBusy}
              className="flex-1 bg-gray-900 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">
              {adhocBusy ? 'Creating…' : 'Create draft PO'}
            </button>
          </div>
          {adhocErr && <p className="text-xs text-red-600">{adhocErr}</p>}
        </form>
      </div>
```

(`nameMap` is the existing materialId→name map built in `load()`.)

- [ ] **Step 5: Widen the approve button** — in `MaterialPoPage.tsx:314`, change the gate from `user?.role === 'plant_manager'` to:

```tsx
              {['plant_manager', 'inventory_manager'].includes(user?.role ?? '') && (
```

- [ ] **Step 6: Type-check**

Run: `cd frontend && npx tsc -b`
Expected: no errors.

- [ ] **Step 7: Browser-test (manual, Tahsin)** — as supervisor: open `/materials/po` (reachable via a manager link or direct URL), use "Raise a PO for one item" to draft a consumable order; confirm the Approve button is hidden for you. As inventory_manager: approve that draft.

- [ ] **Step 8: Commit**

```bash
cd ~/code/mflow && git add frontend/src/materials/MaterialPoPage.tsx
git commit -m "feat: ad-hoc single-item PO form + manager-approve

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```
