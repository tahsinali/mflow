# WS-0 — Quick Form & Label Fixes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Five small, independent fixes to My Tasks forms and the nav — mandatory lot entry,
auto-captured logger name, packed/sealed visibility on cartoning, a menu rename, and PO number in
job labels.

**Architecture:** All five are frontend changes except a single backend contract-guard test for
#15. They touch isolated files and ship as independent commits. Maps to items #5, #8, #9, #14, #15
in `docs/superpowers/CHANGES-TODO.md` and WS-0 in the roadmap.

**Tech Stack:** React 19 + Vite + TS + Tailwind v4 (frontend); Express 5 + Mongoose + Vitest
(backend). Auth via `useAuth()` → `user.displayName` (Firebase claim).

## Global Constraints

- **Frontend verification = `cd frontend && npm run build`** (`tsc -b && vite build`), NOT
  `tsc --noEmit`. The build's project-references `tsc -b` is the gate. No frontend unit-test harness
  exists — frontend behavior is verified by the build + a scripted **manual browser check** (the
  established practice; log findings to `~/mill-story/mflow-manual-test-log.md`).
- **Backend tests:** `cd backend && npx vitest run <file>` (in-memory Mongo via the existing
  harness).
- **Security rules unchanged:** these tasks add no routes; don't touch `orgId`/`createdBy` handling.
- **No schema/workflow changes** in WS-0 (those live in WS-2/WS-3/WS-5).
- **Branch before committing** (main is default; prod deploy ships the whole tree — stay on a
  branch).

## File Structure

| File | Item | Responsibility |
|------|------|----------------|
| `frontend/src/nav/navItems.ts` | #14 | Drawer menu labels |
| `frontend/src/tasks/forms/GrainInspectionForm.tsx` | #5 | Grain inspection form + submit gating |
| `frontend/src/tasks/types.ts` | #15 | `Task.jobId` shape (add `poNumber`) |
| `frontend/src/tasks/TaskCard.tsx` | #15 | Single-job task card label |
| `frontend/src/tasks/forms/BoxCartonForm.tsx` | #8, #9 | Cartoning form (logger + sealed qty) |
| `frontend/src/tasks/forms/IncrementalCountLogger.tsx` | #8 | Shared fill/coding counter (logger) |
| `backend/src/test-tasks-routes-contract.ts` | #15 | Contract guard: `/tasks/my` returns `poNumber` |

---

### Task 0: Branch

- [ ] **Step 1: Create the working branch**

```bash
cd ~/code/mflow && git checkout -b ws0-quick-fixes
```

---

### Task 1: #14 — Rename "Ingest Purchase Orders" → "Review Purchase Orders"

**Files:**
- Modify: `frontend/src/nav/navItems.ts:47`

**Interfaces:** none (label-only).

- [ ] **Step 1: Edit the label**

In `frontend/src/nav/navItems.ts`, change line 47's label (path `/po/list` stays):

```ts
  { label: 'Review Purchase Orders', path: '/po/list', icon: ClipboardList, section: 'Production', roles: ['ops_manager', 'plant_manager', 'supervisor'] },
```

- [ ] **Step 2: Build**

Run: `cd frontend && npm run build`
Expected: builds clean (no TS errors).

- [ ] **Step 3: Browser check**

Log in as `tahsin@millstory.in` (plant_manager). Open the nav drawer → Production section.
Expected: the item now reads **"Review Purchase Orders"** and still navigates to `/po/list`.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add frontend/src/nav/navItems.ts
git commit -m "feat(nav): rename Ingest Purchase Orders -> Review Purchase Orders (#14)"
```

---

### Task 2: #5 — Make lot entry mandatory in Grain Inspection

**Files:**
- Modify: `frontend/src/tasks/forms/GrainInspectionForm.tsx` (submit guard ~line 64-65; button
  ~line 156)

**Interfaces:** none (submit payload unchanged; `declaredLots` already sent).

**Edge to know:** mandatory lot means that if there are **no open lots** (raw material not yet
inwarded), the QM cannot pass inspection. That is the intended consequence of the requirement —
surface a clear message rather than silently disabling submit.

- [ ] **Step 1: Add a `ready` derivation that requires a selected lot**

In `GrainInspectionForm.tsx`, add a derived `ready` near the other derived values (after
`setLotRowValue`, before `submit`):

```tsx
  const hasLot = lotRows.some(r => r.lotId)
  const ready = !!result && hasLot
```

- [ ] **Step 2: Gate submit on `ready`**

Change the guard at the top of `submit` from `if (!result) return` to:

```tsx
  const submit = () => {
    if (!ready) return
```

- [ ] **Step 3: Gate the button + add a hint**

Replace the submit button block (~lines 155-159) with:

```tsx
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold) and halt the chain.</p>}
      {!!result && !hasLot && <p className="text-xs text-amber-600">Select at least one lot milled before submitting.</p>}
      <button onClick={submit} disabled={loading || !ready}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Inspection'}
      </button>
