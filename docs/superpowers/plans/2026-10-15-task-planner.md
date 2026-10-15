# Task Planner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A daily work plan for packing-side steps: for each catalog product (`ourSku`) with open Sales Orders, who does which sub-task on which day, how many units, and what was actually done.

**Architecture:** Two new `orgId`-scoped collections (`PlannerProduct`, `PlanCell`) behind one router, `/api/planner`. Server-side services do all the arithmetic: demand from open Sales Orders, coverage per step and the day sheet. Pure functions get unit tests and the routes get supertest contract tests. The frontend is a thin React page under `frontend/src/planner/` that renders the server's answer and re-fetches after every save. Spreadsheet-style bulk entry (select, copy/paste including from Excel, assign to a selection, copy last week, undo) is pure client maths in `planner/bulk.ts`, tested with a new frontend vitest. Every bulk action becomes one request to a batch endpoint that shares the single-cell checks. Two catalog fixes ride along: the "Our SKU code" dropdown, and copying a sibling GSTIN's mapping at ingestion.

**Tech Stack:** Express 5 + Mongoose + vitest/supertest (backend); React 19 + Vite + Tailwind v4 (frontend).

**Spec:** `docs/superpowers/specs/2026-10-15-task-planner-design.md` + mockup `docs/superpowers/specs/2026-10-15-task-planner-mockup.html` (agreed look and behaviour, so read its `<script>`).

## Decisions this plan makes where the spec is silent (review these first)

1. **Coverage vs. "remaining units".** The spec's demand is *remaining* = ordered − dispatched. If past actuals also counted in full, units already shipped would be counted twice. Rule:
   - **Dispatch step:** count only the plan from today onward. Past dispatches are already subtracted through Challans, so any SO with remaining > 0 whose target has passed is **Overdue / missed**.
   - **Other steps:** credit = max(0, Σ past counted units since the product's earliest open SO was received − units already dispatched on those open SOs) + the plan from today onward.
2. **Needs Attention is DEFERRED** (decided 2026-10-15): the team learns the grid first; the strip comes back later. Out of this build: Task 5 (`plannerAttention.ts`), Task 13 (`AttentionStrip.tsx`), the `PlannerView` model (the per-user order snapshot behind "Order changes since last plan") and `POST /seen`. Their designs stay below, marked DEFERRED, so bringing it back is one defined slice. What stays: the grid's own signals ("Still short" / "Due in next 3 days" / "Behind or missing actuals" filters, the not-fully-planned icon, missed-target flags, cell colours). The mockup keeps the strip in its code with `hidden` on it.
3. **"Not in catalog" rows are read-only.** They show demand and link to SKU Catalog. Cells are keyed by `ourSku`, so a plan typed against a placeholder key would be orphaned the moment the mapping is fixed.
4. **Unticking an optional step** deletes that step's cells for **today and later** and **keeps past cells** (their actual counts are history). The mockup deleted all of them. The UI asks for confirmation first.
5. **People** = enrolled workers (`enrolledWorkers`: on the wage register with a `joinedOn`) who were employed on a date in the window. Assignees are validated against that roster for the cell's date.
6. **Undated SOs** (no `dispatchTargetDate`) still count toward required units and get a "no date" chip. They never create a flag, a coverage check or an Overdue line.
7. **Copy last week** (added on request) copies the whole plan of the 7 days before the window into the window, same weekday to same weekday, so next week starts from last week's plan and only needs editing. It runs **on the server** (`POST /api/planner/copy-week`), because last week's cells are outside the 7 days the page has loaded. Rules:
   - People are always copied. Counts are copied unless the user unticks "Copy counts too". **Actuals are never copied.**
   - A cell that already has a plan is **left as is** unless "Overwrite cells already planned" is ticked. Re-running is safe.
   - Days before today are skipped, so the copy never creates fake "actual not entered" lines.
   - Only products with open orders now are copied. A product with no open orders has no row in the grid, so its copied cells would be invisible yet still print on the day sheet.
   - Every copied cell goes through the same `applyPatches` checks. A person who has left or a step that is no longer ticked is refused and counted in the toast.
   - When the window has no plan at all and last week had one, the date-bar button is highlighted (`lastWeekHasPlan` in the GET response). (A separate banner was tried and dropped: two controls for one action.)
   - **"Copy a day" is dropped** (decided 2026-10-15). Copy last week covers the weekly routine, and repeating a day inside the week is select the day's cells → Ctrl+C → select the target day → Ctrl+V.
8. **Theme.** The page uses MFlow's shared design system (`frontend/src/ui/`: `Card`, `buttonClasses`, `Badge`, `SegmentedControl`) and the colour tokens in `index.css`, matching the migrated Dispatcher page (`challans/SalesOrderDispatcherPage.tsx`). Planner-local class strings live in **one** file, `planner/ui.ts`, never re-typed per component. Two rules matter beyond looks:
   - `bg-surface` is translucent glass. Anything that **floats or sticks** (popovers, the selection bar, sticky header row and first column) uses `bg-surface-solid`, or scrolled content shows through.
   - No hard-coded colours. Use tokens so dark mode works. The exceptions are white text on a solid red or accent fill (the target flags, as `buttonClasses('primary')` already does) and print CSS, which forces black on white.
   - Type and controls follow the Dispatcher: `font-display text-xl font-bold tracking-tight` page title, `text-xs text-ink-faint` intro, uppercase `text-[11px]` eyebrow labels, pill buttons from `buttonClasses`, `rounded-lg text-xs` selects and inputs, `Card` for panels, `Badge` for status.

9. **Undo** (added on request). **Ctrl/Cmd+Z**, or the **Undo** button in the confirmation message, reverses the last plan change: a cell edit, paste, cut, clear, assign or copy last week. Up to 20 steps; the history is dropped when the 7-day window moves, so undo only ever touches what is on screen. It is **client-side, no new endpoint**:
   - A bulk change remembers the plan + people of every cell it changed: `undoPatches(before, after)` diffs the grid as loaded before the change against the reload after it, and undo sends those back through `POST /cells/batch`. Bulk changes never write actuals, so there is nothing else to restore.
   - A cell edit remembers the whole cell (planned, actual, people) and undo `PUT`s it back, so an actual typed by mistake is undone too.
   - Undo overwrites: if someone else changed the same cell in between, their change is replaced. Acceptable for a small team; not worth versioning cells for.
   - Typing in an input keeps the browser's own Ctrl+Z. Ticking or unticking a step is not undoable (it already asks for confirmation).

10. **Grinding** (added 2026-10-15, built directly — code is the reference). A fourth optional step, first in the fixed order: grinding → mixing → batch-coding → stickering → filling/casing → dispatch. Ticked per product like the others; its cells show kg like mixing.
11. **People not in MFlow** (added 2026-10-15, built directly — code is the reference). Temporary / contract labour is assigned by typed name, stored in `PlanCell.assignees` as `name:<Name>` next to uids, so copy / paste / undo / copy-week carry it unchanged. Never roster-checked; normalised (spaces collapsed, ≤ 40 chars); a typed name equal to an employee's picks the employee. The GET returns `guests` (such names used in the last 60 days) so the picker offers them again; the day sheet gives each a card marked "not in MFlow". No My Day page (no login). Shared `planner/PersonPicker.tsx` in the editor and Assign people….
12. **One copy control** (decided 2026-10-15; the empty-week banner is dropped). "⧉ Copy last week…" in the date bar is the only place; it is highlighted (primary style) while this week is empty and last week has a plan. The date bar is `relative z-40`: its backdrop blur creates a stacking context, and without it the options box opened under the grid.

13. **No per-order chips under the product name** (decided 2026-10-15: they made rows too wide). The target flags in the day columns carry client · units · date.
15. **Undated orders are left out entirely** (decided 2026-10-15, supersedes Decision 6): `openDemand` only reads Sales Orders with a `dispatchTargetDate`. In prod on 2026-10-15 that was 12 of 147 open SOs, all emailed MOKSH POs stuck in review since Aug–Sep (expiry not parsed, never reviewed).
14. **Landing page:** plant_manager, ops_manager and supervisor open on `/task-planner` (`nav/roleLanding.ts`).

16. **Only orders due today or later count** (decided 2026-10-15, supersedes the Overdue handling in Decision 1): an order past its dispatch date is left out of demand, coverage and copy-last-week. In prod that day 120 of 144 open orders were >7 days late (92k of 138k units; e.g. NOICE Sharbati 5 kg read 61,060 kg instead of 6,920 kg). They stay in Sales Orders to be closed or extended. Flags use Client Setup's short name, else a tidied legal name (`tidyClientName`).

## Global Constraints

- `orgId` from `res.locals.orgId`, `updatedBy` from `res.locals.uid`, never from the body. Explicit field allowlists, no `...req.body`.
- Edit roles: `plant_manager`, `ops_manager`, `supervisor`. Workers: `GET /api/planner/my-day` only.
- Open Sales Orders: `PoDraft.status ∈ ['review','created']`. `buffering` is excluded. SO lines with remaining 0 drop out.
- Steps, in this fixed order: `mixing`, `batch_coding`, `stickering`, `filling_casing`, `dispatch`. `filling_casing` + `dispatch` are always on. The other three stay off until ticked and are remembered per `ourSku`.
- Dates are local `YYYY-MM-DD` in the org timezone (`attendanceSettings(orgId).timezone`, default `Asia/Kolkata`).
- A cell with planned 0, no assignees and done `null` is **deleted**, not stored.
- Opaque error codes to the client (`planner_load_failed`, `planner_cell_failed`, …). Details go to `console.error` only.
- Frontend checks are `npm run build` (not `tsc --noEmit`). Backend checks are `npx tsc --noEmit` + `npx vitest run <files>`.
- Planner Mongo queries run in parallel with `Promise.all` (Atlas M0, see the availability 503 fix), never one awaited query per loop pass.

## Review Focus

1. **SO with no dispatch target date.** Expected: the row renders with a "no date" chip and adds to required units. It produces no flag, no Overdue line and no coverage check, and does not crash. Test: Task 4, `undated SO`.
2. **IST day boundary.** A target stamped 13:00 IST (07:30Z), or one stored as 18:30Z the previous UTC day, must key to the right local date. "Today" at 00:30 IST must be the IST date. Tests: Task 4, `ist date keys` and Task 6, `now just after IST midnight`.
3. **One run, two member POs, two GSTINs, both mapped to the same `ourSku`, one partly dispatched.** Expected: one product row and one SO chip, with units = Σ remaining across members. Test: Task 4, `multi-member run`.
4. **Unticking a step with past actuals.** Expected: past cells survive and today/future cells are removed. Test: Task 8, `untick keeps past`.
5. **Bad writes and bulk pastes.**
   - Single-cell checks: `doneUnits` on a future date → `done_in_future`; an assignee not on that date's roster → `unknown_assignee`; an `orgId` in the body is ignored; another org's product → 404.
   - A paste from Excel with thousands separators, blank cells or text must write counts only, skip the holes, never touch actuals, and report what ran off the visible grid.
   - Tests: Tasks 7, 8 (`PUT /cells`, `batch`) and Task 12 (`bulk.test.ts`).
6. **Arrow keys** move across visible rows × days only (collapsed products and unticked steps are skipped), stop at the edges, and Shift+arrows grow a block; a selection that went out of view restarts at the top-left. Test: Task 12 `stepKey`.
6b. **Opening a product, changing a filter, or moving the window while cells are selected.** Selected keys that are no longer visible must never be written. Task 12 notes the guard (`box()` ignores keys outside `vRows`) and clears the selection on a window change. Checked in the browser in Task 18, step 5.
7. **Copy last week.** Expected: same weekday → same weekday; actuals never copied; already-planned cells kept unless "Overwrite"; past days, products with no open orders, unticked steps and departed people skipped and counted; a window start that is not a whole number of weeks after the source is refused. Tests: Task 7 `weekCopyPatches`, Task 8 `POST /copy-week`.
8. **Undo.** Paste, clear, assign, copy last week and a cell edit each undo exactly what they changed and nothing else; cells the change did not touch stay as they are; the history clears when the window moves. Test: Task 12 `undoPatches`; Task 18, step 4.6.
9. **Theme.** No translucent `bg-surface` on a sticky or floating element; the page reads correctly in dark mode. Checked in Task 18, step 4.12.

## File Map

Backend (all under `backend/src/`):
- `services/dispatchOps.ts` (modify): add a batched `dispatchedByPo` and make `dispatchedToPo` delegate to it, so there is one attribution rule.
- `models/PlannerProduct.ts`, `models/PlanCell.ts` (create). (`models/PlannerView.ts`: DEFERRED with Needs Attention, Decision 2.)
- `services/plannerMath.ts` (create): pure step constants, date keys, coverage, behind/missing.
- `services/plannerDemand.ts` (create): open SOs → product demand rows. Creates `PlannerProduct` rows lazily.
- `services/plannerAttention.ts`: DEFERRED (Decision 2).
- `services/plannerBoard.ts` (create): assembles the GET response, the roster, the day sheet and mark-seen.
- `services/plannerCells.ts` (create): one partial-patch engine behind the single-cell PUT, the bulk `POST /cells/batch` and `POST /copy-week`.
- `routes/planner.ts` (create) + mount in `app.ts`.
- `routes/skuCatalog.ts` (modify): `GET /our-skus`, normalise `ourSku`, refuse unknown codes unless `newOurSku: true`.
- `services/skuDetermination.ts` (modify): copy a confirmed sibling-GSTIN mapping.
- `seed-task-planner-demo.ts` (create): local data for verifier-ui.
- Tests: `test-dispatched-by-po.ts`, `test-planner-math.ts`, `test-planner-demand.ts`, `test-planner-board.ts`, `test-planner-cells.ts`, `test-planner-routes.ts`, `test-sku-catalog-our-sku.ts`, `test-sku-sibling-copy.ts`.

Frontend (under `frontend/src/`):
- `planner/types.ts`, `planner/dates.ts`, `planner/cellTone.ts`, `planner/view.ts`: shared types and pure view helpers.
- `planner/ui.ts`: the planner's class strings, built on `ui/Button`'s `buttonClasses` and the theme tokens (Decision 8).
- `planner/bulk.ts`: pure selection / copy / paste / clear / assign / undo maths (vitest).
- `planner/TaskPlannerPage.tsx`: page, state, toolbar, date bar, tabs, keyboard + clipboard.
- `planner/PlanGrid.tsx`: table.
- `planner/CellEditor.tsx`: popover.
- `planner/SelectionBar.tsx`, `planner/CopyWeek.tsx` (copy last week): bulk-entry UI.
- `planner/AttentionStrip.tsx`: DEFERRED (Decision 2).
- `planner/DaySheet.tsx`, `planner/MyDayPage.tsx`.
- `planner/planner.css`: flags + print rules.
- `App.tsx`, `nav/navItems.ts`, `components/AppShell.tsx` (modify: routes, nav, `print:hidden` on chrome).
- `package.json`: vitest devDependency + `npm test` (the first frontend test runner; pure tests only).
- `catalog/OurSkuPicker.tsx` (create) + `catalog/SkuCatalogPage.tsx` (modify).

Slices (review stops): **A** Tasks 1–8 data model + API (incl. batch endpoint) · **B** Tasks 9–10 grid · **C** Tasks 11–12 cell editor + bulk entry · **D** Tasks 14–15 day sheet, print (Task 13 deferred) · **E** Tasks 16–17 catalog gaps · **F** Task 18 seed + verify.

---

## Slice A: data model and API

### Task 1: Batched dispatched-units lookup

The planner needs dispatched units for every member PO of every open SO. Calling `dispatchedToPo` once per PO is 2 queries × ~80 POs on M0. Batch it, and keep exactly one attribution rule by making the old function delegate.

**Files:**
- Modify: `backend/src/services/dispatchOps.ts:15-40`
- Test: `backend/src/test-dispatched-by-po.ts`

**Interfaces:**
- Produces: `poKey(poNumber: string, clientGstin: string): string` and `dispatchedByPo(orgId: string, pos: { poNumber: string; clientGstin: string }[]): Promise<Map<string, Map<string, number>>>` (outer key = `poKey`, inner = clientSku → units). `dispatchedToPo` keeps its signature.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatched-by-po.ts
import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import { dispatchedByPo, dispatchedToPo, poKey } from './services/dispatchOps'

const ORG = 'dispatched-by-po'
const ch = (poNumbers: string[], clientGstin: string, lines: any[], status = 'dispatched') =>
  Challan.create({ orgId: ORG, clientGstin, poNumbers, status, gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(), lines })

test('batched lookup matches the single-PO rule for every member PO', async () => {
  await connectDB()
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 1, deliveryDeadline: new Date(), createdBy: 'seed', poNumber: 'PO-B' })
  await ch(['PO-A'], 'G1', [{ clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 1, gstRate: 5 }])
  await ch(['PO-A'], 'G1', [{ clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 1, gstRate: 5 }], 'draft')        // not dispatched → ignored
  await ch(['PO-A', 'PO-B'], 'G1', [{ clientSku: 'S2', dispatchedUnits: 7, unitSellPrice: 1, gstRate: 5 }])            // job-less on multi-PO → ignored
  await ch(['PO-A', 'PO-B'], 'G1', [{ jobId: job._id, clientSku: 'S3', dispatchedUnits: 5, unitSellPrice: 1, gstRate: 5 }]) // job serves PO-B only
  await ch(['PO-A'], 'G2', [{ clientSku: 'S1', dispatchedUnits: 99, unitSellPrice: 1, gstRate: 5 }])                  // other GSTIN

  const pos = [{ poNumber: 'PO-A', clientGstin: 'G1' }, { poNumber: 'PO-B', clientGstin: 'G1' }, { poNumber: 'PO-A', clientGstin: 'G2' }]
  const batched = await dispatchedByPo(ORG, pos)
  for (const p of pos) {
    const single = await dispatchedToPo(ORG, p.poNumber, p.clientGstin)
    expect(Object.fromEntries(batched.get(poKey(p.poNumber, p.clientGstin)) ?? new Map())).toEqual(Object.fromEntries(single))
  }
  expect(batched.get(poKey('PO-A', 'G1'))?.get('S1')).toBe(40)
  expect(batched.get(poKey('PO-B', 'G1'))?.get('S3')).toBe(5)
  expect(batched.get(poKey('PO-A', 'G1'))?.get('S3')).toBeUndefined()
  expect(batched.get(poKey('PO-A', 'G2'))?.get('S1')).toBe(99)
  expect((await dispatchedByPo(ORG, [])).size).toBe(0)
  void mongoose
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-dispatched-by-po.ts`
Expected: FAIL, `dispatchedByPo is not a function` (or an import error).

- [ ] **Step 3: Implement.** Replace the body of `dispatchedToPo` (lines 15–40) with the following. Keep the existing comment block about job-less lines and move it above the loop.

```ts
export const poKey = (poNumber: string, clientGstin: string) => `${poNumber}|||${clientGstin}`

// Dispatched units per (member PO, clientSku) for MANY POs in three queries. THE attribution rule:
// a job-less line counts only when the challan names a single PO (a legacy multi-PO challan must not
// credit its units to each); a job-linked line counts for the PO(s) that job serves.
export async function dispatchedByPo(
  orgId: string, pos: { poNumber: string; clientGstin: string }[],
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>()
  if (!pos.length) return out
  const wanted = new Set(pos.map(p => poKey(p.poNumber, p.clientGstin)))
  const challans = await Challan.find({
    orgId, status: { $in: DISPATCHED },
    clientGstin: { $in: [...new Set(pos.map(p => p.clientGstin))] },
    poNumbers: { $in: [...new Set(pos.map(p => p.poNumber))] },
  }).select('lines poNumbers clientGstin').lean()
  const jobIds = [...new Set(challans.flatMap(c => (c.lines as any[]).map(l => l.jobId).filter(Boolean).map(String)))]
  const jobs = jobIds.length ? await ProductionJob.find({ orgId, _id: { $in: jobIds } }).select('poNumber sourceAllocations').lean() : []
  const jobPos = new Map<string, string[]>()
  for (const j of jobs) {
    const allocs = (j.sourceAllocations as any[]) ?? []
    jobPos.set(String(j._id), allocs.length ? allocs.map(a => a.poNumber) : [(j as any).poNumber])
  }
  for (const c of challans) {
    const cpos = ((c.poNumbers as string[]) ?? [])
    for (const poNumber of cpos) {
      const k = poKey(poNumber, String(c.clientGstin))
      if (!wanted.has(k)) continue
      for (const l of (c.lines as any[])) {
        if (!l.jobId) { if (cpos.length !== 1) continue }
        else if (!(jobPos.get(String(l.jobId)) ?? []).includes(poNumber)) continue
        const m = out.get(k) ?? new Map<string, number>()
        out.set(k, m)
        m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
      }
    }
  }
  return out
}

export async function dispatchedToPo(orgId: string, poNumber: string, clientGstin: string): Promise<Map<string, number>> {
  return (await dispatchedByPo(orgId, [{ poNumber, clientGstin }])).get(poKey(poNumber, clientGstin)) ?? new Map()
}
```

- [ ] **Step 4: Run the new test plus the existing callers' tests**

Run: `cd backend && npx vitest run src/test-dispatched-by-po.ts src/test-po-dispatch-detail.ts src/test-dispatch-ops.ts src/test-dispatch-close-po.ts src/test-po-close.ts`
Expected: all PASS. (If one of the Challan fields in the new test fails validation, copy the field set from `test-demand-dashboard.ts`'s `dispatched()` helper.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchOps.ts backend/src/test-dispatched-by-po.ts
git commit -m "refactor(dispatch): batched dispatchedByPo; dispatchedToPo delegates"
```

### Task 2: Planner models

**Files:**
- Create: `backend/src/models/PlannerProduct.ts`, `backend/src/models/PlanCell.ts`
- Test: covered by Tasks 4–7, which write through these models. This task ends with the `tsc` check below.

**Interfaces:**
- Produces: default-exported Mongoose models `PlannerProduct`, `PlanCell` with the fields below.

- [ ] **Step 1: Create `PlannerProduct.ts`**

```ts
import mongoose from 'mongoose'

// One row per catalog code (ClientSkuMapping.ourSku) the Task Planner has seen. Created lazily the
// first time a code shows up with open demand (services/plannerDemand.ensurePlannerProducts). Holds the
// display name (the naming table lives in a one-off script, so it is stored, not derived) and the
// remembered "Also needs" ticks, so next week starts with the same optional steps.
const PlannerProductSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  ourSku: { type: String, required: true },
  displayName: { type: String, required: true },
  packSizeGrams: { type: Number, default: null },
  optionalSteps: { type: [{ type: String, enum: ['mixing', 'batch_coding', 'stickering'] }], default: [] },
}, { timestamps: true })

PlannerProductSchema.index({ orgId: 1, ourSku: 1 }, { unique: true })

export default mongoose.model('PlannerProduct', PlannerProductSchema)
```

- [ ] **Step 2: Create `PlanCell.ts`**

```ts
import mongoose from 'mongoose'

// One (product, sub-task, local date) square of the Task Planner grid: planned units, who does it,
// and — once the day has started — what was actually done (null = not entered yet, which is
// different from 0 = nothing done). Standalone by design: never read by jobs, tasks or stock.
// An empty cell (planned 0, nobody, no actual) is deleted rather than stored.
const PlanCellSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  ourSku: { type: String, required: true },
  step: { type: String, enum: ['mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'], required: true },
  date: { type: String, required: true },          // local 'YYYY-MM-DD'
  plannedUnits: { type: Number, default: 0, min: 0 },
  assignees: { type: [String], default: [] },       // Firebase uids (User.firebaseUid)
  doneUnits: { type: Number, default: null, min: 0 },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

PlanCellSchema.index({ orgId: 1, ourSku: 1, step: 1, date: 1 }, { unique: true })
PlanCellSchema.index({ orgId: 1, date: 1 })          // day sheet

export default mongoose.model('PlanCell', PlanCellSchema)
```

- [ ] **Step 3: DEFERRED (Decision 2) — do not create `PlannerView.ts`.** Kept here for when Needs Attention returns.

```ts
import mongoose from 'mongoose'

// Per-user "what the order book looked like when I last acknowledged it", for the Needs Attention
// "Order changes since last plan" group. `seen` is a snapshot, not just a timestamp: nothing else in
// the app records that a Sales Order's dispatch date moved, so a diff needs the old value.
// key = `${PoDraft._id}|${ourSku}`; units = ordered units of that product on that SO.
const SeenSchema = new mongoose.Schema({
  key: { type: String, required: true },
  units: { type: Number, required: true },
  target: { type: String, default: null },
}, { _id: false })

const PlannerViewSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  userId: { type: String, required: true },
  lastOpenedAt: { type: Date, default: Date.now },
  seen: { type: [SeenSchema], default: [] },
}, { timestamps: true })

PlannerViewSchema.index({ orgId: 1, userId: 1 }, { unique: true })

export default mongoose.model('PlannerView', PlannerViewSchema)
```

- [ ] **Step 4: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/PlannerProduct.ts backend/src/models/PlanCell.ts
git commit -m "feat(planner): PlannerProduct, PlanCell models"
```

### Task 3: Pure planner maths

**Files:**
- Create: `backend/src/services/plannerMath.ts`
- Test: `backend/src/test-planner-math.ts`

**Interfaces:**
- Produces:
  - `STEPS`, `type Step`, `OPTIONAL_STEPS: readonly Step[]`, `ALWAYS_STEPS: readonly Step[]`, `STEP_LABEL: Record<Step,string>`
  - `isStep(s: unknown): s is Step`, `isOptionalStep(s: unknown): s is Step`, `isDateKey(s: unknown): s is string`
  - `windowDates(start: string, n?: number): string[]`, `fmtDay(key: string): string` (e.g. `'Fri 16'`), `daysBetween(from: string, to: string): number`
  - `interface CellLite { date: string; plannedUnits: number; doneUnits: number | null }`
  - `interface Target { key: string; date: string | null; units: number }`
  - `interface Credit { from: string | null; alreadyDispatched: number }`
  - `interface TargetCheck { key: string; date: string; need: number; covered: number; short: number }`
  - `stepCoverage(step: Step, targets: Target[], cells: CellLite[], today: string, credit: Credit): TargetCheck[]`
  - `behindUnits(cells: CellLite[], today: string): number`, `missingActuals(cells: CellLite[], today: string): CellLite[]`

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-math.ts
import { test, expect } from 'vitest'
import { stepCoverage, behindUnits, missingActuals, isDateKey, windowDates, fmtDay, isOptionalStep, daysBetween } from './services/plannerMath'

const T = '2026-10-15'
const cell = (date: string, plannedUnits: number, doneUnits: number | null = null) => ({ date, plannedUnits, doneUnits })
const noCredit = { from: null, alreadyDispatched: 0 }

test('cumulative coverage in target order, plan from today on', () => {
  const targets = [{ key: 'b', date: '2026-10-18', units: 400 }, { key: 'a', date: '2026-10-16', units: 200 }]
  const r = stepCoverage('filling_casing', targets, [cell('2026-10-15', 300), cell('2026-10-17', 200)], T, noCredit)
  expect(r).toEqual([
    { key: 'a', date: '2026-10-16', need: 200, covered: 300, short: 0 },
    { key: 'b', date: '2026-10-18', need: 600, covered: 500, short: 100 },
  ])
})

test('past days count the actual once entered, the plan otherwise; credit nets already-dispatched', () => {
  const targets = [{ key: 'a', date: '2026-10-17', units: 300 }]
  const cells = [cell('2026-10-13', 200, 150), cell('2026-10-14', 100), cell('2026-10-16', 100)]
  // past = 150 + 100 = 250, minus 50 dispatched = 200; + 100 ahead = 300
  expect(stepCoverage('stickering', targets, cells, T, { from: '2026-10-01', alreadyDispatched: 50 })[0].short).toBe(0)
  // a past cell before the credit window is ignored
  expect(stepCoverage('stickering', targets, cells, T, { from: '2026-10-14', alreadyDispatched: 0 })[0].covered).toBe(200)
})

test('dispatch never counts past days, so a passed target with remaining is short', () => {
  const r = stepCoverage('dispatch', [{ key: 'a', date: '2026-10-14', units: 160 }], [cell('2026-10-14', 160, 160)], T, noCredit)
  expect(r[0].short).toBe(160)
})

test('undated targets are not checked', () => {
  expect(stepCoverage('dispatch', [{ key: 'a', date: null, units: 10 }], [], T, noCredit)).toEqual([])
})

test('behind and missing actuals look only at past days', () => {
  const cells = [cell('2026-10-13', 200, 150), cell('2026-10-14', 100), cell('2026-10-14', 0), cell('2026-10-15', 50, 0)]
  expect(behindUnits(cells, T)).toBe(50)
  expect(missingActuals(cells, T)).toEqual([cell('2026-10-14', 100)])
})

test('date keys and helpers', () => {
  expect(isDateKey('2026-10-15')).toBe(true)
  expect(isDateKey('2026-02-30')).toBe(false)
  expect(isDateKey('15-10-2026')).toBe(false)
  expect(isDateKey(20261015)).toBe(false)
  expect(windowDates('2026-10-30')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'])
  expect(fmtDay('2026-10-16')).toBe('Fri 16')
  expect(daysBetween('2026-10-26', '2026-11-02')).toBe(7)
  expect(daysBetween('2026-10-15', '2026-10-08')).toBe(-7)
  expect(isOptionalStep('mixing')).toBe(true)
  expect(isOptionalStep('dispatch')).toBe(false)
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-math.ts`
Expected: FAIL, cannot resolve `./services/plannerMath`.

- [ ] **Step 3: Implement**

```ts
// backend/src/services/plannerMath.ts
import { shiftDate } from './attendanceCalendar'

// Pure arithmetic for the Task Planner. No I/O — everything here is unit-tested directly.

export const STEPS = ['mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: readonly Step[] = ['mixing', 'batch_coding', 'stickering']
export const ALWAYS_STEPS: readonly Step[] = ['filling_casing', 'dispatch']
export const STEP_LABEL: Record<Step, string> = {
  mixing: 'Mixing', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

export const isStep = (s: unknown): s is Step => typeof s === 'string' && (STEPS as readonly string[]).includes(s)
export const isOptionalStep = (s: unknown): s is Step => typeof s === 'string' && (OPTIONAL_STEPS as readonly string[]).includes(s)
export const isDateKey = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s

export const windowDates = (start: string, n = 7): string[] => Array.from({ length: n }, (_, i) => shiftDate(start, i))
export const fmtDay = (key: string): string =>
  new Date(`${key}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).replace(',', '')
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)

export interface CellLite { date: string; plannedUnits: number; doneUnits: number | null }
export interface Target { key: string; date: string | null; units: number }
export interface Credit { from: string | null; alreadyDispatched: number }
export interface TargetCheck { key: string; date: string; need: number; covered: number; short: number }

// Shortfall for one step against each dated target, walked in date order with CUMULATIVE demand.
// Targets carry REMAINING units (ordered − dispatched), so:
//   - dispatch counts only the plan from today on; past dispatches are already netted out via Challans;
//   - other steps also credit past work (actual once entered, else the plan) done since the earliest
//     open SO arrived, less what has already shipped on those SOs — otherwise units made for a shipped
//     part of an order would be counted against what is still owed.
export function stepCoverage(step: Step, targets: Target[], cells: CellLite[], today: string, credit: Credit): TargetCheck[] {
  const dated = targets
    .filter((t): t is Target & { date: string } => !!t.date)
    .sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key))
  let need = 0
  return dated.map(t => {
    need += t.units
    let past = 0, ahead = 0
    for (const c of cells) {
      if (c.date > t.date) continue
      if (c.date >= today) ahead += c.plannedUnits
      else if (step !== 'dispatch' && (!credit.from || c.date >= credit.from)) past += c.doneUnits ?? c.plannedUnits
    }
    const covered = Math.max(0, past - credit.alreadyDispatched) + ahead
    return { key: t.key, date: t.date, need, covered, short: Math.max(0, need - covered) }
  })
}

/** Units planned on earlier days that the entered actual says were not done. */
export const behindUnits = (cells: CellLite[], today: string): number =>
  cells.reduce((a, c) => a + (c.date < today && c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : 0), 0)

/** Past cells with a plan but no actual entered yet. */
export const missingActuals = (cells: CellLite[], today: string): CellLite[] =>
  cells.filter(c => c.date < today && c.plannedUnits > 0 && c.doneUnits == null)
```

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd backend && npx vitest run src/test-planner-math.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/plannerMath.ts backend/src/test-planner-math.ts
git commit -m "feat(planner): pure coverage / behind / date-key maths"
```

### Task 4: Open-SO demand per catalog code

**Files:**
- Create: `backend/src/services/plannerDemand.ts`
- Test: `backend/src/test-planner-demand.ts`

**Interfaces:**
- Consumes: `dispatchedByPo`, `poKey` (Task 1); `memberPosFromDraft` (`services/poCloseout.ts`, needs a non-lean doc); `orderedLinesForPo` (`services/poDispatchDetail.ts`); `localDateKey` (`services/attendance.ts`); `soCode` (`services/productionProgress.ts`); `shortNameMap` (`services/clientShortNames.ts`); `PlannerProduct` (Task 2).
- Produces:
  - `OPEN_SO_STATUSES = ['review','created']`
  - `interface SoDemand { key: string /* PoDraft _id */; brand: string; soCode: string; target: string | null; receivedOn: string; orderedUnits: number; dispatchedUnits: number; remainingUnits: number }`
  - `interface ProductDemand { ourSku: string /* or 'unmapped:<gstin>:<clientSku>' */; inCatalog: boolean; labels: string[]; packSizeGrams: number | null; sos: SoDemand[] }`
  - `openDemand(orgId: string, tz: string): Promise<ProductDemand[]>` (SO entries with remaining 0 removed; rows with no SO removed)
  - `mostCommon<T extends string | number>(xs: (T | null | undefined)[]): T | null`
  - `ensurePlannerProducts(orgId: string, rows: ProductDemand[]): Promise<any[]>` (lean `PlannerProduct` docs for every in-catalog row)

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-demand.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import { openDemand, ensurePlannerProducts, mostCommon } from './services/plannerDemand'

const ORG = 'planner-demand'
const TZ = 'Asia/Kolkata'
const map = (clientGstin: string, clientSku: string, ourSku: string | null, productLabel = 'Sharbati Atta 1kg') =>
  ClientSkuMapping.create({ orgId: ORG, clientGstin, clientSku, ourSku, productLabel, packSizeGrams: 1000, status: 'confirmed' })
const draft = (extra: Record<string, any>) =>
  PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G-BLR', status: 'review', createdBy: 'seed', ...extra })

test('multi-member run: two GSTINs on one ourSku → one row, one SO, remaining summed', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-SHARBATI-1KG'); await map('G-HYD', 'S9', 'MS-SHARBATI-1KG')
  const d = await draft({
    poNumber: 'PO-1', dispatchTargetDate: new Date('2026-10-16T07:30:00Z'),
    sourcePos: [
      { poNumber: 'PO-1', clientGstin: 'G-BLR', lines: [{ clientSku: 'S1', qty: 100 }] },
      { poNumber: 'PO-2', clientGstin: 'G-HYD', lines: [{ clientSku: 'S9', qty: 50 }] },
    ],
    lines: [{ clientSku: 'S1', qty: 100, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }, { clientSku: 'S9', qty: 50, productLabel: 'Sharbati 1kg', packSizeGrams: 1000 }],
  })
  await Challan.create({ orgId: ORG, clientGstin: 'G-BLR', poNumbers: ['PO-1'], status: 'dispatched', gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(),
    lines: [{ clientSku: 'S1', dispatchedUnits: 30, unitSellPrice: 1, gstRate: 5 }] })

  const rows = await openDemand(ORG, TZ)
  expect(rows).toHaveLength(1)
  expect(rows[0].ourSku).toBe('MS-SHARBATI-1KG')
  expect(rows[0].inCatalog).toBe(true)
  expect(rows[0].packSizeGrams).toBe(1000)
  expect(rows[0].sos).toHaveLength(1)
  expect(rows[0].sos[0]).toMatchObject({ key: String(d._id), brand: 'Blinkit', target: '2026-10-16', orderedUnits: 150, dispatchedUnits: 30, remainingUnits: 120 })
})

test('unmapped SKU → its own not-in-catalog row', async () => {
  await connectDB()
  await map('G-BLR', 'S2', null)
  await draft({ poNumber: 'PO-3', dispatchTargetDate: new Date('2026-10-17T07:30:00Z'), lines: [{ clientSku: 'S2', qty: 20, productLabel: 'Ragi 500g' }] })
  const rows = await openDemand(ORG, TZ)
  expect(rows.map(r => [r.ourSku, r.inCatalog])).toEqual([['unmapped:G-BLR:S2', false]])
})

test('buffering / completed excluded; fully dispatched lines drop out', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-A')
  await draft({ poNumber: 'PO-B', status: 'buffering', lines: [{ clientSku: 'S1', qty: 5 }] })
  await draft({ poNumber: 'PO-C', status: 'completed', lines: [{ clientSku: 'S1', qty: 5 }] })
  await draft({ poNumber: 'PO-D', status: 'created', lines: [{ clientSku: 'S1', qty: 5 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G-BLR', poNumbers: ['PO-D'], status: 'dispatched', gstMode: 'intra', createdBy: 'seed', dispatchedAt: new Date(),
    lines: [{ clientSku: 'S1', dispatchedUnits: 5, unitSellPrice: 1, gstRate: 5 }] })
  expect(await openDemand(ORG, TZ)).toEqual([])
})

test('undated SO and IST date keys', async () => {
  await connectDB()
  await map('G-BLR', 'S1', 'MS-A')
  await draft({ poNumber: 'PO-U', lines: [{ clientSku: 'S1', qty: 5 }] })                                                // no date
  await draft({ poNumber: 'PO-L', dispatchTargetDate: new Date('2026-10-15T18:30:00Z'), lines: [{ clientSku: 'S1', qty: 5 }] }) // = 00:00 IST 16th
  const sos = (await openDemand(ORG, TZ))[0].sos
  const byPo = (t: string | null) => sos.find(s => s.target === t)
  expect(byPo(null)?.soCode).toBe('—')
  expect(byPo('2026-10-16')).toBeTruthy()
})

test('ensurePlannerProducts creates lazily with the most common label and never overwrites', async () => {
  await connectDB()
  await map('G1', 'A', 'MS-X', 'Sharbati Atta 1kg'); await map('G2', 'B', 'MS-X', 'Sharbati Atta 1kg'); await map('G3', 'C', 'MS-X', 'Sharbati 1kg')
  const rows = [{ ourSku: 'MS-X', inCatalog: true, labels: [], packSizeGrams: 1000, sos: [] }, { ourSku: 'unmapped:G:Z', inCatalog: false, labels: [], packSizeGrams: null, sos: [] }]
  const first = await ensurePlannerProducts(ORG, rows)
  expect(first.map((p: any) => [p.ourSku, p.displayName, p.packSizeGrams])).toEqual([['MS-X', 'Sharbati Atta 1kg', 1000]])
  await PlannerProduct.updateOne({ orgId: ORG, ourSku: 'MS-X' }, { displayName: 'Edited', optionalSteps: ['mixing'] })
  const again = await ensurePlannerProducts(ORG, rows)
  expect(again[0]).toMatchObject({ displayName: 'Edited', optionalSteps: ['mixing'] })
  expect(mostCommon([null, 'b', 'a', 'b'])).toBe('b')
  expect(mostCommon([])).toBeNull()
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-demand.ts`
Expected: FAIL, cannot resolve `./services/plannerDemand`.

- [ ] **Step 3: Implement**

```ts
// backend/src/services/plannerDemand.ts
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import PlannerProduct from '../models/PlannerProduct'
import { dispatchedByPo, poKey } from './dispatchOps'
import { memberPosFromDraft } from './poCloseout'
import { orderedLinesForPo } from './poDispatchDetail'
import { localDateKey } from './attendance'
import { soCode } from './productionProgress'
import { shortNameMap } from './clientShortNames'

// What the Task Planner has to plan for: every open Sales Order line, grouped by our catalog code.
// Open = review|created (same as the Demand Dashboard). NOT only 'created' — "Create" just builds
// production jobs, which the planner ignores, and most orders stay in review. 'buffering' is a 60-min
// inbound hold, excluded until it settles.
export const OPEN_SO_STATUSES = ['review', 'created']

export interface SoDemand {
  key: string            // PoDraft _id — one chip per Sales Order (run), however many member POs it has
  brand: string
  soCode: string
  target: string | null  // local YYYY-MM-DD of dispatchTargetDate; null = undated
  receivedOn: string     // local date the SO was created — start of the past-work credit window
  orderedUnits: number
  dispatchedUnits: number
  remainingUnits: number
}
export interface ProductDemand {
  ourSku: string         // catalog code, or 'unmapped:<gstin>:<clientSku>' when the mapping has none
  inCatalog: boolean
  labels: string[]
  packSizeGrams: number | null
  sos: SoDemand[]
}

export async function openDemand(orgId: string, tz: string): Promise<ProductDemand[]> {
  const drafts = await PoDraft.find({ orgId, status: { $in: OPEN_SO_STATUSES } })
  if (!drafts.length) return []
  const members = drafts.flatMap(d => memberPosFromDraft(d).map(m => ({ draft: d, poNumber: m.poNumber, clientGstin: m.clientGstin })))
  const skus = new Set<string>()
  const withLines = members.map(m => {
    const ordered = orderedLinesForPo(m.draft, m.poNumber)
    for (const s of ordered.keys()) skus.add(s)
    return { ...m, ordered }
  })
  const [dispatched, mappings, shortNames] = await Promise.all([
    dispatchedByPo(orgId, members.map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin }))),
    ClientSkuMapping.find({ orgId, clientSku: { $in: [...skus] } }).select('clientGstin clientSku ourSku').lean(),
    shortNameMap(orgId),
  ])
  const ourSkuOf = new Map(mappings.map(m => [`${m.clientGstin}|${m.clientSku}`, (m.ourSku as string | null) || null]))

  const rows = new Map<string, ProductDemand>()
  for (const m of withLines) {
    const d = m.draft
    const draftId = String(d._id)
    const runGstin = String(d.get('clientGstin') ?? m.clientGstin)
    const clientName = String(d.get('clientName') ?? '')
    const due = d.get('dispatchTargetDate') as Date | null | undefined
    const sent = dispatched.get(poKey(m.poNumber, m.clientGstin))
    for (const [sku, o] of m.ordered) {
      const our = ourSkuOf.get(`${m.clientGstin}|${sku}`) ?? ourSkuOf.get(`${runGstin}|${sku}`) ?? null
      const rowKey = our ?? `unmapped:${m.clientGstin}:${sku}`
      const row = rows.get(rowKey) ?? { ourSku: rowKey, inCatalog: !!our, labels: [], packSizeGrams: null, sos: [] }
      rows.set(rowKey, row)
      if (o.productLabel) row.labels.push(o.productLabel)
      row.packSizeGrams ??= o.packSizeGrams ?? null
      let so = row.sos.find(s => s.key === draftId)
      if (!so) {
        so = {
          key: draftId,
          brand: shortNames.get(runGstin) || clientName || runGstin,
          soCode: due ? soCode(clientName, new Date(due)) : '—',
          target: due ? localDateKey(new Date(due), tz) : null,
          receivedOn: localDateKey(new Date(d.get('createdAt') as Date), tz),
          orderedUnits: 0, dispatchedUnits: 0, remainingUnits: 0,
        }
        row.sos.push(so)
      }
      const out = Math.min(sent?.get(sku) ?? 0, o.qty)   // an over-shipment must not inflate the credit
      so.orderedUnits += o.qty
      so.dispatchedUnits += out
      so.remainingUnits += o.qty - out
    }
  }
  return [...rows.values()]
    .map(r => ({ ...r, sos: r.sos.filter(s => s.remainingUnits > 0) }))
    .filter(r => r.sos.length > 0)
}

export function mostCommon<T extends string | number>(xs: (T | null | undefined)[]): T | null {
  const n = new Map<T, number>()
  for (const x of xs) if (x != null && x !== '') n.set(x, (n.get(x) ?? 0) + 1)
  return [...n.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))[0]?.[0] ?? null
}

// Lazily create a PlannerProduct the first time a catalog code shows up with demand. $setOnInsert only:
// a display name someone corrected, or remembered ticks, are never overwritten.
export async function ensurePlannerProducts(orgId: string, rows: ProductDemand[]) {
  const skus = rows.filter(r => r.inCatalog).map(r => r.ourSku)
  if (!skus.length) return []
  const have = new Set((await PlannerProduct.find({ orgId, ourSku: { $in: skus } }).select('ourSku').lean()).map(p => p.ourSku as string))
  const missing = skus.filter(s => !have.has(s))
  if (missing.length) {
    const maps = await ClientSkuMapping.find({ orgId, ourSku: { $in: missing } }).select('ourSku productLabel packSizeGrams').lean()
    await PlannerProduct.bulkWrite(missing.map(s => {
      const mine = maps.filter(m => m.ourSku === s)
      return {
        updateOne: {
          filter: { orgId, ourSku: s },
          update: { $setOnInsert: {
            displayName: mostCommon(mine.map(m => m.productLabel as string)) ?? s,
            packSizeGrams: mostCommon(mine.map(m => m.packSizeGrams as number | null)) ?? null,
            optionalSteps: [],
          } },
          upsert: true,
        },
      }
    }))
  }
  return PlannerProduct.find({ orgId, ourSku: { $in: skus } }).sort({ ourSku: 1 }).lean()
}
```

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd backend && npx vitest run src/test-planner-demand.ts`
Expected: PASS (5 tests). If a `PoDraft` / `ClientSkuMapping` create fails validation, add the missing required field to the test helper rather than loosening the schema.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/plannerDemand.ts backend/src/test-planner-demand.ts
git commit -m "feat(planner): open-SO demand grouped by catalog code"
```

### Task 5: DEFERRED (Decision 2) — Needs Attention groups and order-change diff (pure)

> **Do not build in this round.** Kept as the design for when the strip returns. Task 6 no longer consumes it.

**Files:**
- Create: `backend/src/services/plannerAttention.ts`
- Test: `backend/src/test-planner-attention.ts`

**Interfaces:**
- Consumes: `STEP_LABEL`, `fmtDay`, `missingActuals`, `Step`, `CellLite` (Task 3); `shiftDate` (`services/attendanceCalendar.ts`).
- Produces:
  - `type Sev = 'bad'|'warn'|'info'`, `type AttentionKey = 'over'|'miss'|'unpl'|'staff'|'chg'`
  - `interface AttentionItem { text: string; ourSku: string | null; sev?: Sev; kind?: string; seenKey?: string }`
  - `interface AttentionGroup { key: AttentionKey; sev: Sev; title: string; items: AttentionItem[] }`
  - `interface AttnCell extends CellLite { assignees: string[] }`
  - `interface AttnRow { ourSku: string; displayName: string; inCatalog: boolean; requiredUnits: number; sos: { brand: string; units: number; target: string | null }[]; activeSteps: { step: Step; cells: AttnCell[] }[] }`
  - `interface SnapEntry { key: string; units: number; target: string | null }` (key = `${draftId}|${ourSku}`)
  - `interface SnapInfo { ourSku: string; brand: string; soCode: string; name: string }`
  - `diffChanges(current: SnapEntry[], seen: SnapEntry[], info: Map<string, SnapInfo>): AttentionItem[]`
  - `computeAttention(input: { today: string; rows: AttnRow[]; people: { userId: string; name: string }[]; absent: Set<string>; present: Set<string>; changes: AttentionItem[] }): AttentionGroup[]` (fixed order over → miss → unpl → staff → chg, empty groups dropped)

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-attention.ts
import { test, expect } from 'vitest'
import { computeAttention, diffChanges, type AttnRow } from './services/plannerAttention'

const T = '2026-10-15'
const people = [{ userId: 'u1', name: 'Ramesh' }, { userId: 'u2', name: 'Sunita' }, { userId: 'u3', name: 'Imran' }]
const row = (over: Partial<AttnRow>): AttnRow => ({
  ourSku: 'MS-A', displayName: 'Sharbati Atta 1kg', inCatalog: true, requiredUnits: 100,
  sos: [{ brand: 'Blinkit', units: 100, target: '2026-10-20' }], activeSteps: [], ...over,
})
const run = (rows: AttnRow[], extra: Partial<Parameters<typeof computeAttention>[0]> = {}) =>
  computeAttention({ today: T, rows, people, absent: new Set(), present: new Set(), changes: [], ...extra })
const group = (gs: ReturnType<typeof run>, k: string) => gs.find(g => g.key === k)

test('overdue: every SO whose target passed', () => {
  const g = group(run([row({ sos: [{ brand: 'Blinkit', units: 160, target: '2026-10-14' }, { brand: 'FirstClub', units: 50, target: null }] })]), 'over')!
  expect(g.sev).toBe('bad')
  expect(g.items).toEqual([{ ourSku: 'MS-A', text: 'Blinkit Sharbati Atta 1kg · was due Wed 14 · 160 not dispatched' }])
})

test('actual counts not entered: past planned cells with done null', () => {
  const g = group(run([row({ activeSteps: [{ step: 'filling_casing', cells: [{ date: '2026-10-14', plannedUnits: 200, doneUnits: null, assignees: [] }, { date: '2026-10-13', plannedUnits: 200, doneUnits: 150, assignees: [] }] }] })]), 'miss')!
  expect(g.items.map(i => i.text)).toEqual(['Sharbati Atta 1kg · filling/casing · Wed 14 (planned 200)'])
})

test('due in 3 days with nothing planned from today on; not-in-catalog rows included', () => {
  const soon = row({ sos: [{ brand: 'Blinkit', units: 100, target: '2026-10-17' }], activeSteps: [{ step: 'dispatch', cells: [{ date: '2026-10-14', plannedUnits: 50, doneUnits: 50, assignees: [] }] }] })
  const planned = row({ ourSku: 'MS-B', displayName: 'B', sos: [{ brand: 'X', units: 1, target: '2026-10-16' }], activeSteps: [{ step: 'dispatch', cells: [{ date: '2026-10-16', plannedUnits: 1, doneUnits: null, assignees: [] }] }] })
  const later = row({ ourSku: 'MS-C', displayName: 'C', sos: [{ brand: 'X', units: 1, target: '2026-10-18' }] })
  const unmapped = row({ ourSku: 'unmapped:G:S', displayName: 'Ragi', inCatalog: false, sos: [{ brand: 'X', units: 5, target: T }] })
  expect(group(run([soon, planned, later, unmapped]), 'unpl')!.items.map(i => i.ourSku)).toEqual(['MS-A', 'unmapped:G:S'])
})

test("today's staffing: absent-but-assigned, overloaded, idle-present", () => {
  const cells = (who: string[]) => [{ date: T, plannedUnits: 10, doneUnits: null, assignees: who }]
  const r = row({ activeSteps: [{ step: 'mixing', cells: cells(['u1', 'u2']) }, { step: 'stickering', cells: cells(['u2']) }, { step: 'dispatch', cells: cells(['u2']) }] })
  const g = group(run([r], { absent: new Set(['u1']), present: new Set(['u2', 'u3']) }), 'staff')!
  expect(g.items).toEqual([
    { ourSku: 'MS-A', sev: 'bad', text: 'Ramesh is absent today but assigned mixing · Sharbati Atta 1kg' },
    { ourSku: null, sev: 'warn', text: 'Sunita has 3 tasks today' },
    { ourSku: null, sev: 'info', text: '1 present with nothing assigned today: Imran' },
  ])
})

test('nothing to report → no groups', () => {
  expect(run([row({})])).toEqual([])
})

test('diffChanges: new order, qty change, date move; unchanged and vanished entries ignored', () => {
  const info = new Map([
    ['d1|MS-A', { ourSku: 'MS-A', brand: 'Blinkit', soCode: 'BLJ16', name: 'Sharbati Atta 1kg' }],
    ['d2|MS-A', { ourSku: 'MS-A', brand: 'FirstClub', soCode: 'FIJ18', name: 'Sharbati Atta 1kg' }],
    ['d3|MS-A', { ourSku: 'MS-A', brand: 'NOICE', soCode: 'NOJ19', name: 'Sharbati Atta 1kg' }],
    ['d4|MS-A', { ourSku: 'MS-A', brand: 'Zepto', soCode: 'ZEJ20', name: 'Sharbati Atta 1kg' }],
  ])
  const current = [
    { key: 'd1|MS-A', units: 60, target: '2026-10-16' },
    { key: 'd2|MS-A', units: 200, target: '2026-10-18' },
    { key: 'd3|MS-A', units: 90, target: '2026-10-19' },
    { key: 'd4|MS-A', units: 10, target: '2026-10-20' },
  ]
  const seen = [
    { key: 'd2|MS-A', units: 150, target: '2026-10-18' },
    { key: 'd3|MS-A', units: 90, target: '2026-10-20' },
    { key: 'd4|MS-A', units: 10, target: '2026-10-20' },
    { key: 'gone|MS-A', units: 1, target: null },
  ]
  expect(diffChanges(current, seen, info)).toEqual([
    { kind: 'New order', seenKey: 'd1|MS-A', ourSku: 'MS-A', text: 'Blinkit BLJ16 · Sharbati Atta 1kg · 60 units · due Fri 16' },
    { kind: 'Qty changed', seenKey: 'd2|MS-A', ourSku: 'MS-A', text: 'FirstClub FIJ18 · Sharbati Atta 1kg · 150 → 200 units' },
    { kind: 'Date moved', seenKey: 'd3|MS-A', ourSku: 'MS-A', text: 'NOICE NOJ19 · Sharbati Atta 1kg · due Mon 19 (was Tue 20)' },
  ])
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-attention.ts`
Expected: FAIL, cannot resolve `./services/plannerAttention`.

- [ ] **Step 3: Implement**