```

- [ ] **Step 4: Build**

Run: `cd frontend && npm run build`
Expected: builds clean.

- [ ] **Step 5: Browser check**

Log in as `vedika@millstory.in` (quality_manager). Open a Grain Inspection task → Start → expand.
Set Overall result = Pass, leave the lot dropdown on "— select lot —".
Expected: amber hint "Select at least one lot milled…" shows and **Submit is disabled**. Pick a lot
→ Submit enables and saves.

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/forms/GrainInspectionForm.tsx
git commit -m "feat(grain-inspection): require at least one lot before submit (#5)"
```

---

### Task 3: #15 — Show originating PO number in single-job task labels

**Files:**
- Modify: `frontend/src/tasks/types.ts` (add `poNumber` to `jobId`)
- Modify: `frontend/src/tasks/TaskCard.tsx` (label line ~155)
- Test: `backend/src/test-tasks-routes-contract.ts` (contract guard)

**Interfaces:**
- Consumes: `/tasks/my` already `.populate('jobId')` with no field select, so `poNumber` (a
  `ProductionJob` field) is **already returned** — this is a display + type change, plus a guard so
  a future `.select()` can't silently drop it.
- Scope: **single-job `TaskCard` only.** Merged miller/siever run cards (`VarietyRunCard`) aggregate
  many jobs/POs, so a single PO number doesn't apply there — out of scope.

- [ ] **Step 1: Add a failing-then-green contract guard for `poNumber`**

In `backend/src/test-tasks-routes-contract.ts`, add a test asserting `/tasks/my` includes the job's
`poNumber`. Follow the file's existing harness pattern (createApp seam + firebase-auth mock +
factories). Sketch (adapt names to the file's helpers):

```ts
it('GET /tasks/my returns the job poNumber on the populated job', async () => {
  const { job } = await seedReadyTask({ poNumber: 'PO-TEST-1' }) // factory: job w/ a ready task
  const res = await asRole('miller').get('/tasks/my')
  expect(res.status).toBe(200)
  const t = res.body.find((x: any) => x.jobId?._id === String(job._id))
  expect(t?.jobId?.poNumber).toBe('PO-TEST-1')
})
```

- [ ] **Step 2: Run the guard**

Run: `cd backend && npx vitest run src/test-tasks-routes-contract.ts`
Expected: **PASS** (poNumber already flows via populate). This documents/locks the contract. If it
FAILS because the factory doesn't set `poNumber`, add `poNumber` to the factory's job fields, then
it passes. (Honest note: this is a regression guard, not red-green — the data path already exists.)

- [ ] **Step 3: Add `poNumber` to the frontend `Task.jobId` type**

In `frontend/src/tasks/types.ts`, add `poNumber` to the `jobId` shape (next to `clientSku`):

```ts
    clientSku?: string
    poNumber?: string
```

- [ ] **Step 4: Render the PO number in the card label**

In `frontend/src/tasks/TaskCard.tsx`, update the gray label line (~155) to append the PO number:

```tsx
            <span className="text-xs text-gray-400">{job?.skuShortLabel || product}{job?.clientName ? ` ${job.clientName}` : ''}{job?.poNumber ? ` · ${job.poNumber}` : ''}</span>
```

- [ ] **Step 5: Build**

Run: `cd frontend && npm run build`
Expected: builds clean.

- [ ] **Step 6: Browser check**

Log in as any task role with a queue (e.g. `miller@millstory.in`). Open My Tasks.
Expected: each single-job card's gray label now ends with `· <PO number>` (e.g.
`Sharbati FirstClub · PO-1234`). Merged miller/siever run cards are unchanged.

- [ ] **Step 7: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/types.ts frontend/src/tasks/TaskCard.tsx backend/src/test-tasks-routes-contract.ts
git commit -m "feat(tasks): show originating PO number on job cards (#15)"
```

---

### Task 4: #9 — Show sealed (packed-and-sealed) quantity on Box & Carton

**Files:**
- Modify: `frontend/src/tasks/forms/BoxCartonForm.tsx`

**Interfaces:**
- Consumes: existing `GET /pack-tally?jobId=<id>&taskType=packer_seal_pouches` (same endpoint the
  form already calls for `packer_box_and_carton`). Seal is `packer_seal_pouches` (seq 24), which
  precedes Box & Carton (seq 27) — so its tally total = units packed and sealed, i.e. how many are
  available to carton.

**Interpretation note (confirm with Tahsin if wrong):** "packed and sealed" = the **sealed** count.
If he instead meant the *filled* count, change the query taskType to `packer_fill_pouches` — a
one-line change.

- [ ] **Step 1: Fetch the sealed total**

In `BoxCartonForm.tsx`, add state and fetch alongside the existing `load()`:

```tsx
  const [sealedUnits, setSealedUnits] = useState<number | null>(null)