```ts
// backend/src/services/plannerAttention.ts
import { STEP_LABEL, fmtDay, missingActuals, type Step, type CellLite } from './plannerMath'
import { shiftDate } from './attendanceCalendar'

// The Needs Attention strip. Every line is computed from the plan, attendance and Sales Orders —
// nothing generated. Pure: plannerBoard gathers the inputs.
// Removed by decision (spec): "will miss a dispatch target", "behind from earlier days".

export type Sev = 'bad' | 'warn' | 'info'
export type AttentionKey = 'over' | 'miss' | 'unpl' | 'staff' | 'chg'
export interface AttentionItem { text: string; ourSku: string | null; sev?: Sev; kind?: string; seenKey?: string }
export interface AttentionGroup { key: AttentionKey; sev: Sev; title: string; items: AttentionItem[] }
export interface AttnCell extends CellLite { assignees: string[] }
export interface AttnRow {
  ourSku: string; displayName: string; inCatalog: boolean; requiredUnits: number
  sos: { brand: string; units: number; target: string | null }[]
  activeSteps: { step: Step; cells: AttnCell[] }[]
}
export interface SnapEntry { key: string; units: number; target: string | null }
export interface SnapInfo { ourSku: string; brand: string; soCode: string; name: string }

const lower = (s: Step) => STEP_LABEL[s].toLowerCase()
const busy = (c: AttnCell) => c.plannedUnits > 0 || c.assignees.length > 0

export function diffChanges(current: SnapEntry[], seen: SnapEntry[], info: Map<string, SnapInfo>): AttentionItem[] {
  const before = new Map(seen.map(s => [s.key, s]))
  const out: AttentionItem[] = []
  for (const c of current) {
    const i = info.get(c.key)
    if (!i) continue
    const head = `${i.brand} ${i.soCode} · ${i.name}`
    const b = before.get(c.key)
    const base = { seenKey: c.key, ourSku: i.ourSku }
    if (!b) out.push({ kind: 'New order', ...base, text: `${head} · ${c.units} units · due ${c.target ? fmtDay(c.target) : 'no date'}` })
    else if (b.units !== c.units) out.push({ kind: 'Qty changed', ...base, text: `${head} · ${b.units} → ${c.units} units` })
    else if (b.target !== c.target) out.push({ kind: 'Date moved', ...base, text: `${head} · due ${c.target ? fmtDay(c.target) : 'no date'} (was ${b.target ? fmtDay(b.target) : 'no date'})` })
  }
  return out
}

export function computeAttention(input: {
  today: string; rows: AttnRow[]; people: { userId: string; name: string }[]
  absent: Set<string>; present: Set<string>; changes: AttentionItem[]
}): AttentionGroup[] {
  const { today, rows, people, absent, present, changes } = input
  const soonBy = shiftDate(today, 2)
  const overdue: AttentionItem[] = [], missing: AttentionItem[] = [], unplanned: AttentionItem[] = []

  for (const r of rows) {
    for (const so of r.sos) {
      if (so.target && so.target < today) overdue.push({ ourSku: r.ourSku, text: `${so.brand} ${r.displayName} · was due ${fmtDay(so.target)} · ${so.units} not dispatched` })
    }
    for (const s of r.activeSteps) {
      for (const c of missingActuals(s.cells, today)) missing.push({ ourSku: r.ourSku, text: `${r.displayName} · ${lower(s.step)} · ${fmtDay(c.date)} (planned ${c.plannedUnits})` })
    }
    const first = r.sos.map(s => s.target).filter((t): t is string => !!t && t >= today).sort()[0]
    const anyAhead = r.activeSteps.some(s => s.cells.some(c => c.date >= today && c.plannedUnits > 0))
    if (first && first <= soonBy && !anyAhead) unplanned.push({ ourSku: r.ourSku, text: `${r.displayName} · ${r.requiredUnits} units · first due ${fmtDay(first)}` })
  }

  const nameOf = new Map(people.map(p => [p.userId, p.name]))
  const load = new Map<string, number>()
  const staff: AttentionItem[] = []
  for (const r of rows) for (const s of r.activeSteps) for (const c of s.cells) {
    if (c.date !== today || !busy(c)) continue
    for (const u of c.assignees) {
      load.set(u, (load.get(u) ?? 0) + 1)
      if (absent.has(u)) staff.push({ ourSku: r.ourSku, sev: 'bad', text: `${nameOf.get(u) ?? 'Someone'} is absent today but assigned ${lower(s.step)} · ${r.displayName}` })
    }
  }
  for (const p of people) {
    const n = load.get(p.userId) ?? 0
    if (n >= 3) staff.push({ ourSku: null, sev: 'warn', text: `${p.name} has ${n} tasks today` })
  }
  const idle = people.filter(p => present.has(p.userId) && !absent.has(p.userId) && !load.get(p.userId)).map(p => p.name)
  if (idle.length) staff.push({ ourSku: null, sev: 'info', text: `${idle.length} present with nothing assigned today: ${idle.slice(0, 6).join(', ')}${idle.length > 6 ? ` +${idle.length - 6}` : ''}` })

  const groups: AttentionGroup[] = [
    { key: 'over', sev: 'bad', title: 'Overdue', items: overdue },
    { key: 'miss', sev: 'warn', title: 'Actual counts not entered', items: missing },
    { key: 'unpl', sev: 'warn', title: 'Due in 3 days, nothing planned', items: unplanned },
    { key: 'staff', sev: 'info', title: 'Today’s staffing', items: staff },
    { key: 'chg', sev: 'info', title: 'Order changes since last plan', items: changes },
  ]
  return groups.filter(g => g.items.length > 0)
}
```

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd backend && npx vitest run src/test-planner-attention.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/plannerAttention.ts backend/src/test-planner-attention.ts
git commit -m "feat(planner): Needs Attention groups + order-change diff"
```

### Task 6: Board assembly: GET payload, roster, day sheet

**Files:**
- Create: `backend/src/services/plannerBoard.ts`
- Test: `backend/src/test-planner-board.ts`

**Interfaces:**
- Consumes: Tasks 2–4; `attendanceSettings`, `localDateKey` (`services/attendance.ts`); `enrolledWorkers`, `employedOn`, `shiftDate` (`services/attendanceCalendar.ts`); `User`.
- Produces (the API's response shapes; the frontend `types.ts` in Task 9 mirrors these exactly):
  - `interface Person { userId: string; name: string }`
  - `interface CellDto { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }`
  - `interface StepDto { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: CellDto[] }` (all 5 steps, in `STEPS` order; `cells` = window dates only)
  - `interface SoChipDto { key: string; brand: string; soCode: string; units: number; target: string | null; missed: boolean }`
  - `interface PlannerRowDto { ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null; requiredUnits: number; requiredKg: number | null; sos: SoChipDto[]; steps: StepDto[]; shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean }`
  - `interface PlannerResponse { today: string; start: string; dates: string[]; people: Person[]; products: PlannerRowDto[]; lastWeekHasPlan: boolean }` (`lastWeekHasPlan` = some cell exists in the 7 days before `start`; drives the "Copy last week" banner)
  - `interface DayTask { ourSku: string; displayName: string; step: Step; plannedUnits: number; with: string[] }`
  - `interface DaySheetPerson { userId: string; name: string; tasks: DayTask[] }`
  - `plannerToday(orgId: string, now?: Date): Promise<{ tz: string; today: string }>`
  - `plannerRoster(orgId: string, dates: string[]): Promise<Person[]>` (enrolled workers employed on ANY of `dates`, sorted by name)
  - `buildPlanner(orgId: string, start?: string, now?: Date): Promise<PlannerResponse>`
  - `buildDaySheet(orgId: string, date: string, onlyUid?: string): Promise<{ date: string; people: DaySheetPerson[] }>`

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-board.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import { makeUser } from './test/http'
import { buildPlanner, buildDaySheet, plannerToday } from './services/plannerBoard'

const ORG = 'planner-board'
const NOW = new Date('2026-10-15T06:00:00Z')   // 11:30 IST, Thu 15 Oct

async function worker(name: string) {
  const u = await makeUser(ORG, { displayName: name, joinedOn: new Date('2026-01-01') })
  // Copy any further required WorkerWage fields from test-employee-master.ts if this create fails validation.
  await WorkerWage.create({ orgId: ORG, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
  return String(u.get('firebaseUid'))
}
async function seed() {
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, status: 'confirmed' })
  await PoDraft.create({ orgId: ORG, clientName: 'Blinkit', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-1',
    dispatchTargetDate: new Date('2026-10-16T07:30:00Z'), lines: [{ clientSku: 'S1', qty: 100, productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000 }] })
  const ramesh = await worker('Ramesh'); const sunita = await worker('Sunita')
  return { ramesh, sunita }
}

test('builds rows with coverage, kg, people', async () => {
  const { ramesh } = await seed()
  const r1 = await buildPlanner(ORG, undefined, NOW)
  expect(r1.today).toBe('2026-10-15')
  expect(r1.dates).toHaveLength(7)
  expect(r1.people.map(p => p.name)).toEqual(['Ramesh', 'Sunita'])
  const p = r1.products[0]
  expect(p).toMatchObject({ ourSku: 'MS-A', displayName: 'Sharbati Atta 1kg', inCatalog: true, requiredUnits: 100, requiredKg: 100, firstTarget: '2026-10-16', lastTarget: '2026-10-16', behind: false })
  expect(p.steps.map(s => [s.step, s.on])).toEqual([['mixing', false], ['batch_coding', false], ['stickering', false], ['filling_casing', true], ['dispatch', true]])
  expect(p.shortSteps).toEqual(['filling_casing', 'dispatch'])

  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 100, assignees: [ramesh], updatedBy: 'mgr' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-16', plannedUnits: 100, assignees: [], updatedBy: 'mgr' })
  await PlannerProduct.updateOne({ orgId: ORG, ourSku: 'MS-A' }, { optionalSteps: ['mixing'] })
  const r2 = await buildPlanner(ORG, undefined, NOW)
  expect(r2.products[0].shortSteps).toEqual(['mixing'])
  expect(r2.products[0].steps[3].cells).toEqual([{ date: '2026-10-15', plannedUnits: 100, doneUnits: null, assignees: [ramesh] }])
  expect(r2.lastWeekHasPlan).toBe(false)
  expect((await buildPlanner(ORG, '2026-10-22', NOW)).lastWeekHasPlan).toBe(true)   // the 15th–16th are "last week" from the 22nd
})

test('now just after IST midnight is the IST date', async () => {
  await connectDB()
  expect((await plannerToday(ORG, new Date('2026-10-15T18:45:00Z'))).today).toBe('2026-10-16')
})

test('day sheet: everyone on the roster, tasks with co-workers; onlyUid narrows', async () => {
  const { ramesh, sunita } = await seed()
  await buildPlanner(ORG, undefined, NOW)   // creates the PlannerProduct (display name)
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'dispatch', date: '2026-10-15', plannedUnits: 40, assignees: [ramesh, sunita], updatedBy: 'mgr' })
  await PlanCell.create({ orgId: ORG, ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 60, assignees: [ramesh], updatedBy: 'mgr' })
  const sheet = await buildDaySheet(ORG, '2026-10-15')
  expect(sheet.people.map(p => [p.name, p.tasks.map(t => `${t.plannedUnits} ${t.step} ${t.displayName} [${t.with.join(',')}]`)])).toEqual([
    ['Ramesh', ['60 filling_casing Sharbati Atta 1kg []', '40 dispatch Sharbati Atta 1kg [Sunita]']],
    ['Sunita', ['40 dispatch Sharbati Atta 1kg [Ramesh]']],
  ])
  const mine = await buildDaySheet(ORG, '2026-10-15', sunita)
  expect(mine.people).toHaveLength(1)
  expect(mine.people[0].tasks).toHaveLength(1)
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-board.ts`
Expected: FAIL, cannot resolve `./services/plannerBoard`.

- [ ] **Step 3: Implement**

```ts
// backend/src/services/plannerBoard.ts
import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import User from '../models/User'
import { attendanceSettings, localDateKey } from './attendance'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import { STEPS, ALWAYS_STEPS, stepCoverage, behindUnits, missingActuals, windowDates, type Step } from './plannerMath'
import { openDemand, ensurePlannerProducts, mostCommon, type ProductDemand } from './plannerDemand'

export interface Person { userId: string; name: string }
export interface CellDto { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }
export interface StepDto { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: CellDto[] }
export interface SoChipDto { key: string; brand: string; soCode: string; units: number; target: string | null; missed: boolean }
export interface PlannerRowDto {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChipDto[]; steps: StepDto[]
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
}
export interface PlannerResponse { today: string; start: string; dates: string[]; people: Person[]; products: PlannerRowDto[]; lastWeekHasPlan: boolean }
export interface DayTask { ourSku: string; displayName: string; step: Step; plannedUnits: number; with: string[] }
export interface DaySheetPerson { userId: string; name: string; tasks: DayTask[] }

export async function plannerToday(orgId: string, now: Date = new Date()) {
  const tz = (await attendanceSettings(orgId)).timezone
  return { tz, today: localDateKey(now, tz) }
}

// Who can be assigned: the employee roster (on the wage register, with a joinedOn), employed on at
// least one of the given dates. Same population payroll and attendance use.
export async function plannerRoster(orgId: string, dates: string[]): Promise<Person[]> {
  const ws = await enrolledWorkers(orgId)
  return ws.filter(w => dates.some(d => employedOn(w, d)))
    .map(w => ({ userId: w.userId, name: w.userName }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

const nameFor = (r: ProductDemand, p: any): string => p?.displayName ?? mostCommon(r.labels) ?? r.ourSku.split(':').pop()!

export async function buildPlanner(orgId: string, start?: string, now: Date = new Date()): Promise<PlannerResponse> {
  const { tz, today } = await plannerToday(orgId, now)
  const from = start ?? today
  const dates = windowDates(from)
  const demand = await openDemand(orgId, tz)
  const products = new Map((await ensurePlannerProducts(orgId, demand)).map((p: any) => [p.ourSku as string, p]))
  const skus = [...products.keys()]
  // Coverage credits past work back to the earliest open SO's arrival, so load from there (or the window start).
  const lowerBound = [from, today, ...demand.flatMap(r => r.sos.map(s => s.receivedOn))].sort()[0]
  const [cells, people, lastWeek] = await Promise.all([
    skus.length ? PlanCell.find({ orgId, ourSku: { $in: skus }, date: { $gte: lowerBound } }).lean() : Promise.resolve([] as any[]),
    plannerRoster(orgId, dates),
    PlanCell.exists({ orgId, date: { $gte: shiftDate(from, -7), $lt: from } }),
  ])

  const cellsOf = new Map<string, CellDto[]>()
  for (const c of cells as any[]) {
    const k = `${c.ourSku}|${c.step}`
    const list = cellsOf.get(k) ?? []
    list.push({ date: c.date, plannedUnits: c.plannedUnits ?? 0, doneUnits: c.doneUnits ?? null, assignees: c.assignees ?? [] })
    cellsOf.set(k, list)
  }
  for (const list of cellsOf.values()) list.sort((a, b) => a.date.localeCompare(b.date))
  const inWindow = (c: CellDto) => c.date >= dates[0] && c.date <= dates[dates.length - 1]

  const rows: PlannerRowDto[] = demand.map(r => {
    const p = products.get(r.ourSku)
    const packSizeGrams: number | null = p?.packSizeGrams ?? r.packSizeGrams
    const requiredUnits = r.sos.reduce((a, s) => a + s.remainingUnits, 0)
    const targets = r.sos.map(s => ({ key: s.key, date: s.target, units: s.remainingUnits }))
    const credit = { from: r.sos.map(s => s.receivedOn).sort()[0] ?? null, alreadyDispatched: r.sos.reduce((a, s) => a + s.dispatchedUnits, 0) }
    const steps = STEPS.map(step => {
      const on = r.inCatalog && (ALWAYS_STEPS.includes(step) || ((p?.optionalSteps as string[]) ?? []).includes(step))
      const all = cellsOf.get(`${r.ourSku}|${step}`) ?? []
      return {
        step, on, all,
        short: on && stepCoverage(step, targets, all, today, credit).some(c => c.short > 0),
        behindUnits: on ? behindUnits(all, today) : 0,
        missingActuals: on ? missingActuals(all, today).length : 0,
      }
    })
    const dated = r.sos.map(s => s.target).filter((t): t is string => !!t).sort()
    return {
      ourSku: r.ourSku, displayName: nameFor(r, p), inCatalog: r.inCatalog, packSizeGrams, requiredUnits,
      requiredKg: packSizeGrams ? Math.round(requiredUnits * packSizeGrams / 100) / 10 : null,
      sos: r.sos.map(s => ({ key: s.key, brand: s.brand, soCode: s.soCode, units: s.remainingUnits, target: s.target, missed: !!s.target && s.target < today })),
      steps: steps.map(({ all, ...s }) => ({ ...s, cells: all.filter(inWindow) })),
      shortSteps: steps.filter(s => s.short).map(s => s.step),
      firstTarget: dated[0] ?? null, lastTarget: dated[dated.length - 1] ?? null,
      behind: steps.some(s => s.on && (s.behindUnits > 0 || s.missingActuals > 0)),
    }
  })
  rows.sort((a, b) => b.requiredUnits - a.requiredUnits || a.displayName.localeCompare(b.displayName))

  return { today, start: from, dates, people, products: rows, lastWeekHasPlan: !!lastWeek }
}

// One card per person for a date. Everyone on the roster appears (on screen); onlyUid = a worker's own sheet.
export async function buildDaySheet(orgId: string, date: string, onlyUid?: string): Promise<{ date: string; people: DaySheetPerson[] }> {
  const [cells, roster] = await Promise.all([
    PlanCell.find({ orgId, date, ...(onlyUid ? { assignees: onlyUid } : { 'assignees.0': { $exists: true } }) }).lean() as Promise<any[]>,
    plannerRoster(orgId, [date]),
  ])
  const names = new Map(roster.map(p => [p.userId, p.name]))
  const unknown = [...new Set(cells.flatMap(c => c.assignees as string[]))].filter(u => !names.has(u))
  const [extra, prods] = await Promise.all([
    unknown.length ? User.find({ orgId, firebaseUid: { $in: unknown } }).select('firebaseUid displayName').lean() : Promise.resolve([] as any[]),
    PlannerProduct.find({ orgId, ourSku: { $in: [...new Set(cells.map(c => c.ourSku))] } }).select('ourSku displayName').lean(),
  ])
  for (const u of extra as any[]) names.set(u.firebaseUid, u.displayName)
  const label = new Map((prods as any[]).map(p => [p.ourSku, p.displayName]))
  const nm = (u: string) => names.get(u) ?? 'Former employee'

  const byPerson = new Map<string, DayTask[]>()
  const ordered = [...cells].sort((a, b) => STEPS.indexOf(a.step) - STEPS.indexOf(b.step) || String(label.get(a.ourSku) ?? a.ourSku).localeCompare(String(label.get(b.ourSku) ?? b.ourSku)))
  for (const c of ordered) for (const u of c.assignees as string[]) {
    if (onlyUid && u !== onlyUid) continue
    const list = byPerson.get(u) ?? []
    list.push({ ourSku: c.ourSku, displayName: label.get(c.ourSku) ?? c.ourSku, step: c.step, plannedUnits: c.plannedUnits ?? 0, with: (c.assignees as string[]).filter(x => x !== u).map(nm) })
    byPerson.set(u, list)
  }
  const ids = onlyUid ? [onlyUid] : [...new Set([...roster.map(p => p.userId), ...byPerson.keys()])]
  const people = ids.map(id => ({ userId: id, name: nm(id), tasks: byPerson.get(id) ?? [] })).sort((a, b) => a.name.localeCompare(b.name))
  return { date, people }
}
```

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd backend && npx vitest run src/test-planner-board.ts src/test-planner-demand.ts src/test-planner-math.ts`
Expected: all PASS. `npx tsc --noEmit` is clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/plannerBoard.ts backend/src/test-planner-board.ts
git commit -m "feat(planner): board payload, roster, day sheet"
```

### Task 7: Cell writes: one patch engine for single edits and bulk entry

Single-cell saves and every bulk action (paste, assign to selection, clear, copy last week) go through one function. That way the allowlist and the checks exist exactly once (spec: "same allowlist + permission checks as the single-cell upsert").

A patch is **partial**. A field left out keeps its stored value:
- **Paste counts only (Excel):** `{ plannedUnits }`.
- **Paste MFlow cells:** `{ plannedUnits, assignees }`.
- **Assign to selection:** `{ assignees, addAssignees }`.
- **Clear:** `{ plannedUnits: 0, assignees: [] }`. `doneUnits` is untouched, so a cell with an actual survives.
- **Copy last week (Decision 7):** `{ assignees }` plus `plannedUnits` when "Copy counts too" is ticked, one patch per busy cell of the source week, shifted by a whole number of weeks. Built on the server by the pure `weekCopyPatches`, because the page has not loaded last week's cells.

Bulk patches can never carry `doneUnits`.

**Files:**
- Create: `backend/src/services/plannerCells.ts`
- Test: `backend/src/test-planner-cells.ts`

**Interfaces:**
- Consumes: `isStep`, `isOptionalStep`, `isDateKey`, `windowDates`, `daysBetween`, `Step` (Task 3); `openDemand` (Task 4); `plannerToday` (Task 6); `enrolledWorkers`, `employedOn`, `shiftDate`.
- Produces:
  - `MAX_UNITS = 1_000_000`, `MAX_BATCH = 500`
  - `interface CellPatch { ourSku: string; step: Step; date: string; plannedUnits?: number; doneUnits?: number | null; assignees?: string[]; addAssignees?: boolean }`
  - `parsePatch(raw: unknown, allowDone: boolean): CellPatch | null` (field allowlist; `null` = malformed)
  - `type PatchError = 'unknown_product' | 'step_off' | 'done_in_future' | 'unknown_assignee' | 'duplicate_cell'`
  - `applyPatches(orgId: string, uid: string, patches: CellPatch[], now?: Date): Promise<{ applied: number; skipped: { index: number; error: PatchError }[] }>` (one `bulkWrite`, one op per cell, an emptied cell becomes `deleteOne`)
  - `interface WeekCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[] }`
  - `interface CopyWeekOpts { from: string; to: string; withCounts: boolean; replace: boolean }` (`from`/`to` = first day of the source / target 7-day window)
  - `weekCopyPatches(source: WeekCell[], target: WeekCell[], o: CopyWeekOpts & { today: string; inPlan: Set<string> }): { patches: CellPatch[]; kept: number; past: number; notInPlan: number }` (pure; patches sorted by date, ourSku, step)
  - `copyWeek(orgId: string, uid: string, o: CopyWeekOpts, now?: Date): Promise<{ applied; skipped; kept; past; notInPlan }>`

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-cells.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import { makeUser } from './test/http'
import { parsePatch, applyPatches, weekCopyPatches } from './services/plannerCells'
import type { Step } from './services/plannerMath'

const ORG = 'planner-cells'
const NOW = new Date('2026-10-15T06:00:00Z')   // today = 2026-10-15 IST
const base = { ourSku: 'MS-A', step: 'filling_casing' as const }

async function setup() {
  await connectDB()
  await PlannerProduct.create({ orgId: ORG, ourSku: 'MS-A', displayName: 'A', optionalSteps: ['mixing'] })
  const mk = async (name: string, leftOn?: string) => {
    const u = await makeUser(ORG, { displayName: name, joinedOn: new Date('2026-01-01'), ...(leftOn ? { leftOn: new Date(leftOn) } : {}) })
    await WorkerWage.create({ orgId: ORG, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
    return String(u.get('firebaseUid'))
  }
  return { a: await mk('A'), b: await mk('B'), gone: await mk('Gone', '2026-10-10') }
}
const get = (date: string, step: Step = 'filling_casing') => PlanCell.findOne({ orgId: ORG, ourSku: 'MS-A', step, date }).lean() as Promise<any>

test('parsePatch allowlist', () => {
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: 5, orgId: 'evil', updatedBy: 'x' }, false)).toEqual({ ...base, date: '2026-10-15', plannedUnits: 5 })
  expect(parsePatch({ ...base, date: '2026-10-15', doneUnits: 3 }, false)).toBeNull()       // bulk never writes actuals
  expect(parsePatch({ ...base, date: '2026-10-15', doneUnits: 3 }, true)).toMatchObject({ doneUnits: 3 })
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: -1 }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '2026-10-15', plannedUnits: 1.5 }, true)).toBeNull()
  expect(parsePatch({ ...base, step: 'milling', date: '2026-10-15' }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '15/10/2026' }, true)).toBeNull()
  expect(parsePatch({ ...base, date: '2026-10-15', assignees: ['u', 'u'] }, true)).toMatchObject({ assignees: ['u'] })
})

test('partial patches keep untouched fields; clear keeps a cell with an actual; empty cells are deleted', async () => {
  const { a, b } = await setup()
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 100, assignees: [a], doneUnits: 80 }], NOW)
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 120 }], NOW)                        // Excel paste: counts only
  expect(await get('2026-10-14')).toMatchObject({ plannedUnits: 120, assignees: [a], doneUnits: 80, updatedBy: 'mgr' })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', assignees: [b], addAssignees: true }], NOW)
  expect((await get('2026-10-14')).assignees).toEqual([a, b])
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', assignees: [b] }], NOW)                           // replace
  expect((await get('2026-10-14')).assignees).toEqual([b])
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-14', plannedUnits: 0, assignees: [] }], NOW)            // clear
  expect(await get('2026-10-14')).toMatchObject({ plannedUnits: 0, assignees: [], doneUnits: 80 })
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-16', plannedUnits: 10 }], NOW)
  await applyPatches(ORG, 'mgr', [{ ...base, date: '2026-10-16', plannedUnits: 0, assignees: [] }], NOW)
  expect(await get('2026-10-16')).toBeNull()
})

test('per-cell rejections are reported, the rest still apply', async () => {
  const { a, gone } = await setup()
  const r = await applyPatches(ORG, 'mgr', [
    { ...base, date: '2026-10-16', plannedUnits: 50 },                        // ok
    { ourSku: 'MS-NOPE', step: 'dispatch', date: '2026-10-16', plannedUnits: 1 },
    { ourSku: 'MS-A', step: 'stickering', date: '2026-10-16', plannedUnits: 1 },  // optional, not ticked
    { ourSku: 'MS-A', step: 'mixing', date: '2026-10-16', plannedUnits: 1 },      // optional, ticked → ok
    { ...base, date: '2026-10-16', doneUnits: 5 },                            // future actual
    { ...base, date: '2026-10-17', assignees: ['not-a-worker'] },
    { ...base, date: '2026-10-17', assignees: [gone] },                       // left 10 Oct
    { ...base, date: '2026-10-09', assignees: [gone, a] },                    // still employed on the 9th → ok
    { ...base, date: '2026-10-16', plannedUnits: 60 },                        // same cell twice in one batch
  ], NOW)
  expect(r.applied).toBe(3)
  expect(r.skipped).toEqual([
    { index: 1, error: 'unknown_product' }, { index: 2, error: 'step_off' }, { index: 4, error: 'done_in_future' },
    { index: 5, error: 'unknown_assignee' }, { index: 6, error: 'unknown_assignee' }, { index: 8, error: 'duplicate_cell' },
  ])
  expect((await get('2026-10-16')).plannedUnits).toBe(50)
  expect(await applyPatches(ORG, 'mgr', [], NOW)).toEqual({ applied: 0, skipped: [] })
})

test('weekCopyPatches: same weekday a week on; counts optional; keeps planned cells unless replace; skips past days and products with no open orders', () => {
  const w = (ourSku: string, step: any, date: string, plannedUnits: number, assignees: string[] = []) => ({ ourSku, step, date, plannedUnits, assignees })
  // Window Mon 12 → Sun 18, today Thu 15; source = Mon 5 → Sun 11.
  const source = [
    w('MS-A', 'filling_casing', '2026-10-08', 100, ['u1']),   // → Thu 15 (today)
    w('MS-A', 'dispatch', '2026-10-09', 50),                   // → Fri 16, no people
    w('MS-A', 'filling_casing', '2026-10-10', 70, ['u2']),    // → Sat 17, already planned there
    w('MS-A', 'filling_casing', '2026-10-05', 10, ['u1']),    // → Mon 12, before today
    w('MS-GONE', 'dispatch', '2026-10-09', 5),                 // no open orders now
  ]
  const target = [w('MS-A', 'filling_casing', '2026-10-17', 30, ['u3'])]
  const o = { from: '2026-10-05', to: '2026-10-12', today: '2026-10-15', inPlan: new Set(['MS-A']) }
  expect(weekCopyPatches(source, target, { ...o, withCounts: true, replace: false })).toEqual({
    patches: [
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', plannedUnits: 100, assignees: ['u1'] },
      { ourSku: 'MS-A', step: 'dispatch', date: '2026-10-16', plannedUnits: 50, assignees: [] },
    ],
    kept: 1, past: 1, notInPlan: 1,
  })
  // People only + overwrite: a cell with no people has nothing to copy; the planned Sat 17 is replaced.
  expect(weekCopyPatches(source, target, { ...o, withCounts: false, replace: true })).toEqual({
    patches: [
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-15', assignees: ['u1'] },
      { ourSku: 'MS-A', step: 'filling_casing', date: '2026-10-17', assignees: ['u2'] },
    ],
    kept: 0, past: 1, notInPlan: 0,
  })
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-cells.ts`
Expected: FAIL, cannot resolve `./services/plannerCells`.

- [ ] **Step 3: Implement**

```ts
// backend/src/services/plannerCells.ts
import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { enrolledWorkers, employedOn, shiftDate } from './attendanceCalendar'
import { isStep, isOptionalStep, isDateKey, windowDates, daysBetween, type Step } from './plannerMath'
import { openDemand } from './plannerDemand'
import { plannerToday } from './plannerBoard'

// Every write to the plan — a single cell from the editor, or a paste / bulk assign / clear / copy last week
// — is a list of PARTIAL patches applied here, so the allowlist and the checks exist once. A field a
// patch leaves out keeps its stored value; that is how "paste counts only" keeps people, and how
// "clear" (planned 0, nobody) leaves an entered actual in place.

export const MAX_UNITS = 1_000_000
export const MAX_BATCH = 500

export interface CellPatch {
  ourSku: string; step: Step; date: string
  plannedUnits?: number; doneUnits?: number | null; assignees?: string[]; addAssignees?: boolean
}
export type PatchError = 'unknown_product' | 'step_off' | 'done_in_future' | 'unknown_assignee' | 'duplicate_cell'

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_UNITS

/** Field allowlist. Anything not named here (orgId, updatedBy, …) is ignored. null = malformed. */
export function parsePatch(raw: unknown, allowDone: boolean): CellPatch | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  if (typeof b.ourSku !== 'string' || !b.ourSku || !isStep(b.step) || !isDateKey(b.date)) return null
  const p: CellPatch = { ourSku: b.ourSku, step: b.step, date: b.date }
  if (b.plannedUnits !== undefined) { if (!isCount(b.plannedUnits)) return null; p.plannedUnits = b.plannedUnits }
  if (b.doneUnits !== undefined) {
    if (!allowDone || (b.doneUnits !== null && !isCount(b.doneUnits))) return null
    p.doneUnits = b.doneUnits as number | null
  }
  if (b.assignees !== undefined) {
    if (!Array.isArray(b.assignees) || !b.assignees.every(a => typeof a === 'string' && a.length > 0)) return null
    p.assignees = [...new Set(b.assignees as string[])]
  }
  if (b.addAssignees !== undefined) { if (typeof b.addAssignees !== 'boolean') return null; p.addAssignees = b.addAssignees }
  return p
}

export async function applyPatches(orgId: string, uid: string, patches: CellPatch[], now: Date = new Date()) {
  const skipped: { index: number; error: PatchError }[] = []
  if (!patches.length) return { applied: 0, skipped }
  const [{ today }, products, workers, existing] = await Promise.all([
    plannerToday(orgId, now),
    PlannerProduct.find({ orgId, ourSku: { $in: [...new Set(patches.map(p => p.ourSku))] } }).select('ourSku optionalSteps').lean(),
    patches.some(p => p.assignees?.length) ? enrolledWorkers(orgId) : Promise.resolve([]),
    PlanCell.find({ orgId, $or: patches.map(p => ({ ourSku: p.ourSku, step: p.step, date: p.date })) }).lean(),
  ])
  const prod = new Map((products as any[]).map(p => [p.ourSku as string, p]))
  const worker = new Map(workers.map(w => [w.userId, w]))
  const cur = new Map((existing as any[]).map(c => [`${c.ourSku}|${c.step}|${c.date}`, c]))
  const touched = new Set<string>()
  const ops: any[] = []

  patches.forEach((p, index) => {
    const k = `${p.ourSku}|${p.step}|${p.date}`
    const product = prod.get(p.ourSku)
    const error: PatchError | null =
      !product ? 'unknown_product'
      : isOptionalStep(p.step) && !((product.optionalSteps as string[]) ?? []).includes(p.step) ? 'step_off'
      : p.doneUnits != null && p.date > today ? 'done_in_future'
      : (p.assignees ?? []).some(u => { const w = worker.get(u); return !w || !employedOn(w, p.date) }) ? 'unknown_assignee'
      : touched.has(k) ? 'duplicate_cell'
      : null
    if (error) { skipped.push({ index, error }); return }
    touched.add(k)
    const c = cur.get(k)
    const prev: string[] = c?.assignees ?? []
    const plannedUnits = p.plannedUnits ?? c?.plannedUnits ?? 0
    const doneUnits = p.doneUnits !== undefined ? p.doneUnits : (c?.doneUnits ?? null)
    const assignees = p.assignees === undefined ? prev : p.addAssignees ? [...new Set([...prev, ...p.assignees])] : p.assignees
    const filter = { orgId, ourSku: p.ourSku, step: p.step, date: p.date }
    if (!plannedUnits && !assignees.length && doneUnits == null) ops.push({ deleteOne: { filter } })
    else ops.push({ updateOne: { filter, update: { $set: { plannedUnits, doneUnits, assignees, updatedBy: uid } }, upsert: true } })
  })
  if (ops.length) await PlanCell.bulkWrite(ops, { ordered: false })
  return { applied: ops.length, skipped }
}

export interface WeekCell { ourSku: string; step: Step; date: string; plannedUnits: number; assignees: string[] }
export interface CopyWeekOpts { from: string; to: string; withCounts: boolean; replace: boolean }

// "Copy last week": each busy cell of the source week → the same weekday in the target week.
// People always, counts optionally, actuals never. A target cell that already has a plan is kept
// unless `replace`, so running it twice is harmless. Days before today are skipped (they would only
// raise "actual not entered"), and so are products with no open orders now: they have no grid row,
// so a copied cell would be invisible yet still print on someone's day sheet.
export function weekCopyPatches(source: WeekCell[], target: WeekCell[], o: CopyWeekOpts & { today: string; inPlan: Set<string> }) {
  const shift = daysBetween(o.from, o.to)
  const busy = (c: WeekCell) => c.plannedUnits > 0 || c.assignees.length > 0
  const have = new Map(target.map(c => [`${c.ourSku}|${c.step}|${c.date}`, c]))
  const patches: CellPatch[] = []
  let kept = 0, past = 0, notInPlan = 0
  for (const c of source) {
    if (!busy(c) || (!o.withCounts && !c.assignees.length)) continue   // nothing to copy
    if (!o.inPlan.has(c.ourSku)) { notInPlan++; continue }
    const date = shiftDate(c.date, shift)
    if (date < o.today) { past++; continue }
    const t = have.get(`${c.ourSku}|${c.step}|${date}`)
    if (t && busy(t) && !o.replace) { kept++; continue }
    patches.push(o.withCounts
      ? { ourSku: c.ourSku, step: c.step, date, plannedUnits: c.plannedUnits, assignees: [...c.assignees] }
      : { ourSku: c.ourSku, step: c.step, date, assignees: [...c.assignees] })
  }
  patches.sort((a, b) => a.date.localeCompare(b.date) || a.ourSku.localeCompare(b.ourSku) || a.step.localeCompare(b.step))
  return { patches, kept, past, notInPlan }
}

export async function copyWeek(orgId: string, uid: string, o: CopyWeekOpts, now: Date = new Date()) {
  const { tz, today } = await plannerToday(orgId, now)
  const src = windowDates(o.from), dst = windowDates(o.to)
  const [demand, source, target] = await Promise.all([
    openDemand(orgId, tz),
    PlanCell.find({ orgId, date: { $gte: src[0], $lte: src[6] } }).select('ourSku step date plannedUnits assignees').lean(),
    PlanCell.find({ orgId, date: { $gte: dst[0], $lte: dst[6] } }).select('ourSku step date plannedUnits assignees').lean(),
  ])
  const inPlan = new Set(demand.filter(r => r.inCatalog).map(r => r.ourSku))
  const { patches, ...counts } = weekCopyPatches(source as any[], target as any[], { ...o, today, inPlan })
  // Same checks as every other write: a person who has left, or a step no longer ticked, is refused.
  return { ...(await applyPatches(orgId, uid, patches, now)), ...counts }
}
```

- [ ] **Step 4: Run it and confirm it passes**

Run: `cd backend && npx vitest run src/test-planner-cells.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/plannerCells.ts backend/src/test-planner-cells.ts
git commit -m "feat(planner): one partial-patch engine for single and bulk cell writes"
```

### Task 8: `/api/planner` routes + contract tests

**Files:**
- Create: `backend/src/routes/planner.ts`
- Modify: `backend/src/app.ts`: import `plannerRouter` and add `app.use('/api/planner', plannerRouter)` after the `/api/plan` line.
- Test: `backend/src/test-planner-routes.ts`

**Interfaces:**
- Consumes: `buildPlanner`, `buildDaySheet`, `plannerToday` (Task 6); `parsePatch`, `applyPatches`, `MAX_BATCH` (Task 7); `isOptionalStep`, `isDateKey` (Task 3).
- Produces (HTTP):
  - `GET /api/planner?start=YYYY-MM-DD` → `PlannerResponse` (editors; `start` defaults to today)
  - `PUT /api/planner/cells` body `{ ourSku, step, date, plannedUnits, doneUnits, assignees }` → `{ ok: true }` · 400 `invalid_value` / `done_in_future` / `unknown_assignee` · 404 `unknown_product` · 409 `step_off`
  - `POST /api/planner/cells/batch` body `{ cells: Patch[] }` (no `doneUnits`) → `{ applied, skipped: [{ index, error }] }` · 400 `invalid_value` / `too_many_cells`
  - `POST /api/planner/copy-week` body `{ from, to, withCounts, replace }` → `{ applied, skipped, kept, past, notInPlan }` · 400 `invalid_value` (bad dates/flags, or `to` not a whole number of weeks, ≥ 1, after `from`)
  - `PATCH /api/planner/products/:ourSku/steps` body `{ step, on }` → `{ optionalSteps, removedCells }`
  - `GET /api/planner/day-sheet?date=` → `{ date, people: DaySheetPerson[] }` (editors)
  - `GET /api/planner/my-day?date=` → `{ date, tasks: DayTask[] }` (any signed-in user, own tasks only)
  - `PLANNER_EDIT_ROLES = ['plant_manager','ops_manager','supervisor']`

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-planner-routes.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import WorkerWage from './models/WorkerWage'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, anon, expectDenied, makeUser } from './test/http'
import { localDateKey } from './services/attendance'
import { shiftDate } from './services/attendanceCalendar'

const A = 'planner-route-a', B = 'planner-route-b'
const today = () => localDateKey(new Date(), 'Asia/Kolkata')
const sup = (orgId = A) => as({ roles: ['supervisor'], orgId, uid: 'sup' })

async function setup() {
  await connectDB()
  await PlannerProduct.create({ orgId: A, ourSku: 'MS-A', displayName: 'A', optionalSteps: ['mixing'] })
  await PlannerProduct.create({ orgId: B, ourSku: 'MS-B', displayName: 'B' })
  const u = await makeUser(A, { displayName: 'Ramesh', joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({ orgId: A, userId: u.get('firebaseUid'), effectiveMonth: '2026-01', createdBy: 'seed' })
  return String(u.get('firebaseUid'))
}
const cell = (over: Record<string, unknown> = {}) => ({ ourSku: 'MS-A', step: 'filling_casing', date: today(), plannedUnits: 10, doneUnits: null, assignees: [], ...over })

test('auth + role gates', async () => {
  await setup()
  expectDenied(await anon().get('/api/planner'))
  const packer = as({ roles: ['packer'], orgId: A, uid: 'p' })
  expectDenied(await packer.get('/api/planner'))
  expectDenied(await packer.put('/api/planner/cells').send(cell()))
  expectDenied(await packer.post('/api/planner/cells/batch').send({ cells: [] }))
  expectDenied(await packer.patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: false }))
  expectDenied(await packer.get(`/api/planner/day-sheet?date=${today()}`))
  for (const role of ['plant_manager', 'ops_manager', 'supervisor']) {
    expect((await as({ roles: [role], orgId: A, uid: role }).get('/api/planner')).status).toBe(200)
  }
  expect((await sup().get('/api/planner?start=nope')).status).toBe(400)
})

test('PUT /cells: allowlist, tenant from token, validation codes', async () => {
  const ramesh = await setup()
  expect((await sup().put('/api/planner/cells').send(cell({ orgId: B, updatedBy: 'evil', assignees: [ramesh] }))).status).toBe(200)
  const saved = await PlanCell.findOne({ ourSku: 'MS-A' }).lean() as any
  expect(saved).toMatchObject({ orgId: A, updatedBy: 'sup', assignees: [ramesh] })
  expect((await sup().put('/api/planner/cells').send(cell({ ourSku: 'MS-B' }))).status).toBe(404)            // other org's product
  expect((await sup().put('/api/planner/cells').send(cell({ step: 'stickering' }))).status).toBe(409)
  expect((await sup().put('/api/planner/cells').send(cell({ date: shiftDate(today(), 1), doneUnits: 5 }))).body.error).toBe('done_in_future')
  expect((await sup().put('/api/planner/cells').send(cell({ assignees: ['stranger'] }))).body.error).toBe('unknown_assignee')
  expect((await sup().put('/api/planner/cells').send(cell({ plannedUnits: 'ten' }))).body.error).toBe('invalid_value')
  expect((await sup().put('/api/planner/cells').send({ ourSku: 'MS-A', step: 'dispatch', date: today() })).body.error).toBe('invalid_value') // planned + assignees required
})

test('POST /cells/batch: no actuals, size cap, partial success', async () => {
  await setup()
  const many = Array.from({ length: 501 }, (_, i) => ({ ourSku: 'MS-A', step: 'dispatch', date: shiftDate(today(), i % 7), plannedUnits: i }))
  expect((await sup().post('/api/planner/cells/batch').send({ cells: many })).body.error).toBe('too_many_cells')
  expect((await sup().post('/api/planner/cells/batch').send({ cells: [{ ...cell(), doneUnits: 3 }] })).body.error).toBe('invalid_value')
  expect((await sup().post('/api/planner/cells/batch').send({ cells: 'x' })).status).toBe(400)
  const r = await sup().post('/api/planner/cells/batch').send({ cells: [
    { ourSku: 'MS-A', step: 'dispatch', date: today(), plannedUnits: 5 },
    { ourSku: 'MS-A', step: 'stickering', date: today(), plannedUnits: 5 },
  ] })
  expect(r.status).toBe(200)
  expect(r.body).toEqual({ applied: 1, skipped: [{ index: 1, error: 'step_off' }] })
})

test('POST /copy-week: last week into this one, through the same checks, never the actual', async () => {
  const ramesh = await setup()
  await ClientSkuMapping.create({ orgId: A, clientGstin: 'G1', clientSku: 'S1', ourSku: 'MS-A', productLabel: 'A', status: 'confirmed' })
  await PoDraft.create({ orgId: A, clientName: 'Blinkit', clientGstin: 'G1', status: 'review', createdBy: 'seed', poNumber: 'PO-1',
    dispatchTargetDate: new Date(Date.now() + 5 * 864e5), lines: [{ clientSku: 'S1', qty: 100 }] })
  const t = today(), lastWeek = shiftDate(t, -7)
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'dispatch', date: lastWeek, plannedUnits: 40, doneUnits: 38, assignees: [ramesh], updatedBy: 's' })
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'stickering', date: lastWeek, plannedUnits: 9, updatedBy: 's' })   // step not ticked now
  const body = { from: lastWeek, to: t, withCounts: true, replace: false }
  const r = await sup().post('/api/planner/copy-week').send(body)
  expect(r.status).toBe(200)
  expect(r.body).toEqual({ applied: 1, skipped: [{ index: 1, error: 'step_off' }], kept: 0, past: 0, notInPlan: 0 })
  expect(await PlanCell.findOne({ orgId: A, step: 'dispatch', date: t }).lean()).toMatchObject({ plannedUnits: 40, assignees: [ramesh], doneUnits: null, updatedBy: 'sup' })
  expect((await sup().post('/api/planner/copy-week').send(body)).body).toMatchObject({ applied: 0, kept: 1 })   // re-run is harmless
  expect((await sup().post('/api/planner/copy-week').send({ ...body, to: shiftDate(t, -4) })).status).toBe(400)  // not whole weeks
  expect((await sup().post('/api/planner/copy-week').send({ ...body, withCounts: 'yes' })).status).toBe(400)
  expectDenied(await as({ roles: ['packer'], orgId: A, uid: 'p' }).post('/api/planner/copy-week').send(body))
})

test('untick keeps past', async () => {
  await setup()
  const y = shiftDate(today(), -1), t = shiftDate(today(), 1)
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'mixing', date: y, plannedUnits: 10, doneUnits: 8, updatedBy: 's' })
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'mixing', date: t, plannedUnits: 10, updatedBy: 's' })
  const r = await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: false })
  expect(r.body).toEqual({ optionalSteps: [], removedCells: 1 })
  expect(await PlanCell.countDocuments({ orgId: A, step: 'mixing' })).toBe(1)
  expect((await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'dispatch', on: false })).status).toBe(400)
  expect((await sup().patch('/api/planner/products/MS-B/steps').send({ step: 'mixing', on: true })).status).toBe(404)
  expect((await sup().patch('/api/planner/products/MS-A/steps').send({ step: 'mixing', on: true })).body.optionalSteps).toEqual(['mixing'])
})

test('my-day shows only the caller’s tasks; day-sheet needs a valid date', async () => {
  const ramesh = await setup()
  await PlanCell.create({ orgId: A, ourSku: 'MS-A', step: 'dispatch', date: today(), plannedUnits: 40, assignees: [ramesh], updatedBy: 's' })
  const mine = await as({ roles: ['packer'], orgId: A, uid: ramesh }).get('/api/planner/my-day')
  expect(mine.status).toBe(200)
  expect(mine.body.tasks.map((t: any) => t.plannedUnits)).toEqual([40])
  const other = await as({ roles: ['packer'], orgId: A, uid: 'someone-else' }).get('/api/planner/my-day')
  expect(other.body.tasks).toEqual([])
  expect((await sup().get('/api/planner/day-sheet')).status).toBe(400)
  expect((await sup().get(`/api/planner/day-sheet?date=${today()}`)).body.people[0].name).toBe('Ramesh')
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-planner-routes.ts`
Expected: FAIL, 404s, because the router is not mounted.

- [ ] **Step 3: Implement `routes/planner.ts`**

```ts
import { Router, type Response } from 'express'
import PlanCell from '../models/PlanCell'
import PlannerProduct from '../models/PlannerProduct'
import { requireAuth, hasRole } from '../middleware/auth'
import { isOptionalStep, isDateKey, daysBetween } from '../services/plannerMath'
import { buildPlanner, buildDaySheet, plannerToday } from '../services/plannerBoard'
import { parsePatch, applyPatches, copyWeek, MAX_BATCH, type PatchError } from '../services/plannerCells'

// The Task Planner: a standalone daily work plan. Never touches jobs, tasks or stock.
const router = Router()

// Mirrors PLANNER_ROLES in frontend/src/nav/navItems.ts. Workers only get /my-day.
export const PLANNER_EDIT_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const canEdit = (res: Response) => PLANNER_EDIT_ROLES.some(r => hasRole(res, r))
const STATUS: Record<PatchError, number> = { unknown_product: 404, step_off: 409, done_in_future: 400, unknown_assignee: 400, duplicate_cell: 400 }

router.get('/', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const start = req.query.start
  if (start !== undefined && !isDateKey(start)) return res.status(400).json({ error: 'invalid_date' })
  try {
    res.json(await buildPlanner(res.locals.orgId, start as string | undefined))
  } catch (err) {
    console.error('[planner] load failed', err)
    res.status(500).json({ error: 'planner_load_failed' })
  }
})

// One cell from the editor. Full-cell semantics: planned + people must be sent; doneUnits may be.
router.put('/cells', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const patch = parsePatch(req.body, true)
  if (!patch || patch.plannedUnits === undefined || patch.assignees === undefined || patch.addAssignees !== undefined) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  if (patch.doneUnits === undefined) patch.doneUnits = null
  try {
    const r = await applyPatches(res.locals.orgId, res.locals.uid, [patch])
    if (r.skipped.length) { const e = r.skipped[0].error; return res.status(STATUS[e]).json({ error: e }) }
    res.json({ ok: true })
  } catch (err) {
    console.error('[planner] cell save failed', err)
    res.status(500).json({ error: 'planner_cell_failed' })
  }
})

// Paste / bulk assign / clear / undo: one request, one write per cell. Never writes actuals.
router.post('/cells/batch', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.cells
  if (!Array.isArray(raw)) return res.status(400).json({ error: 'invalid_value' })
  if (raw.length > MAX_BATCH) return res.status(400).json({ error: 'too_many_cells' })
  const patches = raw.map(c => parsePatch(c, false))
  const bad = patches.findIndex(p => p === null)
  if (bad >= 0) return res.status(400).json({ error: 'invalid_value', index: bad })
  try {
    res.json(await applyPatches(res.locals.orgId, res.locals.uid, patches as NonNullable<typeof patches[number]>[]))
  } catch (err) {
    console.error('[planner] batch failed', err)
    res.status(500).json({ error: 'planner_cell_failed' })
  }
})

// Copy a whole week's plan forward (Decision 7). Whole weeks only, so Monday lands on Monday.
router.post('/copy-week', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { from, to, withCounts, replace } = req.body ?? {}
  if (!isDateKey(from) || !isDateKey(to) || typeof withCounts !== 'boolean' || typeof replace !== 'boolean') {
    return res.status(400).json({ error: 'invalid_value' })
  }
  const gap = daysBetween(from, to)
  if (gap < 7 || gap % 7 !== 0) return res.status(400).json({ error: 'invalid_value' })
  try {
    res.json(await copyWeek(res.locals.orgId, res.locals.uid, { from, to, withCounts, replace }))
  } catch (err) {
    console.error('[planner] copy week failed', err)
    res.status(500).json({ error: 'planner_copy_failed' })
  }
})

// Tick / untick an optional step. Unticking removes that step's plan for today and later; past days
// keep their cells, because an entered actual is history.
router.patch('/products/:ourSku/steps', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  const { step, on } = req.body ?? {}
  if (!isOptionalStep(step) || typeof on !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  const orgId = res.locals.orgId as string
  const ourSku = String(req.params.ourSku)
  try {
    const p = await PlannerProduct.findOneAndUpdate(
      { orgId, ourSku }, on ? { $addToSet: { optionalSteps: step } } : { $pull: { optionalSteps: step } }, { new: true },
    ).lean() as any
    if (!p) return res.status(404).json({ error: 'unknown_product' })
    let removedCells = 0
    if (!on) {
      const { today } = await plannerToday(orgId)
      removedCells = (await PlanCell.deleteMany({ orgId, ourSku, step, date: { $gte: today } })).deletedCount ?? 0
    }
    res.json({ optionalSteps: p.optionalSteps, removedCells })
  } catch (err) {
    console.error('[planner] step toggle failed', err)
    res.status(500).json({ error: 'planner_step_failed' })
  }
})

router.get('/day-sheet', requireAuth, async (req, res) => {
  if (!canEdit(res)) return res.status(403).json({ error: 'forbidden' })
  if (!isDateKey(req.query.date)) return res.status(400).json({ error: 'invalid_date' })
  try { res.json(await buildDaySheet(res.locals.orgId, req.query.date)) }
  catch (err) { console.error('[planner] day sheet failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

// A worker's own sheet. Any signed-in user; only ever their own uid.
router.get('/my-day', requireAuth, async (req, res) => {
  const q = req.query.date
  if (q !== undefined && !isDateKey(q)) return res.status(400).json({ error: 'invalid_date' })
  try {
    const date = (q as string | undefined) ?? (await plannerToday(res.locals.orgId)).today
    const sheet = await buildDaySheet(res.locals.orgId, date, res.locals.uid)
    res.json({ date, tasks: sheet.people[0]?.tasks ?? [] })
  } catch (err) { console.error('[planner] my day failed', err); res.status(500).json({ error: 'planner_load_failed' }) }
})

export default router
```

- [ ] **Step 4: Mount it and run everything in the slice**

In `app.ts`, add `import plannerRouter from './routes/planner'` beside `planRouter`, and `app.use('/api/planner', plannerRouter)` right after `app.use('/api/plan', planRouter)`.

Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-planner-routes.ts src/test-planner-cells.ts src/test-planner-board.ts src/test-planner-demand.ts src/test-planner-math.ts src/test-dispatched-by-po.ts src/test-admin-routes-contract.ts`
Expected: all PASS. Do not pipe vitest output; read the summary lines directly.

- [ ] **Step 5: Commit, then stop for the Slice A review**

```bash
git add backend/src/routes/planner.ts backend/src/app.ts backend/src/test-planner-routes.ts
git commit -m "feat(planner): /api/planner routes — grid, cells, batch, copy week, steps, day sheet, my day"
```

---

## Slice B: the grid

### Task 9: Types, view helpers and route + nav

**Files:**
- Create: `frontend/src/planner/types.ts`, `frontend/src/planner/dates.ts`, `frontend/src/planner/cellTone.ts`, `frontend/src/planner/view.ts`, `frontend/src/planner/ui.ts`
- Modify: `frontend/src/App.tsx` (lazy route `/task-planner`), `frontend/src/nav/navItems.ts` (My Work entry)
- Test: `npm run build` (no frontend runner yet; Task 12 adds vitest and backfills tests for `view.ts`)

**Interfaces:**
- Consumes: the Task 6/8 response shapes (mirrored exactly).
- Produces:
  - `types.ts`: `Step`, `STEPS`, `STEP_LABEL`, `OPTIONAL_STEPS`, `Cell`, `StepRow`, `SoChip`, `PlannerRow`, `Person`, `PlannerResponse`, `DayTask`, `DaySheetPerson`
  - `dates.ts`: `addDays(key, n)`, `fmtDay(key)` → `'Thu 15'`, `fmtDayMonth(key)` → `'Thu 15 Oct'`, `fmtWeekday(key)` → `'Thu'`, `fmtDateMonth(key)` → `'15 Oct'`
  - `cellTone.ts`: `type Tone`, `cellTone(c: Cell | undefined, today: string): Tone`, `TONE_CLASS: Record<Tone,string>`
  - `view.ts`: `type Filter`, `cellKey(ourSku, step, date)`, `parseCellKey(key)`, `hasWork(c?)`, `cellOf(row, step, date)`, `shownDates(rows, dates, condensed)`, `shownSteps(row, open, condensed, dates)`, `gridRows(rows, isOpen, condensed, dates): { ourSku: string; step: Step }[]`, `visibleProducts(data, opts)`, `errorText(e: unknown): string`
  - `ui.ts`: `btn`, `btnPrimary`, `field`, `numField`, `eyebrow`, `popover`, `chip`, `personChip`

- [ ] **Step 1: `types.ts`**

```ts
// Mirrors backend/src/services/plannerBoard.ts response shapes. Keep in step.
export const STEPS = ['mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: Step[] = ['mixing', 'batch_coding', 'stickering']
export const STEP_LABEL: Record<Step, string> = {
  mixing: 'Mixing', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

export interface Cell { date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }
export interface StepRow { step: Step; on: boolean; short: boolean; behindUnits: number; missingActuals: number; cells: Cell[] }
export interface SoChip { key: string; brand: string; soCode: string; units: number; target: string | null; missed: boolean }
export interface PlannerRow {
  ourSku: string; displayName: string; inCatalog: boolean; packSizeGrams: number | null
  requiredUnits: number; requiredKg: number | null; sos: SoChip[]; steps: StepRow[]
  shortSteps: Step[]; firstTarget: string | null; lastTarget: string | null; behind: boolean
}
export interface Person { userId: string; name: string }
export interface PlannerResponse { today: string; start: string; dates: string[]; people: Person[]; products: PlannerRow[]; lastWeekHasPlan: boolean }
export interface DayTask { ourSku: string; displayName: string; step: Step; plannedUnits: number; with: string[] }
export interface DaySheetPerson { userId: string; name: string; tasks: DayTask[] }
export interface CopyWeekResult { applied: number; skipped: { index: number; error: string }[]; kept: number; past: number; notInPlan: number }
```

- [ ] **Step 2: `dates.ts`**

```ts
// Local date keys ('YYYY-MM-DD') are calendar dates, not instants: format them in UTC so the viewer's
// own timezone can never shift a day.
const at = (key: string) => new Date(`${key}T00:00:00Z`)
const fmt = (key: string, o: Intl.DateTimeFormatOptions) => at(key).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' }).replace(',', '')

export const addDays = (key: string, n: number) => new Date(at(key).getTime() + n * 864e5).toISOString().slice(0, 10)
export const fmtDay = (key: string) => fmt(key, { weekday: 'short', day: 'numeric' })                     // Thu 15
export const fmtDayMonth = (key: string) => fmt(key, { weekday: 'short', day: 'numeric', month: 'short' }) // Thu 15 Oct
export const fmtWeekday = (key: string) => fmt(key, { weekday: 'short' })                                  // Thu
export const fmtDateMonth = (key: string) => fmt(key, { day: 'numeric', month: 'short' })                  // 15 Oct
```

- [ ] **Step 3: `cellTone.ts`**

```ts
import type { Cell } from './types'

// Cell colours (spec): purple = planned; green = done ≥ planned; yellow = partly; red = nothing done;
// dashed grey = past day, actual not entered. Completion colours apply to today and past once an
// actual exists. "After the last target" is an outline added separately, never a fill.
export type Tone = 'empty' | 'planned' | 'met' | 'under' | 'zero' | 'nodone'

export function cellTone(c: Cell | undefined, today: string): Tone {
  if (!c || (!c.plannedUnits && !c.assignees.length && c.doneUnits == null)) return 'empty'
  if (c.date <= today && c.doneUnits != null) return c.doneUnits >= c.plannedUnits ? 'met' : c.doneUnits > 0 ? 'under' : 'zero'
  if (c.date < today) return 'nodone'
  return 'planned'
}

export const TONE_CLASS: Record<Tone, string> = {
  empty: 'border border-dashed border-line text-ink-faint hover:border-accent hover:text-accent-ink',
  planned: 'bg-accent-soft text-accent-ink',
  met: 'bg-good-soft text-good-ink',
  under: 'bg-warn-soft text-warn',
  zero: 'bg-bad-soft text-bad',
  nodone: 'border border-dashed border-ink-faint text-ink-soft',
}
```

- [ ] **Step 4: `view.ts`**

```ts
import type { Cell, PlannerResponse, PlannerRow, Step, StepRow } from './types'
import { addDays } from './dates'

// Pure view logic shared by the grid, selection, paste and print. Rows are the VISIBLE sub-task rows:
// bulk actions address (visible row × visible day), so unticked steps and collapsed products are never written.
export type Filter = 'all' | 'short' | 'soon' | 'behind'

export const cellKey = (ourSku: string, step: Step, date: string) => `${ourSku}|${step}|${date}`
export function parseCellKey(key: string): { ourSku: string; step: Step; date: string } {
  const date = key.slice(-10), rest = key.slice(0, -11), i = rest.lastIndexOf('|')
  return { ourSku: rest.slice(0, i), step: rest.slice(i + 1) as Step, date }
}
export const hasWork = (c?: Cell) => !!c && (c.plannedUnits > 0 || c.assignees.length > 0)
export const cellOf = (row: PlannerRow, step: Step, date: string): Cell | undefined =>
  row.steps.find(s => s.step === step)?.cells.find(c => c.date === date)

/** Print drops days nobody has work on. */
export const shownDates = (rows: PlannerRow[], dates: string[], condensed: boolean): string[] =>
  condensed ? dates.filter(d => rows.some(r => r.steps.some(s => s.on && hasWork(s.cells.find(c => c.date === d))))) : dates

/** The sub-task rows under a product: active steps; print keeps only those with work in the shown days. */
export function shownSteps(row: PlannerRow, open: boolean, condensed: boolean, dates: string[]): StepRow[] {
  if (!row.inCatalog || (!open && !condensed)) return []
  return row.steps.filter(s => s.on && (!condensed || s.cells.some(c => dates.includes(c.date) && hasWork(c))))
}

export const gridRows = (rows: PlannerRow[], isOpen: (ourSku: string) => boolean, condensed: boolean, dates: string[]) =>
  rows.flatMap(r => shownSteps(r, isOpen(r.ourSku), condensed, dates).map(s => ({ ourSku: r.ourSku, step: s.step })))

export function visibleProducts(data: PlannerResponse, o: { query: string; filter: Filter; only: Set<string> | null; condensed: boolean }): PlannerRow[] {
  // Server order (required units desc, then name) is kept as-is: the grid never re-sorts while editing.
  if (o.condensed) return data.products.filter(r => r.steps.some(s => s.on && s.cells.some(c => c.assignees.length > 0)))
  if (o.only) return data.products.filter(r => o.only!.has(r.ourSku))
  const q = o.query.trim().toLowerCase()
  const soonBy = addDays(data.today, 2)
  return data.products.filter(r =>
    (!q || r.displayName.toLowerCase().includes(q) || r.ourSku.toLowerCase().includes(q)) &&
    (o.filter !== 'short' || r.shortSteps.length > 0) &&
    (o.filter !== 'soon' || (!!r.firstTarget && r.firstTarget <= soonBy)) &&
    (o.filter !== 'behind' || r.behind))
}

const ERRORS: Record<string, string> = {
  done_in_future: 'Actual counts can only be entered for today or earlier.',
  unknown_assignee: 'One of those people is not on the employee list for that day.',
  step_off: 'Tick that step under the product first.',
  unknown_product: 'That product is no longer in the plan. Reload the page.',
  too_many_cells: 'Too many cells at once. Paste at most 500.',
  invalid_value: 'That value is not valid.',
}
export function errorText(e: unknown): string {
  try { const code = JSON.parse((e as Error).message)?.error; if (ERRORS[code]) return ERRORS[code] } catch { /* non-JSON */ }
  return 'Could not save. Check the connection and try again.'
}
```

- [ ] **Step 5: `ui.ts`** (Decision 8). Every planner component imports its classes from here; none re-types a button or popover style.

```ts
import { buttonClasses } from '../ui/Button'

// The Task Planner's class strings, in one place, built on the shared design system (ui/Button +
// the index.css tokens) so the page matches the rest of MFlow. Reference: challans/SalesOrderDispatcherPage.
// bg-surface is translucent glass. Anything that floats over content or stays stuck while the grid
// scrolls uses bg-surface-solid, or the rows underneath show through.
export const btn = buttonClasses('ghost')
export const btnPrimary = buttonClasses('primary')
export const field = 'rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink backdrop-blur-lg'
export const numField = 'rounded-lg border border-line bg-surface-solid px-2.5 py-1.5 font-mono text-base font-bold text-ink'
export const eyebrow = 'text-[11px] font-bold uppercase tracking-wide text-ink-faint'
export const popover = 'rounded-2xl border border-line bg-surface-solid text-ink shadow-xl'
export const chip = 'whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-[11px] font-semibold text-ink-soft'
export const personChip = 'rounded-full bg-accent-soft px-2.5 py-1 text-xs font-bold text-accent-ink'
```

- [ ] **Step 6: Route + nav.** In `App.tsx`, next to the other `lazy(...)` imports:

```tsx
const TaskPlannerPage = lazy(() => import('./planner/TaskPlannerPage'))
```

and after `<Route path="/plan" element={<MillingPlanPage />} />`:

```tsx
            <Route path="/task-planner" element={<TaskPlannerPage />} />
```

In `nav/navItems.ts` under `My Work`, directly after the `Milling Planner` entry:

```ts
      // Daily who-does-what for packing-side steps (mixing → dispatch). Same roles as the Milling
      // Planner, which is why it reuses PLANNER_ROLES; the backend twin is PLANNER_EDIT_ROLES in routes/planner.ts.
      { label: 'Task Planner', path: '/task-planner', icon: CalendarDays, roles: PLANNER_ROLES },
```

Build is deferred to Task 10, because `TaskPlannerPage` doesn't exist until then. Commit both tasks together at the end of Task 10.

### Task 10: Grid page: toolbar, date bar, product rows, ticks, single-cell select

**Files:**
- Create: `frontend/src/planner/PlanGrid.tsx`, `frontend/src/planner/TaskPlannerPage.tsx`, `frontend/src/planner/planner.css`
- Test: `npm run build` + Task 18 verifier-ui pass

**Interfaces:**
- Consumes: Task 9 modules; `apiGet`, `apiPatch` (`api/client.ts`).
- Produces: `PlanGrid` with props `PlanGridProps` (below). Later tasks add `onCellOpen` (Task 11) and multi-select (Task 12) through props that already exist here.

- [ ] **Step 1: `planner.css`** (screen part; Task 15 appends the print part)

```css
/* Dispatch-target flags: red; a MISSED target is striped + outlined so it reads apart from an upcoming one.
   White on the solid red fill is deliberate (Decision 8) and reads in both themes. */
.planner-flag { display: inline-block; margin: 1px; border-radius: 9999px; padding: 2px 7px; font-size: 10px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: #fff; background: var(--color-bad); }
/* Product header rows: one solid grey band across the row, like the mockup. OPAQUE, so the sticky
   product-name cell can use it too; mixed from theme tokens so dark mode gets a matching band. */
.planner-head { background: color-mix(in srgb, var(--color-ink) 5%, var(--color-surface-solid)); }
/* Jump-to-product highlight (the strip's "click a line"). The sticky name cell stays opaque. */
.planner-pulse > td { background: var(--color-accent-soft); }
.planner-pulse > td:first-child { background: color-mix(in srgb, var(--color-accent) 18%, var(--color-surface-solid)); }
.planner-flag.missed { background: repeating-linear-gradient(135deg, var(--color-bad) 0 6px, color-mix(in srgb, var(--color-bad) 70%, #000) 6px 12px); outline: 2px solid color-mix(in srgb, var(--color-bad) 60%, #000); }
```

- [ ] **Step 2: `PlanGrid.tsx`**

```tsx
import type { MouseEvent, ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import Badge from '../ui/Badge'
import { OPTIONAL_STEPS, STEP_LABEL, type Person, type PlannerRow, type Step } from './types'
import { fmtDateMonth, fmtDay, fmtWeekday } from './dates'
import { cellTone, TONE_CLASS } from './cellTone'
import { cellKey, cellOf, hasWork, shownDates, shownSteps } from './view'
import { btn, chip, eyebrow } from './ui'

export interface PlanGridProps {
  rows: PlannerRow[]; dates: string[]; today: string; people: Person[]
  isOpen: (ourSku: string) => boolean; condensed: boolean; pulse: string | null
  selected: Set<string>
  onToggleOpen: (ourSku: string) => void
  onToggleStep: (ourSku: string, step: Step, on: boolean) => void
  onCellClick: (key: string, e: MouseEvent<HTMLButtonElement>) => void
  onCellOpen?: (key: string, rect: DOMRect) => void
  onDaySheet?: (date: string) => void
}

const todayBg = 'bg-warn-soft/40'

export default function PlanGrid(p: PlanGridProps) {
  const days = shownDates(p.rows, p.dates, p.condensed)
  const names = new Map(p.people.map(x => [x.userId, x.name]))
  const who = (u: string) => names.get(u) ?? 'Former employee'
  return (
    <div className="planner-grid-scroll max-h-[calc(100vh-120px)] overflow-auto overscroll-contain rounded-b-2xl border border-line bg-surface shadow-sm backdrop-blur-lg">
      <table className="planner-table w-full min-w-[1180px] border-separate border-spacing-0 text-[13px] tabular-nums">
        <thead>
          <tr>
            {/* Sticky header + first column are OPAQUE (bg-surface-solid): glass would let scrolled rows show through. */}
            <th className={`sticky left-0 top-0 z-30 min-w-[230px] max-w-[260px] border-b border-r border-line bg-surface-solid px-3 py-2.5 text-left ${eyebrow}`}>Task / sub-task</th>
            {days.map(d => (
              <th key={d} className={`sticky top-0 z-20 w-32 border-b border-r border-line bg-surface-solid px-2 py-2 text-center align-bottom text-[11px] font-bold uppercase tracking-wide ${d === p.today ? 'text-warn shadow-[inset_0_-2px_0_var(--color-warn)]' : 'text-ink-faint'}`}>
                {fmtWeekday(d)}{d === p.today ? ' · today' : ''}
                <b className={`block font-display text-[15px] normal-case tracking-normal ${d < p.today ? 'text-ink-faint' : 'text-ink'}`}>{fmtDateMonth(d)}</b>
                {p.onDaySheet && (
                  <button type="button" onClick={() => p.onDaySheet!(d)} className={`${btn} mt-1 normal-case tracking-normal print:hidden`}>Day sheet</button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        {p.rows.map(r => <ProductBody key={r.ourSku} r={r} days={days} open={p.isOpen(r.ourSku)} who={who} {...p} />)}
        {!p.rows.length && (
          <tbody><tr><td colSpan={days.length + 1} className="p-6 text-ink-soft">No products match.</td></tr></tbody>
        )}
      </table>
    </div>
  )
}

function ProductBody({ r, days, open, who, ...p }: PlanGridProps & { r: PlannerRow; days: string[]; open: boolean; who: (u: string) => string }) {
  const steps = shownSteps(r, open, p.condensed, days)
  const shortList = r.shortSteps.map(s => STEP_LABEL[s].toLowerCase()).join(', ')
  return (
    // One <tbody> per product so print can keep a product on one page (break-inside: avoid).
    <tbody id={`p-${r.ourSku}`} className="planner-product">
      <tr className={p.pulse === r.ourSku ? 'planner-pulse' : ''}>
        <td className="planner-head sticky left-0 z-10 border-r border-t border-line px-3 py-2 align-top">
          <div className="flex gap-1.5">
            {r.inCatalog && !p.condensed && (
              <button type="button" onClick={() => p.onToggleOpen(r.ourSku)} aria-expanded={open}
                aria-label={`${open ? 'Collapse' : 'Expand'} ${r.displayName}`}
                className="-ml-1 flex h-8 w-8 flex-none items-center justify-center rounded-lg text-ink-soft hover:bg-line-soft hover:text-ink print:hidden">
                {open ? <ChevronDown className="h-5 w-5" strokeWidth={2.5} /> : <ChevronRight className="h-5 w-5" strokeWidth={2.5} />}
              </button>
            )}
            <div className="flex min-w-0 flex-col gap-1">
              <div className="font-display text-[15px] font-bold tracking-tight">{r.displayName}</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-bold text-accent-ink">
                  {r.requiredUnits.toLocaleString('en-IN')} units{r.requiredKg != null ? ` · ${r.requiredKg.toLocaleString('en-IN')} kg` : ''}
                </span>
                {!r.inCatalog && <Badge tone="warn">not in catalog</Badge>}
                {r.shortSteps.length > 0 && (
                  <span role="img" className="text-warn" title={`Not fully planned: ${shortList}`} aria-label={`Not fully planned: ${shortList}`}>
                    <AlertTriangle className="h-4 w-4" />
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {r.sos.map(s => (
                  <span key={s.key} className={chip}>
                    {s.brand} · {s.units} · {s.target ? `due ${fmtDay(s.target)}` : 'no date'}
                  </span>
                ))}
              </div>
              {open && r.inCatalog && !p.condensed && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-ink-soft print:hidden">
                  <span>Also needs:</span>
                  {OPTIONAL_STEPS.map(step => {
                    const on = !!r.steps.find(s => s.step === step)?.on
                    return (
                      <label key={step} className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold ${on ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-surface text-ink-soft'}`}>
                        <input type="checkbox" className="accent-accent" checked={on} onChange={e => p.onToggleStep(r.ourSku, step, e.target.checked)} /> {STEP_LABEL[step]}
                      </label>
                    )
                  })}
                </div>
              )}
              {!r.inCatalog && !p.condensed && (
                <Link to="/finished-goods/config" className="text-xs text-accent-ink underline print:hidden">Set its Our SKU code in SKU Catalog to plan it</Link>
              )}
            </div>
          </div>
        </td>
        {days.map(d => {
          const n = r.steps.filter(s => s.on && hasWork(s.cells.find(c => c.date === d))).length
          return (
            <td key={d} className={`border-r border-t border-line px-1 py-1.5 text-center align-middle ${d === p.today ? todayBg : 'planner-head'}`}>
              {r.sos.filter(s => s.target === d).map(s => (
                <span key={s.key} className={`planner-flag ${s.missed ? 'missed' : ''}`} title={s.missed ? 'Dispatch target missed' : undefined}>
                  ⚑ {s.brand} · {s.units}{s.missed ? ' · missed' : ''}
                </span>
              ))}
              {!open && !p.condensed && n > 0 && <span className="mt-1 block text-[11px] font-semibold text-accent-ink">{n} planned</span>}
            </td>
          )
        })}
      </tr>
      {steps.map(s => (
        <tr key={s.step}>
          <td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-10 pr-2 align-middle text-xs font-bold text-ink-soft">{STEP_LABEL[s.step]}</td>
          {days.map(d => <GridCell key={d} r={r} step={s.step} date={d} who={who} {...p} />)}
        </tr>
      ))}
    </tbody>
  )
}

function GridCell({ r, step, date, who, today, selected, onCellClick, onCellOpen }: PlanGridProps & { r: PlannerRow; step: Step; date: string; who: (u: string) => string }) {
  const c = cellOf(r, step, date)
  const tone = cellTone(c, today)
  const key = cellKey(r.ourSku, step, date)
  const isSel = selected.has(key)
  const late = hasWork(c) && !!r.lastTarget && date > r.lastTarget
  const isTarget = r.sos.some(s => s.target === date)
  const small = (t: ReactNode) => <small className="ml-0.5 text-[10px] font-medium opacity-75">{t}</small>
  let q: ReactNode = null
  if (c && tone !== 'empty') {
    q = date <= today && c.doneUnits != null ? <>{c.doneUnits}{small(`/ ${c.plannedUnits} done`)}</>
      : date < today ? <>{c.plannedUnits}{small('done?')}</>
      : <>{c.plannedUnits || '—'}{step === 'mixing' && r.packSizeGrams ? small(`${(c.plannedUnits * r.packSizeGrams / 1000).toLocaleString('en-IN')} kg`) : null}</>
  }
  return (
    <td className={`border-b border-r border-line-soft p-[3px] ${date === today ? todayBg : ''} ${isTarget ? 'shadow-[inset_-2px_0_0_var(--color-ink-faint)]' : ''}`}>
      <button type="button" data-cell={key} aria-pressed={isSel}
        aria-label={`${r.displayName}, ${STEP_LABEL[step]}, ${fmtDay(date)}`}
        onClick={e => onCellClick(key, e)}
        onDoubleClick={e => onCellOpen?.(key, e.currentTarget.getBoundingClientRect())}
        title={tone === 'empty' ? 'Click again or type a number to plan' : undefined}
        className={`planner-slot flex min-h-[50px] w-full flex-col justify-center gap-0.5 rounded-xl px-1.5 py-1 text-left text-xs ${TONE_CLASS[tone]} ${tone === 'empty' ? 'items-center' : ''} ${late ? 'shadow-[inset_0_0_0_2px_var(--color-bad)]' : ''} ${isSel ? 'outline-2 outline-offset-0 outline-accent' : ''}`}>
        {tone === 'empty' ? '+' : (
          <>
            <span className="font-mono text-[15px] font-bold">{q}</span>
            <span className="flex flex-wrap gap-0.5">
              {(c!.assignees.length ? c!.assignees.map(who) : ['Unassigned']).map((n, i) => (
                <span key={i} className="rounded-full bg-surface-solid px-1.5 text-[11px] font-bold text-ink">{n}</span>
              ))}
            </span>
          </>
        )}
      </button>
    </td>
  )
}
```

- [ ] **Step 3: `TaskPlannerPage.tsx`** (grid tab only; Tasks 11–15 extend it)

```tsx
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPatch } from '../api/client'
import PlanGrid from './PlanGrid'
import { STEP_LABEL, type PlannerResponse, type Step } from './types'
import { addDays, fmtDayMonth } from './dates'
import { errorText, hasWork, visibleProducts, type Filter } from './view'
import { btn, eyebrow, field, popover } from './ui'
import './planner.css'

const FILTERS: [Filter, string][] = [['all', 'All products'], ['short', 'Still short'], ['soon', 'Due in next 3 days'], ['behind', 'Behind or missing actuals']]

export default function TaskPlannerPage() {
  const [data, setData] = useState<PlannerResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())        // products start collapsed
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [toast, setToast] = useState<string | null>(null)

  // Returns what it loaded (or null), so a change can compare the grid before and after itself (undo, Task 12).
  const load = useCallback(async (start?: string): Promise<PlannerResponse | null> => {
    try {
      const r = await apiGet<PlannerResponse>(`/planner${start ? `?start=${start}` : ''}`)
      setData(r); setErr(null)
      return r
    } catch { setErr('Could not load the plan. Check the connection and reload.'); return null }
  }, [])
  useEffect(() => { void load() }, [load])
  const reload = useCallback(() => load(data?.start), [load, data?.start])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2600)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelected(new Set()) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const rows = useMemo(() => (data ? visibleProducts(data, { query, filter, only: null, condensed: false }) : []), [data, query, filter])

  const toggleStep = async (ourSku: string, step: Step, on: boolean) => {
    const planned = data?.products.find(r => r.ourSku === ourSku)?.steps.find(s => s.step === step)?.cells
      .some(c => c.date >= data.today && hasWork(c))
    if (!on && planned && !window.confirm(`Untick ${STEP_LABEL[step]}? Its plan for today and later is removed. Past days keep their counts.`)) return
    try {
      await apiPatch(`/planner/products/${encodeURIComponent(ourSku)}/steps`, { step, on })
      await reload()
    } catch (e) { setErr(errorText(e)) }
  }

  if (!data) return <div className="p-4 text-sm text-ink-soft">{err ?? 'Loading the plan…'}</div>
  const shortCount = data.products.filter(r => r.shortSteps.length).length

  return (
    <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-4 p-4 text-ink">
      <header className="flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight">Task Planner</h1>
          <p className="text-xs leading-relaxed text-ink-faint">Who does what, each day · milling is planned in the Milling Planner</p>
        </div>
      </header>
      {err && <p role="alert" className="text-xs text-bad">{err}</p>}

      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <input type="search" className={`${field} w-44`} placeholder="Find a product" aria-label="Find a product" value={query} onChange={e => setQuery(e.target.value)} />
            <select className={field} aria-label="Show" value={filter} onChange={e => setFilter(e.target.value as Filter)}>
              {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <button type="button" className={btn} onClick={() => setOpen(new Set(data.products.map(r => r.ourSku)))}>Expand all</button>
            <button type="button" className={btn} onClick={() => setOpen(new Set())}>Collapse all</button>
            <span className="text-xs text-ink-faint">{data.products.length} products · {shortCount} still short · showing {rows.length}</span>
            <details className="relative">
              <summary className="cursor-pointer list-none text-xs font-bold text-accent-ink underline decoration-line underline-offset-2">ⓘ Colours</summary>
              <div className={`${popover} absolute right-0 top-[calc(100%+6px)] z-40 flex w-64 flex-col gap-2 p-3 text-xs`}>
                {[['bg-accent-soft', 'Planned'], ['bg-good-soft', 'Done in full'], ['bg-warn-soft', 'Partly done'], ['bg-bad-soft', 'Nothing done'],
                  ['border border-dashed border-ink-faint', 'Past day, actual not entered'], ['shadow-[inset_0_0_0_2px_var(--color-bad)]', 'After the last dispatch target']]
                  .map(([cls, label]) => <span key={label} className="inline-flex items-center gap-1.5"><i className={`inline-block h-3.5 w-3.5 rounded ${cls}`} />{label}</span>)}
              </div>
            </details>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-t-2xl border border-b-0 border-line bg-surface px-3 py-2 backdrop-blur-lg print:hidden" aria-label="Dates shown">
          <span className={`mr-auto ${eyebrow}`}>Showing 7 days</span>
          <button type="button" className={btn} aria-label="Previous 7 days" onClick={() => load(addDays(data.start, -7))}>‹</button>
          <label className={`inline-flex items-center gap-1.5 ${eyebrow}`}>
            Start <input type="date" className={field} aria-label="Plan start date" value={data.start} onChange={e => e.target.value && load(e.target.value)} />
          </label>
          <span className="px-1.5 font-display text-sm font-bold">→ {fmtDayMonth(data.dates[6])}</span>
          <button type="button" className={btn} aria-label="Next 7 days" onClick={() => load(addDays(data.start, 7))}>›</button>
        </div>

        <PlanGrid
          rows={rows} dates={data.dates} today={data.today} people={data.people}
          isOpen={s => open.has(s)} condensed={false} pulse={null} selected={selected}
          onToggleOpen={s => setOpen(o => { const n = new Set(o); if (n.has(s)) n.delete(s); else n.add(s); return n })}
          onToggleStep={toggleStep}
          onCellClick={key => setSelected(new Set([key]))}
        />
      </section>

      {toast && (
        <div role="status" aria-live="polite" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] left-1/2 z-50 max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-xs font-bold text-canvas shadow-xl print:hidden">{toast}</div>
      )}
    </div>
  )
}
```

- [ ] **Step 4: Build**

Run: `cd frontend && npm run build`
Expected: success, no TS errors. If `bg-warn-soft/40` is unsupported for a token defined with `color-mix`, swap it for `bg-warn-soft` and note it.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/planner frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(planner): grid page — products, SO chips, target flags, ticks, filters, date window"
```

---

## Slice C: cell editor + bulk entry

### Task 11: Cell editor popover

Single click selects a cell (so it can be a copy/paste target). The editor opens on **a second click on the selected cell, double-click, Enter, typing a digit, or the selection bar's Edit** (decided 2026-10-15: a lone single click on "+" doing nothing visible read as broken). A typed digit opens the editor with that digit in Planned, so the keyboard flow is arrow → type 200 → Enter → arrow. Closing the editor (save, Escape, click outside) puts focus back on the cell so the keyboard carries straight on. Fields: Planned, "Actually done" (today and past only), and an "Assigned to" dropdown that adds removable chips. Buttons: Clear and Done. **Clear removes the plan and the people but keeps an entered actual**, the same as bulk Clear in Task 12 (agreed 2026-10-15).

**Files:**
- Create: `frontend/src/planner/CellEditor.tsx`
- Modify: `frontend/src/planner/TaskPlannerPage.tsx`
- Test: `npm run build`; walked through in Task 18

**Interfaces:**
- Consumes: `PUT /api/planner/cells` (Task 8); `parseCellKey`, `cellOf`, `errorText` (Task 9).
- Produces: `CellEditor` props `{ row: PlannerRow; step: Step; date: string; today: string; people: Person[]; anchor: DOMRect; saving: boolean; seed?: string; onSave(v: { plannedUnits: number; doneUnits: number | null; assignees: string[] }): void; onClose(): void }`. In the page: `openEditor(key: string, rect?: DOMRect)`, which Task 12's selection bar uses.

- [ ] **Step 1: `CellEditor.tsx`**

```tsx
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { STEP_LABEL, type Person, type PlannerRow, type Step } from './types'
import { fmtDayMonth } from './dates'
import { cellOf } from './view'
import { btn, btnPrimary, eyebrow, field, numField, personChip, popover } from './ui'

interface Props {
  row: PlannerRow; step: Step; date: string; today: string; people: Person[]; anchor: DOMRect; saving: boolean
  seed?: string   // a digit typed on the selected cell: Planned starts with it, ready to keep typing
  onSave: (v: { plannedUnits: number; doneUnits: number | null; assignees: string[] }) => void
  onClose: () => void
}

const digits = (s: string) => s.replace(/\D/g, '')

export default function CellEditor({ row, step, date, today, people, anchor, saving, seed, onSave, onClose }: Props) {
  const c = cellOf(row, step, date)
  const [planned, setPlanned] = useState(seed ?? (c?.plannedUnits ? String(c.plannedUnits) : ''))
  const [done, setDone] = useState(c?.doneUnits == null ? '' : String(c.doneUnits))
  const [who, setWho] = useState<string[]>(c?.assignees ?? [])
  const ref = useRef<HTMLFormElement>(null)
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 6 })
  const names = new Map(people.map(p => [p.userId, p.name]))

  // Open under the cell, or above it when there is no room; never off-screen.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth, h = el.offsetHeight
    setPos({
      left: Math.min(window.innerWidth - w - 12, Math.max(12, anchor.left)),
      top: anchor.bottom + 6 + h > window.innerHeight ? Math.max(12, anchor.top - h - 6) : anchor.bottom + 6,
    })
    const first = el.querySelector<HTMLInputElement>('input')
    first?.focus()
    // A typed digit keeps going (caret at the end); otherwise select the count so typing replaces it.
    if (first && seed != null) first.setSelectionRange(first.value.length, first.value.length); else first?.select()
  }, [anchor])

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose() }
    document.addEventListener('keydown', key, true)
    document.addEventListener('mousedown', down)
    return () => { document.removeEventListener('keydown', key, true); document.removeEventListener('mousedown', down) }
  }, [onClose])

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    onSave({ plannedUnits: Number(planned) || 0, doneUnits: done === '' ? null : Number(done), assignees: who })
  }
  const after = !!row.lastTarget && date > row.lastTarget

  return (
    <form ref={ref} onSubmit={submit} role="dialog" aria-label="Edit assignment" style={{ left: pos.left, top: pos.top }}
      className={`${popover} fixed z-50 flex w-[260px] flex-col gap-2.5 p-3.5 print:hidden`}>
      <div>
        <div className="font-display text-sm font-bold">{STEP_LABEL[step]} · {fmtDayMonth(date)}</div>
        <div className="text-xs text-ink-faint">{row.displayName}{after ? ' · after every dispatch target' : ''}</div>
      </div>
      <label className={`flex flex-col gap-1 ${eyebrow}`}>Planned (units)
        <input className={numField} inputMode="numeric" placeholder="0" value={planned} onChange={e => setPlanned(digits(e.target.value))} />
      </label>
      {date <= today && (
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Actually done
          <input className={numField} inputMode="numeric" placeholder="not entered yet" value={done} onChange={e => setDone(digits(e.target.value))} />
        </label>
      )}
      <div className={eyebrow}>Assigned to</div>
      <select className={field} aria-label="Add a person" value=""
        onChange={e => e.target.value && setWho(w => [...w, e.target.value])}>
        <option value="">{who.length ? 'Add another person…' : 'Choose a person…'}</option>
        {people.filter(p => !who.includes(p.userId)).map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}
      </select>
      {who.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {who.map(u => (
            <button key={u} type="button" onClick={() => setWho(w => w.filter(x => x !== u))} aria-label={`Remove ${names.get(u) ?? 'person'}`}
              className={personChip}>{names.get(u) ?? 'Former employee'} ×</button>
          ))}
        </div>
      )}
      <div className="flex justify-end gap-2">
        {/* Clear removes the plan and the people but KEEPS an entered actual, exactly like bulk Clear
            (Task 12). An actual is history; to correct one, edit the "Actually done" box instead. */}
        <button type="button" disabled={saving} onClick={() => onSave({ plannedUnits: 0, doneUnits: c?.doneUnits ?? null, assignees: [] })}
          className={btn}>Clear</button>
        <button type="submit" disabled={saving} className={btnPrimary}>
          {saving ? 'Saving…' : 'Done'}
        </button>
      </div>
    </form>
  )
}
```

The `select` uses Enter for its own picking, and Enter inside a number input submits the form. That matches the mockup's "Enter saves unless the dropdown has focus".

- [ ] **Step 2: Wire it into `TaskPlannerPage.tsx`**

Add imports:

```tsx
import { apiGet, apiPatch, apiPut } from '../api/client'
import CellEditor from './CellEditor'
import { errorText, hasWork, parseCellKey, visibleProducts, type Filter } from './view'
```

Add state and handlers after the `toast` state:

```tsx
  const [editing, setEditing] = useState<{ key: string; rect: DOMRect; seed?: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const openEditor = useCallback((key: string, rect?: DOMRect, seed?: string) => {
    const r = rect ?? document.querySelector(`[data-cell="${CSS.escape(key)}"]`)?.getBoundingClientRect()
    if (r) setEditing({ key, rect: r, seed })
  }, [])
  // Hand the keyboard back to the grid: focus the cell again, so arrows / digits / Ctrl+C carry on.
  const closeEditor = useCallback(() => {
    const k = editing?.key
    setEditing(null)
    if (k) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-cell="${CSS.escape(k)}"]`)?.focus({ preventScroll: true }))
  }, [editing?.key])
  // A second click on the one selected cell opens it (also a phone's second tap).
  const onCellClick = (key: string, e: MouseEvent<HTMLButtonElement>) => {
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && selected.size === 1 && selected.has(key)) { openEditor(key, e.currentTarget.getBoundingClientRect()); return }
    setSelected(new Set([key]))
  }

  const saveCell = async (v: { plannedUnits: number; doneUnits: number | null; assignees: string[] }) => {
    if (!editing) return
    setSaving(true)
    try {
      await apiPut('/planner/cells', { ...parseCellKey(editing.key), ...v })
      await reload()
      closeEditor()
    } catch (e) { setErr(errorText(e)) } finally { setSaving(false) }
  }
```

Replace the Escape-only keydown effect with one that also opens the editor on Enter for a single selection. It ignores keys typed into inputs, and it ignores everything while the editor is open:

```tsx
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = document.activeElement as HTMLElement | null
      if (editing || (t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName))) return
      if (e.key === 'Escape') setSelected(new Set())
      else if (e.key === 'Enter' && selected.size === 1) { e.preventDefault(); openEditor([...selected][0]) }
      else if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && selected.size === 1) { e.preventDefault(); openEditor([...selected][0], undefined, e.key) }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editing, selected, openEditor])
```

Pass `onCellOpen={openEditor}` and `onCellClick={onCellClick}` to `<PlanGrid>` (replacing Task 10's select-only `onCellClick`). Render the editor just before the toast:

```tsx
      {editing && (() => {
        const { ourSku, step, date } = parseCellKey(editing.key)
        const row = data.products.find(r => r.ourSku === ourSku)
        return row ? (
          <CellEditor key={editing.key} row={row} step={step} date={date} today={data.today} people={data.people}
            anchor={editing.rect} seed={editing.seed} saving={saving} onSave={saveCell} onClose={closeEditor} />
        ) : null
      })()}
```

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: success.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/planner
git commit -m "feat(planner): cell editor — planned, actual, people; dblclick/Enter opens"
```

### Task 12: Bulk entry: select (mouse + arrow keys), copy/cut/paste (incl. Excel), assign to selection, clear, copy last week, undo

All the selection and clipboard arithmetic lives in a pure `bulk.ts`. It is the riskiest client logic: an off-by-one pastes a week of counts into the wrong product. So this task adds **vitest to the frontend** (devDependency only, node environment, no DOM) and tests it, and it backfills tests for `view.ts`.

**Files:**
- Create: `frontend/src/planner/bulk.ts`, `frontend/src/planner/bulk.test.ts`, `frontend/src/planner/view.test.ts`, `frontend/src/planner/SelectionBar.tsx`, `frontend/src/planner/CopyWeek.tsx`
- Modify: `frontend/package.json` (`"test": "vitest run"`, devDependency `vitest`), `frontend/src/planner/TaskPlannerPage.tsx`
- Test: `cd frontend && npm test`

**Interfaces:**
- Consumes: `POST /api/planner/cells/batch`, `POST /api/planner/copy-week` (Task 8); `lastWeekHasPlan` (Task 6); `cellKey`, `parseCellKey`, `cellOf`, `hasWork`, `gridRows`, `shownDates`, `ui.ts` (Task 9).
- Produces (`bulk.ts`):
  - `type GridPos = { ourSku: string; step: Step }`, `type ClipCell = { plannedUnits: number; assignees: string[] }`, `type Block = (ClipCell | null)[][]`
  - `interface BatchPatch { ourSku: string; step: Step; date: string; plannedUnits?: number; assignees?: string[]; addAssignees?: boolean }`
  - `rectKeys(rows: GridPos[], days: string[], a: string, b: string): Set<string>`
  - `stepKey(rows: GridPos[], days: string[], from: string | null, dRow: number, dCol: number): string | null` (arrow keys: one step in visible space, clamped at the edges; the first visible cell when `from` is null or no longer visible). The page only acts on arrows while something is selected, so they still scroll the page otherwise.
  - `copyBlock(products: PlannerRow[], rows: GridPos[], days: string[], sel: Set<string>): { block: Block; tsv: string; count: number } | null`
  - `parseTsv(text: string): Block` (counts only)
  - `pastePatches(rows: GridPos[], days: string[], sel: Set<string>, block: Block, withPeople: boolean): { patches: BatchPatch[]; skipped: number }`
  - `clearPatches(products: PlannerRow[], sel: Set<string>): { patches: BatchPatch[]; kept: number }`
  - `assignPatches(sel: Set<string>, people: string[], replace: boolean): BatchPatch[]`
  - `undoPatches(before: PlannerRow[], after: PlannerRow[]): BatchPatch[]` (Decision 9: every cell whose plan or people differ → its earlier plan + people; sorted by cell key)

- [ ] **Step 1: Add vitest to the frontend**

Run: `cd frontend && npm install -D vitest@3.2.4`
Then add `"test": "vitest run"` to `scripts` in `frontend/package.json`. Vitest picks up `*.test.ts` with its defaults; no config file is needed for pure tests.

- [ ] **Step 2: Write the failing tests**

```ts
// frontend/src/planner/bulk.test.ts
import { describe, expect, test } from 'vitest'
import { assignPatches, clearPatches, copyBlock, parseTsv, pastePatches, rectKeys, stepKey, undoPatches } from './bulk'
import { cellKey } from './view'
import type { PlannerRow, Step } from './types'

const D = ['2026-10-15', '2026-10-16', '2026-10-17']
const rows = [{ ourSku: 'A', step: 'filling_casing' as Step }, { ourSku: 'A', step: 'dispatch' as Step }, { ourSku: 'B', step: 'dispatch' as Step }]
const k = (r: number, c: number) => cellKey(rows[r].ourSku, rows[r].step, D[c])
const product = (ourSku: string, cells: Partial<Record<Step, { date: string; plannedUnits: number; doneUnits?: number | null; assignees?: string[] }[]>>): PlannerRow => ({
  ourSku, displayName: ourSku, inCatalog: true, packSizeGrams: null, requiredUnits: 0, requiredKg: null, sos: [], shortSteps: [],
  firstTarget: null, lastTarget: null, behind: false,
  steps: (['mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as Step[]).map(step => ({
    step, on: step === 'filling_casing' || step === 'dispatch', short: false, behindUnits: 0, missingActuals: 0,
    cells: (cells[step] ?? []).map(c => ({ doneUnits: null, assignees: [], ...c })),
  })),
})

test('arrow keys: one step in visible space, clamped at the edges; first cell when nothing is selected', () => {
  expect(stepKey(rows, D, k(0, 0), 1, 0)).toBe(k(1, 0))
  expect(stepKey(rows, D, k(0, 0), 0, 1)).toBe(k(0, 1))
  expect(stepKey(rows, D, k(0, 0), -1, -1)).toBe(k(0, 0))
  expect(stepKey(rows, D, k(2, 2), 1, 1)).toBe(k(2, 2))
  expect(stepKey(rows, D, null, 1, 0)).toBe(k(0, 0))
  expect(stepKey(rows, D, cellKey('GONE', 'dispatch', D[0]), 1, 0)).toBe(k(0, 0))   // collapsed / filtered away
  expect(stepKey([], D, null, 1, 0)).toBeNull()
})

test('rectKeys spans visible rows × days between two corners, either direction', () => {
  expect([...rectKeys(rows, D, k(2, 2), k(1, 1))].sort()).toEqual([k(1, 1), k(1, 2), k(2, 1), k(2, 2)].sort())
  expect(rectKeys(rows, D, k(0, 0), cellKey('GONE', 'dispatch', D[0])).size).toBe(0)
})

describe('copy → paste', () => {
  const products = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 100, assignees: ['u1'] }] }), product('B', {})]
  test('copy gives a rectangle and a TSV of counts', () => {
    const r = copyBlock(products, rows, D, new Set([k(0, 0), k(0, 1)]))!
    expect(r.block).toEqual([[{ plannedUnits: 100, assignees: ['u1'] }, null]])
    expect(r.tsv).toBe('100\t')
    expect(r.count).toBe(2)
  })
  test('MFlow paste brings people; Excel paste is counts only; overflow is counted', () => {
    const mflow = pastePatches(rows, D, new Set([k(1, 2)]), [[{ plannedUnits: 5, assignees: ['u1'] }, { plannedUnits: 6, assignees: [] }]], true)
    expect(mflow.patches).toEqual([{ ourSku: 'A', step: 'dispatch', date: D[2], plannedUnits: 5, assignees: ['u1'] }])
    expect(mflow.skipped).toBe(1)
    const excel = pastePatches(rows, D, new Set([k(0, 0)]), parseTsv('10\t20\r\n30\t\n'), false)
    expect(excel.patches).toEqual([
      { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 10 },
      { ourSku: 'A', step: 'filling_casing', date: D[1], plannedUnits: 20 },
      { ourSku: 'A', step: 'dispatch', date: D[0], plannedUnits: 30 },
    ])
  })
  test('one value onto many selected cells fills them all', () => {
    const r = pastePatches(rows, D, new Set([k(0, 0), k(2, 2)]), parseTsv('7'), false)
    expect(r.patches.map(p => p.plannedUnits)).toEqual([7, 7])
  })
})

test('parseTsv: thousands separators, blanks and text', () => {
  expect(parseTsv('1,200\tabc\t\n3')).toEqual([[{ plannedUnits: 1200, assignees: [] }, null, null], [{ plannedUnits: 3, assignees: [] }]])
})

test('clear keeps cells with an actual and skips empty ones', () => {
  const products = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 10 }, { date: D[1], plannedUnits: 10, doneUnits: 4 }] })]
  const r = clearPatches(products, new Set([k(0, 0), k(0, 1), k(0, 2)]))
  expect(r.patches).toEqual([
    { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 0, assignees: [] },
    { ourSku: 'A', step: 'filling_casing', date: D[1], plannedUnits: 0, assignees: [] },
  ])
  expect(r.kept).toBe(1)
})

test('assign: replace vs add', () => {
  expect(assignPatches(new Set([k(0, 0)]), ['u1'], true)).toEqual([{ ourSku: 'A', step: 'filling_casing', date: D[0], assignees: ['u1'] }])
  expect(assignPatches(new Set([k(0, 0)]), ['u1'], false)[0].addAssignees).toBe(true)
})

test('undo: every changed cell back to its earlier plan + people; untouched cells and actuals left alone', () => {
  const before = [product('A', { filling_casing: [{ date: D[0], plannedUnits: 10, assignees: ['u1'] }, { date: D[1], plannedUnits: 5, doneUnits: 5 }] })]
  const after = [product('A', {
    filling_casing: [{ date: D[0], plannedUnits: 20, assignees: ['u1'] }, { date: D[1], plannedUnits: 5, doneUnits: 5 }],   // D[0] pasted over, D[1] untouched
    dispatch: [{ date: D[2], plannedUnits: 7, assignees: ['u2'] }],                                                       // new cell
  })]
  expect(undoPatches(before, after)).toEqual([
    { ourSku: 'A', step: 'dispatch', date: D[2], plannedUnits: 0, assignees: [] },
    { ourSku: 'A', step: 'filling_casing', date: D[0], plannedUnits: 10, assignees: ['u1'] },
  ])
  expect(undoPatches(before, before)).toEqual([])
})
```

```ts
// frontend/src/planner/view.test.ts
import { expect, test } from 'vitest'
import { cellKey, parseCellKey } from './view'
import { addDays, fmtDay } from './dates'
import { cellTone } from './cellTone'

test('cell keys round-trip, including unmapped keys with colons', () => {
  expect(parseCellKey(cellKey('unmapped:29AB:SKU 1', 'dispatch', '2026-10-15'))).toEqual({ ourSku: 'unmapped:29AB:SKU 1', step: 'dispatch', date: '2026-10-15' })
})
test('dates are timezone-proof', () => {
  expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
  expect(fmtDay('2026-10-15')).toBe('Thu 15')
})
test('cell tones', () => {
  const c = (date: string, plannedUnits: number, doneUnits: number | null) => ({ date, plannedUnits, doneUnits, assignees: [] })
  expect(cellTone(c('2026-10-14', 10, null), '2026-10-15')).toBe('nodone')
  expect(cellTone(c('2026-10-14', 10, 10), '2026-10-15')).toBe('met')
  expect(cellTone(c('2026-10-15', 10, 4), '2026-10-15')).toBe('under')
  expect(cellTone(c('2026-10-15', 10, 0), '2026-10-15')).toBe('zero')
  expect(cellTone(c('2026-10-16', 10, null), '2026-10-15')).toBe('planned')
  expect(cellTone(undefined, '2026-10-15')).toBe('empty')
})
```

- [ ] **Step 3: Run them and confirm they fail**

Run: `cd frontend && npm test`
Expected: `bulk.test.ts` FAILs (cannot resolve `./bulk`). `view.test.ts` PASSes.

- [ ] **Step 4: Implement `bulk.ts`**

```ts
import type { PlannerRow, Step } from './types'
import { cellKey, cellOf, hasWork, parseCellKey } from './view'

// Spreadsheet-style bulk entry, as pure functions over (visible sub-task row × visible day). Every
// result is a list of PARTIAL patches for POST /planner/cells/batch — a field left out keeps its value
// on the server, and actuals (doneUnits) are never written from here.
export type GridPos = { ourSku: string; step: Step }
export type ClipCell = { plannedUnits: number; assignees: string[] }
export type Block = (ClipCell | null)[][]
export interface BatchPatch { ourSku: string; step: Step; date: string; plannedUnits?: number; assignees?: string[]; addAssignees?: boolean }

const rowIndex = (rows: GridPos[], key: string) => { const p = parseCellKey(key); return rows.findIndex(r => r.ourSku === p.ourSku && r.step === p.step) }

export function rectKeys(rows: GridPos[], days: string[], a: string, b: string): Set<string> {
  const r1 = rowIndex(rows, a), r2 = rowIndex(rows, b)
  const c1 = days.indexOf(parseCellKey(a).date), c2 = days.indexOf(parseCellKey(b).date)
  const out = new Set<string>()
  if ([r1, r2, c1, c2].some(x => x < 0)) return out
  for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++)
    for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) out.add(cellKey(rows[r].ourSku, rows[r].step, days[c]))
  return out
}

/** Arrow keys: the cell one step from `from` in (visible row × visible day) space, clamped at the edges.
 *  The first visible cell when nothing is selected, or the selection is no longer visible. */
export function stepKey(rows: GridPos[], days: string[], from: string | null, dRow: number, dCol: number): string | null {
  if (!rows.length || !days.length) return null
  const r = from ? rowIndex(rows, from) : -1, c = from ? days.indexOf(parseCellKey(from).date) : -1
  if (r < 0 || c < 0) return cellKey(rows[0].ourSku, rows[0].step, days[0])
  const nr = Math.min(rows.length - 1, Math.max(0, r + dRow)), nc = Math.min(days.length - 1, Math.max(0, c + dCol))
  return cellKey(rows[nr].ourSku, rows[nr].step, days[nc])
}

function box(rows: GridPos[], days: string[], sel: Set<string>) {
  const pts = [...sel].map(k => ({ k, r: rowIndex(rows, k), c: days.indexOf(parseCellKey(k).date) })).filter(p => p.r >= 0 && p.c >= 0)
  if (!pts.length) return null
  return { pts, r0: Math.min(...pts.map(p => p.r)), c0: Math.min(...pts.map(p => p.c)), r1: Math.max(...pts.map(p => p.r)), c1: Math.max(...pts.map(p => p.c)) }
}

export function copyBlock(products: PlannerRow[], rows: GridPos[], days: string[], sel: Set<string>) {
  const b = box(rows, days, sel)
  if (!b) return null
  const byKey = new Map(products.map(p => [p.ourSku, p]))
  const block: Block = [], lines: string[] = []
  for (let r = b.r0; r <= b.r1; r++) {
    const out: (ClipCell | null)[] = [], line: string[] = []
    for (let c = b.c0; c <= b.c1; c++) {
      const { ourSku, step } = rows[r]
      const cell = sel.has(cellKey(ourSku, step, days[c])) ? cellOf(byKey.get(ourSku)!, step, days[c]) : undefined
      out.push(hasWork(cell) ? { plannedUnits: cell!.plannedUnits, assignees: [...cell!.assignees] } : null)
      line.push(hasWork(cell) ? String(cell!.plannedUnits || '') : '')
    }
    block.push(out); lines.push(line.join('\t'))
  }
  return { block, tsv: lines.join('\n'), count: b.pts.length }
}

/** A block from Excel / Google Sheets: counts only. Non-numbers and blanks are holes, not zeros. */
export const parseTsv = (text: string): Block =>
  text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(line => line.split('\t').map(x => {
    const n = parseInt(x.replace(/[^\d]/g, ''), 10)
    return Number.isFinite(n) ? { plannedUnits: n, assignees: [] } : null
  }))

export function pastePatches(rows: GridPos[], days: string[], sel: Set<string>, block: Block, withPeople: boolean) {
  const b = box(rows, days, sel)
  const patches: BatchPatch[] = []
  let skipped = 0
  if (!b) return { patches, skipped }
  const put = (key: string, v: ClipCell) => {
    const p = parseCellKey(key)
    patches.push(withPeople ? { ...p, plannedUnits: v.plannedUnits, assignees: [...v.assignees] } : { ...p, plannedUnits: v.plannedUnits })
  }
  if (block.length === 1 && block[0].length === 1 && b.pts.length > 1) {
    if (block[0][0]) for (const p of [...b.pts].sort((x, y) => x.r - y.r || x.c - y.c)) put(p.k, block[0][0])   // one value fills every selected cell
    return { patches, skipped }
  }
  block.forEach((line, i) => line.forEach((v, j) => {
    if (!v) return
    const row = rows[b.r0 + i], day = days[b.c0 + j]
    if (!row || !day) { skipped++; return }   // ran off the visible grid
    put(cellKey(row.ourSku, row.step, day), v)
  }))
  return { patches, skipped }
}

export function clearPatches(products: PlannerRow[], sel: Set<string>) {
  const byKey = new Map(products.map(p => [p.ourSku, p]))
  const patches: BatchPatch[] = []
  let kept = 0
  for (const key of sel) {
    const p = parseCellKey(key)
    const row = byKey.get(p.ourSku)
    const c = row && cellOf(row, p.step, p.date)
    if (!hasWork(c)) continue
    if (c!.doneUnits != null) kept++                  // plan + people go; the server keeps the actual
    patches.push({ ...p, plannedUnits: 0, assignees: [] })
  }
  return { patches, kept }
}

export const assignPatches = (sel: Set<string>, people: string[], replace: boolean): BatchPatch[] =>
  [...sel].map(k => (replace ? { ...parseCellKey(k), assignees: people } : { ...parseCellKey(k), assignees: people, addAssignees: true }))

/** Undo (Decision 9): diff two loads of the same window. Each cell whose plan or people changed goes
 *  back to its earlier plan + people (a cell that did not exist → 0 and nobody, which the server deletes
 *  unless it carries an actual). Actuals are not compared: bulk changes never write them. */
export function undoPatches(before: PlannerRow[], after: PlannerRow[]): BatchPatch[] {
  const index = (rows: PlannerRow[]) => {
    const m = new Map<string, { plannedUnits: number; assignees: string[] }>()
    for (const r of rows) for (const s of r.steps) for (const c of s.cells) m.set(cellKey(r.ourSku, s.step, c.date), c)
    return m
  }
  const was = index(before), now = index(after)
  const out: BatchPatch[] = []
  for (const key of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const b = was.get(key), a = now.get(key)
    if ((b?.plannedUnits ?? 0) === (a?.plannedUnits ?? 0) && (b?.assignees ?? []).join('\n') === (a?.assignees ?? []).join('\n')) continue
    out.push({ ...parseCellKey(key), plannedUnits: b?.plannedUnits ?? 0, assignees: [...(b?.assignees ?? [])] })
  }
  return out
}
```

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `cd frontend && npm test`
Expected: PASS (both files).

The clear test expects the cell with an actual to still get a patch; the server keeps `doneUnits`, as Task 7's clear test asserts. `kept` only drives the toast wording.

- [ ] **Step 6: `SelectionBar.tsx`**

```tsx
import { useState } from 'react'
import type { Person } from './types'
import { btn as b, btnPrimary, field, personChip, popover } from './ui'

interface Props {
  count: number; people: Person[]
  onEdit: () => void; onCopy: () => void; onCut: () => void; onPaste: () => void; onClear: () => void; onDone: () => void
  onAssign: (userIds: string[], replace: boolean) => void
}

// Fixed bottom bar while cells are selected. Assign opens a small picker: people → chips, replace by default.
export default function SelectionBar({ count, people, onEdit, onCopy, onCut, onPaste, onClear, onDone, onAssign }: Props) {
  const [assigning, setAssigning] = useState(false)
  const [who, setWho] = useState<string[]>([])
  const [replace, setReplace] = useState(true)
  const names = new Map(people.map(p => [p.userId, p.name]))
  return (
    <>
      {assigning && (
        <div role="dialog" aria-label="Assign people to selected cells"
          className={`${popover} fixed bottom-20 left-1/2 z-50 flex w-[260px] -translate-x-1/2 flex-col gap-2.5 p-3.5 print:hidden`}>
          <div className="font-display text-sm font-bold">Assign people to {count} cell{count === 1 ? '' : 's'}</div>
          <select className={field} aria-label="Add a person" value=""
            onChange={e => e.target.value && setWho(w => [...w, e.target.value])}>
            <option value="">{who.length ? 'Add another person…' : 'Choose a person…'}</option>
            {people.filter(p => !who.includes(p.userId)).map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}
          </select>
          <div className="flex flex-wrap gap-1.5">
            {who.map(u => <button key={u} type="button" onClick={() => setWho(w => w.filter(x => x !== u))} className={personChip}>{names.get(u)} ×</button>)}
          </div>
          <label className="flex items-center gap-1.5 text-xs font-bold text-ink-soft">
            <input type="checkbox" className="accent-accent" checked={replace} onChange={e => setReplace(e.target.checked)} /> Replace people already assigned
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={b} onClick={() => setAssigning(false)}>Cancel</button>
            <button type="button" className={btnPrimary}
              onClick={() => { onAssign(who, replace); setAssigning(false); setWho([]) }}>Assign</button>
          </div>
        </div>
      )}
      <div role="toolbar" aria-label="Selected cells"
        className={`${popover} fixed bottom-[calc(16px+env(safe-area-inset-bottom,0px))] left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-1.5 px-2.5 py-2 print:hidden`}>
        <span className="px-1 text-xs font-bold">{count} cell{count === 1 ? '' : 's'} selected</span>
        {count === 1 && <button type="button" className={b} onClick={onEdit}>Edit</button>}
        <button type="button" className={b} onClick={() => setAssigning(true)}>Assign people…</button>
        <button type="button" className={b} onClick={onCut} title="Ctrl/Cmd+X">Cut</button>
        <button type="button" className={b} onClick={onCopy} title="Ctrl/Cmd+C">Copy</button>
        <button type="button" className={b} onClick={onPaste} title="Ctrl/Cmd+V — also pastes from Excel">Paste</button>
        <button type="button" className={b} onClick={onClear} title="Delete">Clear</button>
        <button type="button" className={b} onClick={onDone} aria-label="Clear selection">✕</button>
      </div>
    </>
  )
}
```

- [ ] **Step 7: `CopyWeek.tsx`** (Decision 7)

```tsx
import { useState } from 'react'
import { addDays, fmtDayMonth } from './dates'
import { btn, btnPrimary, popover } from './ui'

interface Props { start: string; dates: string[]; onCopy: (withCounts: boolean, replace: boolean) => void }

// "Copy last week": the 7 days before the window → the window, same weekday to same weekday, on the
// server (Decision 7). Counts default ON: the point is to start from last week's plan and only edit it.
// Actuals are never copied.
export default function CopyWeek({ start, dates, onCopy }: Props) {
  const [open, setOpen] = useState(false)
  const [counts, setCounts] = useState(true)
  const [replace, setReplace] = useState(false)
  const box = 'flex items-center gap-1.5 text-xs font-bold text-ink-soft'
  return (
    <span className="relative">
      <button type="button" className={btn} aria-expanded={open} onClick={() => setOpen(o => !o)}>⧉ Copy last week…</button>
      {open && (
        <span role="dialog" aria-label="Copy last week" className={`${popover} absolute right-0 top-[calc(100%+6px)] z-50 flex w-[300px] flex-col gap-2.5 p-3.5`}>
          <span className="text-xs leading-relaxed text-ink-soft">
            Copy the plan of <b className="text-ink">{fmtDayMonth(addDays(start, -7))} – {fmtDayMonth(addDays(start, -1))}</b> into{' '}
            <b className="text-ink">{fmtDayMonth(dates[0])} – {fmtDayMonth(dates[6])}</b>, same weekday to same weekday. Days before today are skipped.
          </span>
          <label className={box}><input type="checkbox" className="accent-accent" checked={counts} onChange={e => setCounts(e.target.checked)} /> Copy counts too (otherwise people only)</label>
          <label className={box}><input type="checkbox" className="accent-accent" checked={replace} onChange={e => setReplace(e.target.checked)} /> Overwrite cells already planned</label>
          <span className="text-[11px] text-ink-faint">Actual counts are never copied.</span>
          <span className="flex justify-end gap-2">
            <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={btnPrimary} onClick={() => { onCopy(counts, replace); setOpen(false) }}>Copy</button>
          </span>
        </span>
      )}
    </span>
  )
}
```

- [ ] **Step 8: Wire into `TaskPlannerPage.tsx`**

Imports:

```tsx
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { apiGet, apiPatch, apiPost, apiPut } from '../api/client'
import Card from '../ui/Card'
import SelectionBar from './SelectionBar'
import CopyWeek from './CopyWeek'
import { assignPatches, clearPatches, copyBlock, parseTsv, pastePatches, rectKeys, type BatchPatch, type Block } from './bulk'
import { errorText, gridRows, hasWork, parseCellKey, visibleProducts, type Filter } from './view'
import { btn, btnPrimary, eyebrow, field, popover } from './ui'   // replaces Task 10's './ui' import (adds btnPrimary)
import type { CopyWeekResult, Step } from './types'
```
(also add `undoPatches` to the `./bulk` import and `cellOf` to the `./view` import.)

**Undo + the confirmation message** (Decision 9). The toast gains an Undo button, so the page's `setToast(x)` calls from Tasks 10–11 become `say(x)` (plain) or `say(x, true)` (undoable):

```tsx
  const [toastUndo, setToastUndo] = useState(false)
  const say = (text: string, undoable = false) => { setToast(text); setToastUndo(undoable) }

  // What each change overwrote, newest last. A bulk change keeps the plan + people of the cells it
  // changed; a cell edit keeps the whole cell (actual included). Dropped when the window moves.
  type CellBody = { ourSku: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null; assignees: string[] }
  type UndoEntry = { label: string; patches: BatchPatch[] } | { label: string; cell: CellBody }
  const undoStack = useRef<UndoEntry[]>([])
  const remember = (e: UndoEntry) => { undoStack.current = [...undoStack.current.slice(-19), e] }
  const rememberDiff = (label: string, before: PlannerResponse, after: PlannerResponse | null) => {
    const patches = after ? undoPatches(before.products, after.products) : []
    if (patches.length) remember({ label, patches })
    return patches.length > 0
  }
  const undo = async () => {
    const e = undoStack.current.pop()
    if (!e) { say('Nothing to undo'); return }
    try {
      if ('cell' in e) await apiPut('/planner/cells', e.cell)
      else for (let i = 0; i < e.patches.length; i += 500) await apiPost('/planner/cells/batch', { cells: e.patches.slice(i, i + 500) })
      await reload()
      say(`Undid ${e.label}${undoStack.current.length ? ` · ${undoStack.current.length} more to undo` : ''}`)
    } catch (err) { setErr(errorText(err)) }
  }
```

Task 11's `saveCell` now remembers the cell before saving it:

```tsx
  const saveCell = async (v: { plannedUnits: number; doneUnits: number | null; assignees: string[] }) => {
    if (!editing || !data) return
    const at = parseCellKey(editing.key)
    const row = data.products.find(r => r.ourSku === at.ourSku)
    const c = row && cellOf(row, at.step, at.date)
    setSaving(true)
    try {
      await apiPut('/planner/cells', { ...at, ...v })
      remember({ label: 'the cell edit', cell: { ...at, plannedUnits: c?.plannedUnits ?? 0, doneUnits: c?.doneUnits ?? null, assignees: c?.assignees ?? [] } })
      await reload()
      closeEditor()
    } catch (e) { setErr(errorText(e)) } finally { setSaving(false) }
  }
```

State, derived rows, and actions (after `rows` is computed):

```tsx
  const anchor = useRef<string | null>(null)   // fixed corner of a Shift selection
  const cursor = useRef<string | null>(null)   // the cell the arrow keys move from
  const clip = useRef<{ block: Block; tsv: string } | null>(null)
  const isOpen = useCallback((s: string) => open.has(s), [open])
  const vRows = useMemo(() => gridRows(rows, isOpen, false, data?.dates ?? []), [rows, isOpen, data?.dates])

  const onCellClick = (key: string, e: MouseEvent<HTMLButtonElement>) => {
    // A second plain click on the one selected cell opens it (Task 11).
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && selected.size === 1 && selected.has(key)) { openEditor(key, e.currentTarget.getBoundingClientRect()); return }
    cursor.current = key
    if (e.shiftKey && anchor.current) { setSelected(rectKeys(vRows, data!.dates, anchor.current, key)); return }
    anchor.current = key
    if (e.ctrlKey || e.metaKey) setSelected(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n })
    else setSelected(new Set([key]))
  }

  // One request per ≤500 cells; the server reports any cell it refused (unticked step, off-roster person…).
  const runBatch = async (patches: BatchPatch[], done: string, label: string) => {
    if (!patches.length || !data) { say(done); return }
    const before = data
    try {
      let rejected = 0
      for (let i = 0; i < patches.length; i += 500) {
        const r = await apiPost<{ applied: number; skipped: unknown[] }>('/planner/cells/batch', { cells: patches.slice(i, i + 500) })
        rejected += r.skipped.length
      }
      const undoable = rememberDiff(label, before, await reload())
      say(`${done}${rejected ? ` · ${rejected} refused` : ''}`, undoable)
    } catch (e) { setErr(errorText(e)) }
  }
  const plural = (n: number) => `${n} cell${n === 1 ? '' : 's'}`
  const copySel = () => {
    const r = data && copyBlock(data.products, vRows, data.dates, selected)
    if (!r) return
    clip.current = { block: r.block, tsv: r.tsv }
    navigator.clipboard?.writeText(r.tsv).catch(() => { /* blocked: the in-page copy still works */ })
    say(`Copied ${plural(r.count)} — counts and people`)
  }
  const paste = (block: Block, withPeople: boolean) => {
    if (!data || !selected.size) { say('Select where to paste first'); return }
    const { patches, skipped } = pastePatches(vRows, data.dates, selected, block, withPeople)
    void runBatch(patches, `Pasted ${plural(patches.length)}${withPeople ? ' with people' : ' (counts only)'}${skipped ? ` · ${skipped} didn't fit the visible grid` : ''}`, 'the paste')
  }
  const clearSel = () => {
    if (!data) return
    const { patches, kept } = clearPatches(data.products, selected)
    void runBatch(patches, `Cleared ${plural(patches.length)}${kept ? ` · kept the actual count on ${kept}` : ''}`, 'the clear')
  }
  // Cut = copy, then clear straight away (actuals stay, as with Clear). Ctrl/Cmd+V puts it wherever it
  // goes; Undo brings it back. Two undo steps if both cut and paste are undone — each is its own change.
  const cutSel = () => {
    if (!data || !copyBlock(data.products, vRows, data.dates, selected)) return
    copySel()
    const { patches, kept } = clearPatches(data.products, selected)
    void runBatch(patches, `Cut ${plural(patches.length)} — select where they go and press Ctrl/Cmd+V${kept ? ` · kept the actual count on ${kept}` : ''}`, 'the cut')
  }
  // Last week's plan → this window (Decision 7). The server builds and checks the patches; the toast
  // says what it left alone, so a partial copy never looks like a complete one.
  const copyWeek = async (withCounts: boolean, replace: boolean) => {
    if (!data) return
    const before = data
    try {
      const r = await apiPost<CopyWeekResult>('/planner/copy-week', { from: addDays(data.start, -7), to: data.start, withCounts, replace })
      const undoable = rememberDiff('the copy from last week', before, await reload())
      const notes = [
        r.kept ? `${r.kept} already planned, left as is` : '',
        r.past ? `${r.past} on past days skipped` : '',
        r.notInPlan ? `${r.notInPlan} for products with no open orders skipped` : '',
        r.skipped.length ? `${r.skipped.length} refused (person left or step unticked)` : '',
      ].filter(Boolean)
      say(`Copied ${plural(r.applied)} from last week${notes.length ? ` · ${notes.join(' · ')}` : ''}`, undoable)
    } catch (e) { setErr(errorText(e)) }
  }
  const windowEmpty = !!data && !data.products.some(r => r.steps.some(s => s.on && s.cells.some(hasWork)))
```

Replace the keyboard effect with one that also handles Ctrl/Cmd+C, Delete/Backspace and the arrow keys, plus a `paste` listener. Add at module level:

```tsx
const ARROWS: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }
```

and to `planner.css`, so an arrow-scrolled cell lands clear of the sticky header row and product column:

```css
.planner-slot { scroll-margin: 76px 8px 8px 250px; }
```

The rest of this effect: The page cannot read the clipboard on its own, so paste arrives as an event. If the text is exactly what MFlow copied, paste with people; anything else is a spreadsheet block, counts only.

```tsx
  useEffect(() => {
    const typing = () => { const t = document.activeElement as HTMLElement | null; return !!t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) }
    const onKey = (e: KeyboardEvent) => {
      if (editing || typing()) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); void undo() }   // inputs keep their own undo (typing() above)
      else if (mod && e.key.toLowerCase() === 'c' && selected.size) { e.preventDefault(); copySel() }
      else if (mod && e.key.toLowerCase() === 'x' && selected.size) { e.preventDefault(); cutSel() }
      else if (e.key === 'Escape') setSelected(new Set())
      else if (ARROWS[e.key] && !mod && selected.size && data) {
        // Spreadsheet movement: arrows move the selection, Shift+arrows grow a block from the anchor.
        // Only while something is selected, so arrows still scroll the page otherwise.
        e.preventDefault()
        const next = stepKey(vRows, data.dates, cursor.current ?? anchor.current, ...ARROWS[e.key])
        if (!next) return
        cursor.current = next
        if (e.shiftKey && anchor.current) setSelected(rectKeys(vRows, data.dates, anchor.current, next))
        else { anchor.current = next; setSelected(new Set([next])) }
        const el = document.querySelector<HTMLElement>(`[data-cell="${CSS.escape(next)}"]`)
        el?.focus({ preventScroll: true })
        el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) { e.preventDefault(); clearSel() }
      else if (e.key === 'Enter' && selected.size === 1) { e.preventDefault(); openEditor([...selected][0]) }
      else if (/^[0-9]$/.test(e.key) && !mod && !e.altKey && selected.size === 1) { e.preventDefault(); openEditor([...selected][0], undefined, e.key) }
    }
    const onPaste = (e: ClipboardEvent) => {
      if (editing || typing() || !selected.size) return
      const text = e.clipboardData?.getData('text/plain') ?? ''
      e.preventDefault()
      if (clip.current && text.trim() === clip.current.tsv.trim()) paste(clip.current.block, true)
      else if (text.trim()) paste(parseTsv(text), false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('paste', onPaste)
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('paste', onPaste) }
  })   // re-binds each render so the handlers see current state
```

JSX changes:
- `onCellClick={onCellClick}` on `<PlanGrid>`.
- In the date bar, before the "‹" button: `<CopyWeek key={data.start} start={data.start} dates={data.dates} onCopy={(c, r) => void copyWeek(c, r)} />`
- Directly above the date bar, the weekly starting point. It shows only when nothing is planned in this window yet and last week had a plan, so it disappears as soon as the copy (or any typing) lands:

```tsx
        {windowEmpty && data.lastWeekHasPlan && (
          <Card className="mb-2.5 flex flex-wrap items-center gap-3 px-4 py-3 print:hidden">
            <span className="text-sm">
              <b>Nothing planned for {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} yet.</b>{' '}
              <span className="text-ink-faint">Start from last week's plan and edit what changed.</span>
            </span>
            <button type="button" className={`${btnPrimary} ml-auto`} onClick={() => void copyWeek(true, false)}>Copy last week's plan</button>
          </Card>
        )}
```
- Before the toast:

```tsx
      {selected.size > 0 && !editing && (
        <SelectionBar count={selected.size} people={data.people}
          onEdit={() => openEditor([...selected][0])} onCopy={copySel} onCut={cutSel}
          onPaste={() => clip.current ? paste(clip.current.block, true) : say('Copy some cells first, or press Ctrl+V to paste from Excel')}
          onClear={clearSel} onDone={() => setSelected(new Set())}
          onAssign={(who, replace) => void runBatch(assignPatches(selected, who, replace), `${replace ? 'Set' : 'Added'} ${who.length ? `${who.length} ${who.length === 1 ? 'person' : 'people'}` : 'nobody'} on ${plural(selected.size)}`, 'the assignment')} />
      )}
```

Collapsing a product or changing filters can leave keys selected that are no longer visible. `box()` ignores keys that aren't in `vRows`, so they are never written. Also add `useEffect(() => { setSelected(new Set()); undoStack.current = [] }, [data?.start])` so moving the window drops the selection and the undo history (undo only touches what is on screen).

The toast (from Task 10) gets the Undo button and stays up longer when it has one. Replace its effect and JSX:

```tsx
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toastUndo ? 6000 : 2600)
    return () => clearTimeout(t)
  }, [toast, toastUndo])
```

```tsx
      {toast && (
        <div role="status" aria-live="polite" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] left-1/2 z-50 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2.5 rounded-full bg-ink py-2 pl-4 pr-2 text-xs font-bold text-canvas shadow-xl print:hidden">
          <span>{toast}</span>
          {toastUndo && <button type="button" className="rounded-full px-2.5 py-1 text-accent-soft hover:bg-canvas/15" onClick={() => { setToast(null); void undo() }}>Undo</button>}
        </div>
      )}
```

- [ ] **Step 9: Build + tests**

Run: `cd frontend && npm test && npm run build`
Expected: tests PASS, build succeeds.

- [ ] **Step 10: Commit**

```bash
git add frontend/package.json frontend/package-lock.json frontend/src/planner
git commit -m "feat(planner): spreadsheet bulk entry — select, copy/paste (Excel), assign, clear, copy last week, undo"
```

---

## Slice D: day sheet, print

### Task 13: DEFERRED (Decision 2) — Needs Attention strip

> **Do not build in this round.** Design kept for when the strip returns; it also needs Task 5, `PlannerView`, `attention` in the GET payload and `POST /seen` back.

**Files:**
- Create: `frontend/src/planner/AttentionStrip.tsx`
- Modify: `frontend/src/planner/TaskPlannerPage.tsx`
- Test: `npm run build`; Task 18 checks the heading filter, jump, "+N more" and Mark seen

**Interfaces:**
- Consumes: `data.attention` (Task 6); `POST /api/planner/seen` (Task 8).
- Produces: `AttentionStrip` props `{ groups: AttentionGroup[]; active: AttentionKey | null; onFilter(k: AttentionKey | null): void; onJump(ourSku: string): void; onSeen(keys: string[] | 'all'): void }`.

- [ ] **Step 1: `AttentionStrip.tsx`**

```tsx
import { useState } from 'react'
import Card from '../ui/Card'
import type { AttentionGroup, AttentionKey, Sev } from './types'
import { btn as small } from './ui'

const EDGE: Record<Sev, string> = { bad: 'border-l-bad', warn: 'border-l-warn', info: 'border-l-accent' }
const NUM: Record<Sev, string> = { bad: 'text-bad', warn: 'text-warn', info: 'text-accent-ink' }

interface Props {
  groups: AttentionGroup[]; active: AttentionKey | null
  onFilter: (k: AttentionKey | null) => void; onJump: (ourSku: string) => void; onSeen: (keys: string[] | 'all') => void
}

// Computed from the plan, attendance and Sales Orders — nothing generated. A heading filters the grid
// to its products; a line jumps to (and expands) its product.
export default function AttentionStrip({ groups, active, onFilter, onJump, onSeen }: Props) {
  const [more, setMore] = useState<Set<AttentionKey>>(new Set())
  if (!groups.length) {
    return <Card className="px-4 py-3.5 text-sm font-bold text-good-ink print:hidden">✓ Nothing needs attention. Every order is covered and every past day has its actual count.</Card>
  }
  return (
    <Card aria-label="Needs attention" className="flex flex-col gap-3 px-4 py-3.5 print:hidden">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-display text-lg font-bold tracking-tight">Needs attention</h2>
        <span className="text-xs text-ink-faint">Worked out from this plan, attendance and Sales Orders · click a line to jump to the product</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3">
        {groups.map(g => {
          const all = more.has(g.key), list = all ? g.items : g.items.slice(0, 4)
          return (
            <div key={g.key} className={`flex min-w-0 flex-col gap-1.5 rounded-xl border-l-[3px] bg-surface-alt px-3 py-2.5 ${EDGE[g.sev]} ${active === g.key ? 'outline-2 outline-accent' : ''}`}>
              <div className="flex items-center justify-between gap-2">
                <button type="button" aria-pressed={active === g.key} title="Show only these products" onClick={() => onFilter(active === g.key ? null : g.key)}
                  className="flex flex-1 justify-between gap-2 text-left font-display text-[13px] font-semibold hover:underline">
                  {g.title}<span className={`rounded-full bg-surface px-2 font-mono text-xs font-bold ${NUM[g.sev]}`}>{g.items.length}</span>
                </button>
                {g.key === 'chg' && <button type="button" className={small} onClick={() => onSeen('all')}>Mark all seen</button>}
              </div>
              <ul className="flex flex-col gap-1 text-[12.5px]">
                {list.map((it, i) => (
                  <li key={i} className={it.sev === 'bad' ? 'font-semibold text-bad' : ''}>
                    {it.kind && <b>{it.kind} </b>}
                    {it.ourSku ? <button type="button" className="text-left underline decoration-line underline-offset-2 hover:decoration-current" onClick={() => onJump(it.ourSku!)}>{it.text}</button> : it.text}
                    {it.seenKey && <> <button type="button" className={small} onClick={() => onSeen([it.seenKey!])}>Mark seen</button></>}
                  </li>
                ))}
              </ul>
              {g.items.length > 4 && (
                <button type="button" className={`${small} self-start`} onClick={() => setMore(m => { const n = new Set(m); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n })}>
                  {all ? 'Show less' : `+${g.items.length - 4} more`}
                </button>
              )}
            </div>
          )
        })}
      </div>
    </Card>
  )
}
```

- [ ] **Step 2: Wire into the page**

Imports: `AttentionStrip`, and `type AttentionKey` from `./types`.

State and handlers:

```tsx
  const [stripFilter, setStripFilter] = useState<AttentionKey | null>(null)
  const [pulse, setPulse] = useState<string | null>(null)

  const only = useMemo(() => {
    if (!data || !stripFilter) return null
    return new Set((data.attention.find(g => g.key === stripFilter)?.items ?? []).map(i => i.ourSku).filter((s): s is string => !!s))
  }, [data, stripFilter])

  const jump = (ourSku: string) => {
    setOpen(o => new Set(o).add(ourSku)); setQuery(''); setFilter('all'); setPulse(ourSku)
  }
  useEffect(() => {
    if (!pulse) return
    document.getElementById(`p-${pulse}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const t = setTimeout(() => setPulse(null), 1600)
    return () => clearTimeout(t)
  }, [pulse])

  const seen = async (keys: string[] | 'all') => {
    try { await apiPost('/planner/seen', keys === 'all' ? { all: true } : { keys }); await reload() }
    catch (e) { setErr(errorText(e)) }
  }
```

Change the `rows` memo to `visibleProducts(data, { query, filter, only, condensed: false })`, with `only` in its deps. While a heading filter is active, every product it lists is shown expanded. Change `isOpen` to `useCallback((s: string) => !!only || open.has(s), [open, only])`.

JSX: below the header, add `<AttentionStrip groups={data.attention} active={stripFilter} onFilter={k => { setStripFilter(k); setFilter('all') }} onJump={jump} onSeen={seen} />`. Above the date bar, add the banner:

```tsx
        {stripFilter && (
          <div className="mb-2.5 flex flex-wrap items-center gap-2 rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent-ink print:hidden">
            Showing only: <b>{data.attention.find(g => g.key === stripFilter)?.title ?? ''}</b> · {rows.length} product{rows.length === 1 ? '' : 's'}
            <button type="button" className={`${btn} ml-auto`} onClick={() => setStripFilter(null)}>✕ Clear</button>
          </div>
        )}
```

Pass `pulse={pulse}` to `<PlanGrid>`. If a strip group empties after a reload (for example, after Mark all seen), `only` becomes an empty set and the grid would show "No products match". So clear it as well: `useEffect(() => { if (stripFilter && data && !data.attention.some(g => g.key === stripFilter)) setStripFilter(null) }, [data, stripFilter])`.

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: success.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/planner
git commit -m "feat(planner): Needs Attention strip — heading filter, jump, mark seen"
```

### Task 14: Day sheet tab + worker "My Day"

**Files:**
- Create: `frontend/src/planner/DaySheet.tsx`, `frontend/src/planner/MyDayPage.tsx`
- Modify: `frontend/src/planner/TaskPlannerPage.tsx` (tabs), `frontend/src/App.tsx` (`/my-day`), `frontend/src/nav/navItems.ts`
- Test: `npm run build`; Task 18 checks it as a manager and as a packer

**Interfaces:**
- Consumes: `GET /api/planner/day-sheet`, `GET /api/planner/my-day` (Task 8).
- Produces: `DaySheet` props `{ dates: string[]; today: string; date: string; onDate(d: string): void }`; default export `MyDayPage`; shared `TaskLine` (one task line, reused by both).

- [ ] **Step 1: `DaySheet.tsx`**

```tsx
import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { STEP_LABEL, type DaySheetPerson, type DayTask } from './types'
import { fmtDayMonth } from './dates'
import { btnPrimary, field } from './ui'

export function TaskLine({ t }: { t: DayTask }) {
  return (
    <li><b className="font-mono">{t.plannedUnits}</b> · {STEP_LABEL[t.step]} <span className="text-ink-soft print:text-black">— {t.displayName}{t.with.length ? ` (with ${t.with.join(', ')})` : ''}</span></li>
  )
}

interface Props { dates: string[]; today: string; date: string; onDate: (d: string) => void }

// The same plan read by person. Everyone shows on screen; people with no work don't print.
export default function DaySheet({ dates, today, date, onDate }: Props) {
  const [people, setPeople] = useState<DaySheetPerson[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setPeople(null)
    apiGet<{ people: DaySheetPerson[] }>(`/planner/day-sheet?date=${date}`)
      .then(r => { if (live) { setPeople(r.people); setErr(null) } })
      .catch(() => { if (live) setErr('Could not load the day sheet.') })
    return () => { live = false }
  }, [date])
  const options = dates.includes(date) ? dates : [date, ...dates]
  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-2.5">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight">Day sheet · {fmtDayMonth(date)} {date.slice(0, 4)}</h2>
          <p className="text-xs text-ink-faint print:hidden">One card per person. Hand it out at the start of the shift.</p>
        </div>
        <div className="flex gap-2 print:hidden">
          <select className={field} aria-label="Day" value={date} onChange={e => onDate(e.target.value)}>
            {options.map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === today ? ' (today)' : ''}</option>)}
          </select>
          <button type="button" className={btnPrimary} onClick={() => window.print()}>Print day sheet</button>
        </div>
      </div>
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
      {!people && !err && <p className="mt-3 text-sm text-ink-soft">Loading…</p>}
      <div className="mt-3.5 grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3.5">
        {people?.map(p => (
          <div key={p.userId} className={`day-card flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface p-3.5 shadow-sm backdrop-blur-lg ${p.tasks.length ? '' : 'empty text-ink-faint'}`}>
            <h3 className="m-0 flex justify-between gap-2 font-display text-base font-bold">
              {p.name} <small className="font-sans text-xs font-medium text-ink-soft print:text-black">{p.tasks.length ? `${p.tasks.length} task${p.tasks.length > 1 ? 's' : ''}` : 'no work planned'}</small>
            </h3>
            {p.tasks.length > 0 && <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-[18px] text-[13px]">{p.tasks.map((t, i) => <TaskLine key={i} t={t} />)}</ol>}
          </div>
        ))}
      </div>
      <div className="mt-2 hidden gap-10 text-xs print:flex">
        <span className="min-w-[180px] border-t border-black pt-1">Planned by</span>
        <span className="min-w-[180px] border-t border-black pt-1">Supervisor</span>
      </div>
    </section>
  )
}
```

- [ ] **Step 2: Tabs in `TaskPlannerPage.tsx`**

Import `SegmentedControl` from `../ui/SegmentedControl` and `DaySheet`. Add state:

```tsx
  const [tab, setTab] = useState<'grid' | 'sheet'>('grid')
  const [sheetDate, setSheetDate] = useState<string | null>(null)
```

In the header's right side:

```tsx
        <SegmentedControl options={[{ value: 'grid', label: 'Plan grid' }, { value: 'sheet', label: 'Day sheet' }]} value={tab} onChange={v => { setTab(v); setEditing(null); setSelected(new Set()) }} />
```

Wrap the grid `<section>` in `{tab === 'grid' && (…)}` and add:

```tsx
      {tab === 'sheet' && (
        <DaySheet dates={data.dates} today={data.today} date={sheetDate ?? (data.dates.includes(data.today) ? data.today : data.dates[0])} onDate={setSheetDate} />
      )}
```

Pass `onDaySheet={d => { setSheetDate(d); setTab('sheet'); setSelected(new Set()) }}` to `<PlanGrid>`. Gate the `SelectionBar` and keyboard/paste handlers on `tab === 'grid'` as well: add `tab !== 'grid' ||` to the early return in both handlers.

- [ ] **Step 3: `MyDayPage.tsx`**

```tsx
import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import type { DayTask } from './types'
import { addDays, fmtDayMonth } from './dates'
import { TaskLine } from './DaySheet'
import { btn } from './ui'

// A floor worker's own assignments for a day. Read-only; the server only ever returns the caller's.
export default function MyDayPage() {
  const [date, setDate] = useState<string | null>(null)
  const [tasks, setTasks] = useState<DayTask[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    apiGet<{ date: string; tasks: DayTask[] }>(`/planner/my-day${date ? `?date=${date}` : ''}`)
      .then(r => { if (live) { setTasks(r.tasks); setErr(null); if (!date) setDate(r.date) } })
      .catch(() => { if (live) setErr('Could not load your day.') })
    return () => { live = false }
  }, [date])
  return (
    <div className="mx-auto flex max-w-md flex-col gap-3 px-4 py-5">
      <h1 className="font-display text-xl font-bold tracking-tight">My day</h1>
      {date && (
        <div className="flex items-center gap-2">
          <button type="button" className={btn} aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>‹</button>
          <span className="flex-1 text-center font-display text-sm font-bold">{fmtDayMonth(date)}</span>
          <button type="button" className={btn} aria-label="Next day" onClick={() => setDate(addDays(date, 1))}>›</button>
        </div>
      )}
      {err && <p className="text-xs text-bad">{err}</p>}
      {tasks && (tasks.length
        ? <ol className="flex list-decimal flex-col gap-2 rounded-2xl border border-line bg-surface p-4 pl-8 text-sm shadow-sm backdrop-blur-lg">{tasks.map((t, i) => <TaskLine key={i} t={t} />)}</ol>
        : <p className="rounded-2xl border border-line bg-surface p-4 text-sm text-ink-faint shadow-sm backdrop-blur-lg">Nothing planned for you on this day.</p>)}
    </div>
  )
}
```

- [ ] **Step 4: Route + nav.** In `App.tsx`: `const MyDayPage = lazy(() => import('./planner/MyDayPage'))` and `<Route path="/my-day" element={<MyDayPage />} />` next to `/task-planner`. In `navItems.ts` `My Work`, after `My Tasks`:

```ts
      // The worker's own Task Planner assignments for a day (read-only).
      { label: 'My Day Plan', path: '/my-day', icon: ClipboardCheck, roles: ALL_ROLES },
```

- [ ] **Step 5: Build, then commit**

Run: `cd frontend && npm run build`
Expected: success.

```bash
git add frontend/src/planner frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(planner): day sheet tab + worker My Day page"
```

### Task 15: Print: condensed plan + per-person day sheet

**Files:**
- Modify: `frontend/src/planner/planner.css` (append print rules), `frontend/src/planner/TaskPlannerPage.tsx` (Print plan), `frontend/src/components/AppShell.tsx` (`print:hidden` on the top `<header>` and on `<AmbientBlobs />`'s wrapper; if `AmbientBlobs` renders its own root, add `print:hidden` to that root in `ui/AmbientBlobs.tsx`)
- Test: `npm run build`; Task 18 takes a print-preview screenshot (Playwright `page.emulateMedia({ media: 'print' })`)

- [ ] **Step 1: Append print rules to `planner.css`**

```css
@media print {
  @page { size: A4 landscape; margin: 10mm; }
  body { background: #fff !important; color: #000 !important; }
  .planner-grid-scroll { overflow: visible !important; max-height: none !important; border-radius: 0 !important; border: 0 !important; }
  .planner-table { min-width: 0 !important; font-size: 11px !important; }
  .planner-table thead { display: table-header-group; }            /* header row repeats on every page */
  .planner-product { break-inside: avoid; page-break-inside: avoid; } /* a product never splits across pages */
  .planner-table th, .planner-table td { position: static !important; background: #fff !important; color: #000 !important; border: 1px solid #999 !important; box-shadow: none !important; }
  .planner-slot { border: 0 !important; background: none !important; color: #000 !important; min-height: 0 !important; padding: 2px !important; outline: 0 !important; box-shadow: none !important; }
  .planner-slot span span { background: none !important; border: 1px solid #000; color: #000 !important; }
  .planner-flag, .planner-flag.missed { background: #000 !important; outline: 0 !important; }
  .day-card { break-inside: avoid; border: 1px solid #000 !important; border-radius: 0 !important; background: #fff !important; }
  .day-card.empty { display: none !important; }
}
```

- [ ] **Step 2: Print plan in the page**

```tsx
  const [condensed, setCondensed] = useState(false)
  useEffect(() => {
    const after = () => setCondensed(false)
    window.addEventListener('afterprint', after)
    return () => window.removeEventListener('afterprint', after)
  }, [])
  // Print = the condensed grid: drops days, steps and products with no assignment. Render it, then print.
  const printPlan = () => { setEditing(null); setSelected(new Set()); setCondensed(true); requestAnimationFrame(() => requestAnimationFrame(() => window.print())) }
```

- `rows` memo: pass `condensed` (and add it to deps). With `condensed: true`, `visibleProducts` ignores search, filter and strip.
- `isOpen`: `(s) => condensed || !!only || open.has(s)`.
- `<PlanGrid condensed={condensed} …>`.
- Toolbar: add `<button type="button" className={`${btnPrimary} print:hidden`} onClick={printPlan}>Print plan</button>` at the right end of the toolbar row.
- Above the date bar: `<h2 className="hidden font-display text-lg font-semibold print:block">Task plan · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} {data.dates[6].slice(0, 4)}</h2>`.

- [ ] **Step 3: Hide app chrome in print.** In `AppShell.tsx`, add `print:hidden` to the sticky `<header …>` className, and to `<AmbientBlobs />` (or its root element).

- [ ] **Step 4: Build, then commit**

Run: `cd frontend && npm run build`
Expected: success.

```bash
git add frontend/src/planner frontend/src/components/AppShell.tsx frontend/src/ui/AmbientBlobs.tsx
git commit -m "feat(planner): print — condensed A4 landscape plan, per-person day sheet"
```

---

## Slice E: catalog gaps that protect the grouping

### Task 16: "Our SKU code" becomes a dropdown of existing codes + "Add new"

Today the box is free text, in two places: the SKU Catalog card (which is also where a pending SKU is confirmed) and the "+ Add SKU manually" form. A typo like `MS-SHARBATI-1K` silently creates a separate planner row. Fix it on both sides:
- **UI:** a picker over the existing codes, plus "＋ Add a new code…".
- **Server:** codes are normalised (trim, upper-case, no spaces) and must look like `MS-SHARBATI-1KG`. A code that doesn't exist yet is refused unless the request says `newOurSku: true`. This stops a typo arriving by any path.

**Files:**
- Modify: `backend/src/routes/skuCatalog.ts` (new `GET /our-skus`; `POST /` and `PATCH /:id` use `checkOurSku`)
- Modify: `backend/src/test-sku-catalog-create.ts` (the two creates of a brand-new code now send `newOurSku: true`)
- Create: `backend/src/test-sku-catalog-our-sku.ts`, `frontend/src/catalog/OurSkuPicker.tsx`
- Modify: `frontend/src/catalog/SkuCatalogPage.tsx`

**Interfaces:**
- Produces: `GET /api/sku-catalog/our-skus` → `{ code: string; label: string; count: number }[]` (managers). `normalizeOurSku(raw: unknown): string | null`. `checkOurSku(orgId, code, isNew): Promise<null | 'invalid_our_sku' | 'unknown_our_sku'>`. `OurSkuPicker` props `{ value: string | null; codes: OurSkuOption[]; onChange(code: string | null, isNew: boolean): void; className?: string }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-sku-catalog-our-sku.ts
import { describe, it, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import { as, expectDenied } from './test/http'

const ORG = 'sku-our-sku'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm' }

describe('our SKU code guard', () => {
  beforeEach(async () => {
    await connectDB()
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'A1', ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G2', clientSku: 'B1', ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati Atta 1kg', status: 'confirmed' })
    await ClientSkuMapping.create({ orgId: ORG, clientGstin: 'G1', clientSku: 'P1', ourSku: null, productLabel: 'Pending thing', status: 'pending' })
    await ClientSkuMapping.create({ orgId: 'other-org', clientGstin: 'G1', clientSku: 'Z', ourSku: 'MS-OTHER', productLabel: 'x', status: 'confirmed' })
  })

  it('lists this org’s codes with a label and count; managers only', async () => {
    const r = await as(pm).get('/api/sku-catalog/our-skus')
    expect(r.body).toEqual([{ code: 'MS-SHARBATI-1KG', label: expect.any(String), count: 2 }])
    expectDenied(await as({ roles: ['packer'], orgId: ORG }).get('/api/sku-catalog/our-skus'))
  })

  it('PATCH: an unknown code (typo) is refused; normalised existing code is accepted; newOurSku creates', async () => {
    const id = (await ClientSkuMapping.findOne({ orgId: ORG, clientSku: 'P1' }))!._id
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS-SHARBATI-1K' })).body.error).toBe('unknown_our_sku')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: ' ms-sharbati-1kg ' })).status).toBe(200)
    expect((await ClientSkuMapping.findById(id))!.get('ourSku')).toBe('MS-SHARBATI-1KG')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS-RAGI-500G', newOurSku: true })).status).toBe(200)
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: 'MS RAGI/500G', newOurSku: true })).body.error).toBe('invalid_our_sku')
    expect((await as(pm).patch(`/api/sku-catalog/${id}`).send({ ourSku: '' })).status).toBe(200)          // '' still clears
  })

  it('POST: a new house SKU needs newOurSku; reusing an existing code does not', async () => {
    expect((await as(pm).post('/api/sku-catalog').send({ productLabel: 'Ragi 1kg', ourSku: 'MS-RAGI-1KG' })).body.error).toBe('unknown_our_sku')
    const ok = await as(pm).post('/api/sku-catalog').send({ productLabel: 'Ragi 1kg', ourSku: 'ms-ragi-1kg', newOurSku: true })
    expect(ok.body.ourSku).toBe('MS-RAGI-1KG')
    expect(ok.body.clientSku).toBe('MS-RAGI-1KG')
    expect((await as(pm).post('/api/sku-catalog').send({ productLabel: 'Sharbati 1kg', ourSku: 'MS-SHARBATI-1KG', clientName: 'Zepto', clientGstin: 'G9', clientSku: 'Z1' })).status).toBe(200)
  })
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-sku-catalog-our-sku.ts`
Expected: FAIL (route 404 / typo accepted).

- [ ] **Step 3: Implement in `routes/skuCatalog.ts`**

Above the routes:

```ts
// Our catalog code (ourSku) is what the Task Planner and reporting group by: two spellings of one
// product are two products. So codes are normalised, must look like MS-SHARBATI-1KG, and a code that
// does not exist yet is refused unless the caller explicitly says it is new (the picker's "Add new").
const OUR_SKU_RE = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/
export function normalizeOurSku(raw: unknown): string | null {
  const s = String(raw ?? '').toUpperCase().replace(/\s+/g, '')
  return s || null
}
export async function checkOurSku(orgId: string, code: string | null, isNew: boolean): Promise<null | 'invalid_our_sku' | 'unknown_our_sku'> {
  if (!code) return null
  if (!OUR_SKU_RE.test(code)) return 'invalid_our_sku'
  if (isNew) return null
  return (await ClientSkuMapping.exists({ orgId, ourSku: code })) ? null : 'unknown_our_sku'
}
```

Before the `/:id` routes (next to `/outsourced`):

```ts
// The picker's options: every catalog code in use, with a representative label and how many client SKUs share it.
router.get('/our-skus', requireAuth, async (_req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const rows = await ClientSkuMapping.aggregate([
    { $match: { orgId: res.locals.orgId, ourSku: { $nin: [null, ''] } } },
    { $group: { _id: '$ourSku', label: { $first: '$productLabel' }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ])
  res.json(rows.map(r => ({ code: r._id, label: r.label ?? '', count: r.count })))
})
```

In `POST /`, replace `const ourSku = String(b.ourSku ?? '').trim()` with:

```ts
  const ourSku = normalizeOurSku(b.ourSku) ?? ''
  const skuErr = await checkOurSku(res.locals.orgId, ourSku || null, b.newOurSku === true)
  if (skuErr) return res.status(skuErr === 'unknown_our_sku' ? 409 : 400).json({ error: skuErr })
```

(Keep the rest; `clientSku` still falls back to `ourSku`.) In `PATCH /:id`, replace the `ourSku` line with:

```ts
  if (typeof b.ourSku === 'string') {
    const code = normalizeOurSku(b.ourSku)                 // '' clears the alias
    const skuErr = await checkOurSku(res.locals.orgId, code, b.newOurSku === true)
    if (skuErr) return res.status(skuErr === 'unknown_our_sku' ? 409 : 400).json({ error: skuErr })
    set.ourSku = code
  }
```

In `test-sku-catalog-create.ts`, add `newOurSku: true` to the body at line 15 and to the first post at line 24. Then run `grep -ln "ourSku" backend/src/test-*.ts` and fix any other route test that creates a brand-new code the same way.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `cd backend && npx vitest run src/test-sku-catalog-our-sku.ts src/test-sku-catalog-create.ts src/test-sku-catalog-outsourced-contract.ts`
Expected: PASS.

- [ ] **Step 5: `OurSkuPicker.tsx`**

```tsx
import { useState } from 'react'

export interface OurSkuOption { code: string; label: string; count: number }
const NEW = '__new__'
const RE = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/
const norm = (s: string) => s.toUpperCase().replace(/\s+/g, '')

// Pick one of the existing catalog codes, or deliberately add a new one. A free-text box let a typo
// (MS-SHARBATI-1K) quietly become a second product in the Task Planner.
export default function OurSkuPicker({ value, codes, onChange, className = '' }: {
  value: string | null; codes: OurSkuOption[]; onChange: (code: string | null, isNew: boolean) => void; className?: string
}) {
  const known = !value || codes.some(c => c.code === value)
  const [adding, setAdding] = useState(!known)
  const [text, setText] = useState(known ? '' : value ?? '')
  const bad = text !== '' && !RE.test(text)
  return (
    <div className="flex flex-col gap-1">
      <select className={className} aria-label="Our SKU code" value={adding ? NEW : value ?? ''}
        onChange={e => {
          if (e.target.value === NEW) { setAdding(true); setText(''); return }
          setAdding(false); onChange(e.target.value || null, false)
        }}>
        <option value="">Our SKU code: none (not grouped)</option>
        {codes.map(c => <option key={c.code} value={c.code}>{c.code} · {c.label}{c.count > 1 ? ` (${c.count} SKUs)` : ''}</option>)}
        <option value={NEW}>＋ Add a new code…</option>
      </select>
      {adding && (
        <>
          <input className={className} value={text} placeholder="New code, e.g. MS-RAGI-500G" aria-label="New Our SKU code"
            onChange={e => { const t = norm(e.target.value); setText(t); if (RE.test(t)) onChange(t, true) }} />
          <span className={`text-[10px] ${bad ? 'text-bad' : 'text-ink-faint'}`}>
            {bad ? 'Letters, digits and single dashes only, e.g. MS-RAGI-500G.' : 'Only add a code for a genuinely new product. Check the list first.'}
          </span>
        </>
      )}
    </div>
  )
}
```

- [ ] **Step 6: Use it in `SkuCatalogPage.tsx`**
  - Add `newOurSku?: boolean` to the `Mapping` interface (draft-only field; the server reads it, nothing stores it).
  - Add state `const [codes, setCodes] = useState<OurSkuOption[]>([])`. In `load()`, fetch `apiGet<OurSkuOption[]>('/sku-catalog/our-skus')` alongside the existing calls and `setCodes`.
  - Card (line ~332): replace the `ourSku` `<input>` with `<div className="mt-2"><OurSkuPicker className={`${inp} w-full`} value={v.ourSku ?? null} codes={codes} onChange={(code, isNew) => edit(m._id, { ourSku: code ?? '', newOurSku: isNew })} /></div>`. The empty string clears, matching the server.
  - Add form (line ~448): replace the `<input … onChange={nf('ourSku')}>` with `<OurSkuPicker className={`${inp} w-full`} value={newSku.ourSku ?? null} codes={codes} onChange={(code, isNew) => setNewSku(s => ({ ...s, ourSku: code ?? '', newOurSku: isNew }))} />`. In `createSku`'s body, add `newOurSku: newSku.newOurSku === true`. (`setNewSku` is the existing setter behind `nf`; use whatever it is called in the file.)
  - Map the new error codes in both catch paths: `unknown_our_sku` → "That Our SKU code doesn't exist. Pick it from the list, or choose “Add a new code”." and `invalid_our_sku` → "Our SKU codes are letters, digits and dashes, e.g. MS-RAGI-500G."

- [ ] **Step 7: Build, then commit**

Run: `cd frontend && npm run build`
Expected: success.

```bash
git add backend/src/routes/skuCatalog.ts backend/src/test-sku-catalog-our-sku.ts backend/src/test-sku-catalog-create.ts frontend/src/catalog
git commit -m "feat(sku-catalog): Our SKU code picker + server guard against typo codes"
```

### Task 17: A known SKU from a new GSTIN inherits the sibling's mapping (incl. catalog code)

The spec lists this under follow-ups; it was added here on request. Today a known client SKU arriving from a new GSTIN of the same company (BLR → HYD) lands as **pending** with a fresh AI guess and no `ourSku`, so it shows in the planner as a "not in catalog" row. A GSTIN's characters 3–12 are the company's PAN, so "same PAN, same `clientSku`, already confirmed" is the same product. Copy that mapping and mark it confirmed (`confirmedBy: 'sibling-copy'`). This is what the 2026-10-15 script did with sign-off. Price differences between the two GSTINs are still caught by the existing price-discrepancy check on the PO.

**Files:**
- Modify: `backend/src/services/skuDetermination.ts` (`determineLine`)
- Test: `backend/src/test-sku-sibling-copy.ts`

**Interfaces:**
- Produces: `panOf(gstin: string): string | null`; `siblingMapping(orgId: string, clientGstin: string, clientSku: string): Promise<any | null>`. `determineLine` keeps its signature and returns `{ isNew: false }` for a sibling copy.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-sku-sibling-copy.ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import SystemFlag from './models/SystemFlag'
import { determineLine, panOf } from './services/skuDetermination'

const ORG = 'sku-sibling'
const BLR = '29AAFCG9846E1Z7', HYD = '36AAFCG9846E2ZB', OTHER = '29AAACZ8867B1Z1'

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY            // proposeMapping falls back to its heuristic
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: BLR, clientName: 'Blinkit', clientSku: '783207', ourSku: 'MS-SHARBATI-1KG',
    productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, grainVariety: 'sharbati', nlc: 50, status: 'confirmed' })
})