```

Extend the effect (after the existing `load()` call, ~line 24-25):

```tsx
  useEffect(() => {
    load()
    apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=packer_seal_pouches`)
      .then(rows => setSealedUnits(rows.reduce((s, t) => s + t.count, 0)))
      .catch(() => setSealedUnits(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])
```

(Remove the now-duplicated `useEffect`/`load()` lines so there is a single effect.)

- [ ] **Step 2: Display sealed vs cartoned vs expected**

In the summary box, add a line under the "Cartoned X of target" row (inside the `target != null`
block, after the progress bar `div`, ~line 61):

```tsx
            {sealedUnits != null && (
              <p className="text-[11px] text-gray-500 mt-1.5">Packed &amp; sealed: <b className="text-gray-800">{sealedUnits.toLocaleString()}</b> units available to carton</p>
            )}
```

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: builds clean.

- [ ] **Step 4: Browser check**

Use `seed-packing-job.ts` (fast-forwards a job to packing) or walk a job to the Box & Carton step;
log in as `packer@millstory.in`. Open the Box & Carton task.
Expected: the summary shows **expected (target)**, **packed & sealed: N units available to carton**,
and **cartoned X of target** together — the floor can reconcile sealed vs cartoned vs ordered.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/forms/BoxCartonForm.tsx
git commit -m "feat(box-carton): show packed-and-sealed qty available to carton (#9)"
```

---

### Task 5: #8 — Auto-capture the logged-in user; remove "Who logged this?" picker

**Files:**
- Modify: `frontend/src/tasks/forms/BoxCartonForm.tsx`
- Modify: `frontend/src/tasks/forms/IncrementalCountLogger.tsx` (shared by fill + coding via
  `FillForm`/`BatchcodeForm`)

**Interfaces:**
- `loggedByName` is still sent on each `/pack-tally` POST — now sourced from `useAuth().user.displayName`
  instead of a tapped roster name. Backend unchanged (already accepts `loggedByName`).
- Behavior change: per-entry attribution becomes the logged-in account. If several workers share one
  device/login, entries attribute to that login — which is exactly the intent of #8 (system logs the
  login automatically).

- [ ] **Step 1: BoxCartonForm — use auth name, drop the roster**

In `BoxCartonForm.tsx`:
- Add import: `import { useAuth } from '../../auth/AuthContext'`
- Inside the component, add: `const { user } = useAuth()`
- Remove the `roster` state (`const [roster, setRoster] = useState<string[]>([])`) and the
  `apiGet<string[]>('/users/roster')…` line in the effect.
- Replace the "Who logged this?" block (~lines 85-90) with a single Add button:

```tsx
        <button type="button" onClick={() => add(user?.displayName || 'Unknown')}
          disabled={busy || cartons === '' || upc === ''}
          className="w-full bg-gray-800 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
          Add cartons
        </button>
```

(The `add(name)` function keeps its signature; it's now called with the auth name.)

- [ ] **Step 2: IncrementalCountLogger — use auth name, drop the roster**

In `IncrementalCountLogger.tsx`:
- Add import: `import { useAuth } from '../../auth/AuthContext'`
- Inside the component, add: `const { user } = useAuth()`
- Remove the `roster` state and the `apiGet<string[]>('/users/roster')…` line in the effect.
- Replace the "Who logged this?" block (~lines 179-185) with:

```tsx
        <button type="button" onClick={() => add(user?.displayName || 'Unknown')}
          disabled={busy || count === ''}
          className="w-full bg-gray-800 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
          Add count
        </button>
```

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: builds clean (watch for unused-import / unused-state TS errors — remove any leftover
`roster` references).

- [ ] **Step 4: Browser check**

Log in as `packer@millstory.in`. Open a **Fill Pouches** task (IncrementalCountLogger), enter a
count → tap **Add count**. Then a **Batchcode** task (also IncrementalCountLogger) and a
**Box & Carton** task (BoxCartonForm) → **Add cartons**.
Expected: no "Tap your name" picker anywhere; each added entry row shows the **logged-in user's
display name** as `loggedByName`, with no name selection step.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/forms/BoxCartonForm.tsx frontend/src/tasks/forms/IncrementalCountLogger.tsx
git commit -m "feat(packing): auto-capture logged-in user; remove who-logged picker (#8)"
```

---

## Self-Review

**Spec coverage:** #14 (Task 1), #5 (Task 2), #15 (Task 3), #9 (Task 4), #8 (Task 5) — all five
WS-0 items covered.

**Open confirmations (non-blocking; flagged in tasks):**
- #9 interpretation: sealed count (vs filled). One-line swap if wrong.
- #5 edge: mandatory lot blocks inspection when no open lots exist (intended per the requirement).

**Type consistency:** `add(name: string)` signatures unchanged in both loggers; `poNumber?: string`
added to `Task.jobId` and read as `job?.poNumber`; sealed total typed `number | null`.

**Out of scope (correctly deferred):** merged-run cards for #15; frontend unit-test harness (known
backlog — "L3 frontend"); any nav restructure (WS-5 #13/#11).

## Execution Handoff

Two execution options:

1. **Subagent-Driven (recommended)** — dispatch a fresh subagent per task, review between tasks.
2. **Inline Execution** — execute here with checkpoints (these are small; batching 1-2 per checkpoint
   is reasonable).

Which approach?