test('panOf', () => {
  expect(panOf(HYD)).toBe('AAFCG9846E')
  expect(panOf('INTERNAL')).toBeNull()
})

test('new GSTIN of the same company copies the confirmed sibling, catalog code included, no new_sku flag', async () => {
  const r = await determineLine(ORG, HYD, 'Blinkit', '783207', 'SHARBATI ATTA 1KG')
  expect(r.isNew).toBe(false)
  expect(r.mapping.toObject()).toMatchObject({ clientGstin: HYD, ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, grainVariety: 'sharbati', nlc: 50, status: 'confirmed', confirmedBy: 'sibling-copy' })
  expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'new_sku' })).toBe(0)
})

test('an existing PENDING row for the new GSTIN is replaced by the sibling copy', async () => {
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: HYD, clientSku: '783207', productLabel: 'AI guess', packSizeGrams: 150, status: 'pending' })
  const r = await determineLine(ORG, HYD, 'Blinkit', '783207', 'x')
  expect(r.mapping.get('status')).toBe('confirmed')
  expect(r.mapping.get('packSizeGrams')).toBe(1000)
})

test('a different company with the same SKU code is NOT a sibling', async () => {
  const r = await determineLine(ORG, OTHER, 'Hyperpure', '783207', 'SHARBATI ATTA 1KG')
  expect(r.isNew).toBe(true)
  expect(r.mapping.get('status')).toBe('pending')
  expect(r.mapping.get('ourSku') ?? null).toBeNull()
})
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `cd backend && npx vitest run src/test-sku-sibling-copy.ts`
Expected: FAIL (`panOf` is not exported; the copy is not confirmed).

- [ ] **Step 3: Implement** in `skuDetermination.ts`, above `determineLine`:

```ts
// A GSTIN is 2-digit state + 10-char PAN + entity/check chars. Same PAN = the same company registered
// in another state (Blinkit BLR 29AAFCG9846E… / HYD 36AAFCG9846E…).
export const panOf = (gstin: string): string | null =>
  /^\d{2}[A-Z0-9]{10}/i.test(gstin) ? gstin.slice(2, 12).toUpperCase() : null

// A confirmed mapping for the same clientSku under another GSTIN of the same company. Prefers one that
// carries a catalog code, then the most recently confirmed.
export async function siblingMapping(orgId: string, clientGstin: string, clientSku: string) {
  const pan = panOf(clientGstin)
  if (!pan) return null
  const cands = await ClientSkuMapping.find({ orgId, clientSku, status: 'confirmed', clientGstin: { $ne: clientGstin } }).lean() as any[]
  const same = cands.filter(c => panOf(String(c.clientGstin)) === pan)
  same.sort((a, b) => Number(!!b.ourSku) - Number(!!a.ourSku) || +new Date(b.confirmedAt ?? 0) - +new Date(a.confirmedAt ?? 0))
  return same[0] ?? null
}

const SIBLING_FIELDS = ['ourSku', 'grainVariety', 'productLabel', 'shortLabel', 'packSizeGrams', 'packForm', 'productionMode',
  'nlc', 'mrp', 'sellingPrice', 'gstRate', 'noiceSkuCode'] as const
```

In `determineLine`, right after the `if (existing && existing.get('status') === 'confirmed') { … return }` block and before `const proposed = await proposeMapping(description)`:

```ts
  // A known SKU from a NEW GSTIN of the same company is the same product: copy the confirmed sibling
  // (catalog code included) instead of an AI guess that lands as pending and floods new_sku flags.
  const sib = await siblingMapping(orgId, clientGstin, clientSku)
  if (sib) {
    const copied = Object.fromEntries(SIBLING_FIELDS.filter(k => sib[k] !== undefined).map(k => [k, sib[k]]))
    const mapping = await ClientSkuMapping.findOneAndUpdate(
      { orgId, clientGstin, clientSku },
      { $set: { clientName, ...copied, status: 'confirmed', confirmedBy: 'sibling-copy', confirmedAt: new Date() } },
      { upsert: true, new: true },
    )
    return { mapping, isNew: false }
  }
```

- [ ] **Step 4: Run it plus the ingestion tests**

Run: `cd backend && npx vitest run src/test-sku-sibling-copy.ts src/test-repack-needs-material-key.ts src/test-po-upload-resilience.ts src/test-inbound-po.ts src/test-po-create-sku-gate.ts`
Expected: PASS. If an existing test seeded a "new" SKU whose code is already confirmed under a same-PAN GSTIN and expected `isNew: true`, the new behaviour is correct. Change that test's GSTIN to a different PAN rather than weakening the copy.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/skuDetermination.ts backend/src/test-sku-sibling-copy.ts
git commit -m "feat(ingestion): new GSTIN of a known company inherits the confirmed sibling mapping incl. ourSku"
```

---

## Slice F: seed, verify, hand over

### Task 18: Local demo seed + full verification

**Files:**
- Create: `backend/src/seed-task-planner-demo.ts`
- Test: everything below

- [ ] **Step 1: Seed script.** It is local only: after connecting it refuses unless the connected database is `mflow_dev` (local `.env` selects it with `MONGODB_DB`; the URI itself names prod's `mflow`). Everything it creates is tagged, so `--purge` removes exactly that.

```ts
// Local demo data for the Task Planner (verifier-ui). Refuses anything but the local dev DB.
//   npx ts-node src/seed-task-planner-demo.ts            seed
//   npx ts-node src/seed-task-planner-demo.ts --purge    remove exactly what this created
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import User from './models/User'
import WorkerWage from './models/WorkerWage'
import PlannerProduct from './models/PlannerProduct'
import PlanCell from './models/PlanCell'
import { plannerToday } from './services/plannerBoard'
import { shiftDate } from './services/attendanceCalendar'

const ORG = process.env.SEED_ORG ?? 'millstory-bangalore'
const TAG = 'TP-DEMO'
const at13IST = (date: string) => new Date(`${date}T07:30:00Z`)

async function main() {
  await connectDB()
  // Check the database actually connected to: local .env names it via MONGODB_DB, not the URI.
  if (mongoose.connection.name !== 'mflow_dev') throw new Error(`refusing: connected to "${mongoose.connection.name}", not the local mflow_dev database`)
  const uids = (await User.find({ orgId: ORG, email: /@tp-demo\.local$/ }).select('firebaseUid').lean()).map(u => u.firebaseUid)
  const skus = ['MS-TPDEMO-RAGI-PANCAKE-250G', 'MS-TPDEMO-SHARBATI-1KG', 'MS-TPDEMO-JOWAR-500G']
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG, poNumber: new RegExp(`^${TAG}`) }),
    ClientSkuMapping.deleteMany({ orgId: ORG, clientSku: new RegExp(`^${TAG}`) }),
    WorkerWage.deleteMany({ orgId: ORG, userId: { $in: uids } }),
    User.deleteMany({ orgId: ORG, email: /@tp-demo\.local$/ }),
    PlannerProduct.deleteMany({ orgId: ORG, ourSku: { $in: skus } }),
    PlanCell.deleteMany({ orgId: ORG, ourSku: { $in: skus } }),
  ])
  if (process.argv.includes('--purge')) { console.log('purged'); return }

  const { today } = await plannerToday(ORG)
  const people = ['Ramesh', 'Sunita', 'Imran', 'Lakshmi', 'Prakash', 'Deepa']
  for (const [i, name] of people.entries()) {
    const uid = `tp-demo-${i}`
    await User.create({ orgId: ORG, firebaseUid: uid, email: `${name.toLowerCase()}@tp-demo.local`, displayName: `${name} (demo)`, roles: ['packer'], joinedOn: new Date('2026-01-01') })
    await WorkerWage.create({ orgId: ORG, userId: uid, effectiveMonth: '2026-01', createdBy: 'seed' })
  }
  const map = (gstin: string, client: string, sku: string, ourSku: string | null, label: string, grams: number) =>
    ClientSkuMapping.create({ orgId: ORG, clientGstin: gstin, clientName: client, clientSku: `${TAG}-${sku}`, ourSku, productLabel: label, packSizeGrams: grams, status: 'confirmed' })
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B1', skus[0], 'Ragi Pancake Mix 250g', 250)
  await map('29TPDEMO1111B1Z1', 'FirstClub', 'F1', skus[0], 'Ragi Pancake Mix 250g', 250)
  await map('29TPDEMO1111B1Z1', 'FirstClub', 'F2', skus[1], 'Sharbati Atta 1kg', 1000)
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B3', skus[2], 'Jowar Flour 500g', 500)
  await map('29TPDEMO0000A1Z1', 'Blinkit', 'B9', null, 'Unmapped Masala 100g', 100)
  const so = (n: number, gstin: string, client: string, due: string, lines: [string, number][]) => PoDraft.create({
    orgId: ORG, poNumber: `${TAG}-${n}`, clientName: client, clientGstin: gstin, status: n % 2 ? 'review' : 'created', createdBy: 'seed',
    dispatchTargetDate: at13IST(due), lines: lines.map(([sku, qty]) => ({ clientSku: `${TAG}-${sku}`, qty })),
  })
  await so(1, '29TPDEMO0000A1Z1', 'Blinkit', shiftDate(today, -1), [['B1', 200]])              // overdue
  await so(2, '29TPDEMO1111B1Z1', 'FirstClub', shiftDate(today, 1), [['F1', 400], ['F2', 240]])
  await so(3, '29TPDEMO0000A1Z1', 'Blinkit', shiftDate(today, 2), [['B3', 300], ['B9', 50]])   // due soon, unplanned + unmapped
  console.log(`seeded ${ORG}: 3 SOs, 6 demo workers, today=${today}. Open /task-planner.`)
}
main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => mongoose.disconnect())
```

Run: `cd backend && npx ts-node src/seed-task-planner-demo.ts`
Expected: the `seeded …` line. (`connectDB` reads `MONGODB_URI` from `backend/.env`. In a worktree, copy `backend/.env` and `frontend/.env` from `~/code/mflow` first. See the worktree `.env` memory.)

- [ ] **Step 2: Whole backend check**

Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-planner-*.ts src/test-dispatched-by-po.ts src/test-sku-catalog-*.ts src/test-sku-sibling-copy.ts src/test-po-dispatch-detail.ts src/test-dispatch-ops.ts src/test-po-close.ts src/test-inbound-po.ts`
Expected: tsc clean; every file PASSes. Read the vitest summary directly, never through a pipe.

- [ ] **Step 3: Whole frontend check**

Run: `cd frontend && npm test && npm run build`
Expected: tests PASS, build succeeds.

- [ ] **Step 4: Browser verification with the `verifier-ui` skill** (backend + frontend dev servers, logged in as `plant_manager`, then as a `packer`). Capture a screenshot for each:
  1. Grid loads. Products are sorted by units. Collapsed rows show "N planned". SO chips read "Blinkit · 200 · due …". The overdue SO's flag is striped "· missed". The unmapped row is marked "not in catalog" and links to SKU Catalog.
  2. Start-date picker + ‹ › move the 7-day window. The header shows today highlighted.
  3. Tick Mixing on a product: a row appears. Untick it after planning a future cell: a confirm appears, the future cell goes, and a past cell with an actual stays.
  4. Single click selects a cell; a second click on it, double-click, Enter, or typing a digit opens the editor (a typed digit lands in Planned; Enter saves; focus returns to the cell so an arrow + digit carries on to the next one). Planned + people + Done saves, and the cell colours green/yellow/red/dashed as the spec says. A future cell's editor has no "Actually done".
  5. Arrow keys from a selected cell move it one cell at a time and stop at the grid edges; Shift+arrows grow a block; a cell near the bottom-right scrolls into view without hiding under the sticky header or product column; arrows inside the cell editor move the text cursor, not the selection. Ctrl+X on a block empties it (an actual stays) and Ctrl+V elsewhere puts it there with its people; Ctrl+Z twice puts both back. Shift+click a 2×3 rectangle, Ctrl+C, click a cell elsewhere, Ctrl+V: cells paste with people, and the toast counts. Paste `10⇥20⏎30` (copy it from a text editor) at a cell: counts only. Paste onto the bottom-right cell: the toast says "didn't fit".
  6. Assign people… to 3 selected cells (replace on, then off). Clear on a selection containing a past cell with an actual: the toast says "kept 1". The editor's Clear on a past cell with an actual also keeps the actual. **Undo:** after each of paste, clear, assign and a cell edit, Ctrl+Z puts exactly those cells back (others untouched) and the message's Undo button does the same; three Ctrl+Z in a row walk back three changes; Ctrl+Z inside the Planned box undoes typing only; moving the window then Ctrl+Z says "Nothing to undo".
  7. Needs Attention is NOT on the page (deferred). The "Still short", "Due in next 3 days" and "Behind or missing actuals" filters each narrow the grid; the overdue SO's flag reads "· missed".
  8. Day sheet tab: one card per demo worker, with "with X" for shared cells. Print preview (`emulateMedia print`) hides empty cards and shows the sign lines.
  9. Print plan (print preview): only assigned days/steps/products, black and white, no app chrome.
  10. As `packer` (a demo worker cannot log in, so assign a real local packer to one cell first): `/task-planner` is not in the nav and the API returns 403. `/my-day` lists exactly their task.
  11. Copy last week: move the window one week ahead (›). The "Nothing planned … yet" banner appears. "Copy last week's plan" fills the same weekdays with last week's counts and people, never actuals, and the banner goes. Undo puts the week back to empty and the banner returns. Run ⧉ Copy last week… again: the toast says "N already planned, left as is". Tick "Overwrite cells already planned" after editing one cell: it is restored. With the window starting before today, the toast reports the past days skipped.
  12. Theme, in light **and** dark (toggle in the app header): the page matches the Dispatcher's title, pill buttons, inputs and cards. Scroll the grid both ways: the sticky header row and product column are opaque, no rows show through. The cell editor, Copy… menu, Colours legend and selection bar are opaque too.
  13. SKU Catalog: the card's Our SKU field is a dropdown. "Add a new code…" with `ms ragi 500g` normalises to `MS-RAGI-500G` and saves. Typing an unknown code through the API is refused.

Then purge: `npx ts-node src/seed-task-planner-demo.ts --purge`.

- [ ] **Step 5: Hand over.** Use `superpowers:finishing-a-development-branch`. Merging and deploying happen from `~/code/mflow` per CLAUDE.md (`git status` first; the frontend deploy needs `.env`). This branch adds three collections and no migration. Existing data is untouched, except that `ClientSkuMapping.ourSku` writes are now normalised and guarded.

---

## Self-review notes (for the reviewer)

- **Spec coverage:** everything is covered:
  - demand (Task 4), coverage (Task 3), PlannerProduct ticks (Tasks 2, 8), PlanCell rules (Tasks 2, 7)
  - permissions (Task 8). Needs Attention + PlannerView: DEFERRED (Decision 2; Tasks 5, 13)
  - strip groups (Tasks 5, 13), toolbar/filters/legend/date bar (Task 10), grid visuals (Task 10)
  - cell editor (Task 11), bulk entry + batch endpoint (Tasks 7, 8, 12), copy last week (Tasks 6–8, 12; Decision 7), day sheet (Task 14), print (Task 15)
  - MFlow theme via `ui/` components and `planner/ui.ts` (Task 9 onward; Decision 8)
  - unmapped rows (Tasks 4, 10), the two catalog gaps (Tasks 16, 17)
- **Deviations from the spec:** Decisions 1–6 at the top. Also, the demand read batches dispatched units (`dispatchedByPo`) instead of calling `getPoDispatchLines`/`dispatchedToPo` per PO. The attribution rule is the same, shared by delegation.
- **Deferred:** none. Worker self-reporting, notifications and capacity stay out of scope per the spec.

