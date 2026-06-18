# Worker Task Queue Readability & Card Identity — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the worker Task Queue scannable in high volume — a due-date divider, per-variety color + a short stable task ID (`SH-7`) on every card, and a non-jarring afterglow→collapse animation when a task is completed.

**Architecture:** Backend assigns each job a stable `shortId` at creation via an atomic per-(org, variety, day) counter. The frontend derives a per-variety color palette and renders it as the card's left border (status/ship-timing already show as pills), shows the `shortId` chip, splits the sorted list with one due-date divider, and animates a completed card out in place.

**Tech Stack:** TypeScript, Express, Mongoose (backend); React + Tailwind v4 (frontend). Backend tests are ts-node assertion scripts in `backend/package.json`'s `test` script. **The frontend has no test runner** — frontend tasks are verified by `npx tsc -b` + the maintainer's browser check (per repo convention; adding a test framework is out of scope).

## Global Constraints

- Scope: the **worker Task Queue** (`/tasks` → `TaskQueue`) only. No manager card lists.
- `shortId` format: `<2-char variety code>-<daily sequence>`, e.g. `SH-7`. Backend-assigned at job creation, stored on `ProductionJob.shortId`, never changes for the job's life.
- Variety codes (2-char, collision-free for the known set): sharbati `SH`, sooji `SO`, multigrain `MG`, maida `MD`, mp-wheat `MP`, ragi `RG`, bajra `BJ`, besan `BS`, jowar `JW`, khapli `KH`, wheat `WH`, foxtail-millet `FM`, barnyard-millet `BM`. Unknown variety → first two alnum chars upper; null/empty → `GN`.
- Daily sequence: atomic per-`(orgId, variety code, IST day)` counter starting at 1; resets each IST day. Cross-day straggler collisions are accepted (color + product line disambiguate).
- Card identity = **left border colored by variety** + the `shortId` chip in the variety color. Status (Ready/In-progress) and ship-timing stay as the existing text pills (they no longer color the border). No geometric shapes.
- Due-date divider: keep the existing urgency sort; partition into **Due today** (effective due = `dueDate ?? deliveryDeadline ?? expiryDate`, today-or-earlier) and **Can wait** (later); render one divider at the boundary, only when both buckets are non-empty.
- Completion animation: green "Done ✓" afterglow held ~0.9s in place, then collapse (max-height→0, fade) while siblings glide up. Pure CSS transitions, no library.
- Backend verify: `cd backend && npx tsc --noEmit`. Frontend verify: `cd frontend && npx tsc -b`. Backend suite: `cd backend && npm test`. All backend commands run from `backend/` (`.env` lives there).

---

### Task 1: Backend — `Counter` model + `ProductionJob.shortId` + shortId service + test

**Files:**
- Create: `backend/src/models/Counter.ts`, `backend/src/services/shortId.ts`, `backend/src/test-shortid.ts`
- Modify: `backend/src/models/ProductionJob.ts`, `backend/package.json`

**Interfaces:**
- Produces:
  - `varietyCode(variety?: string | null): string` — 2-char code per the global-constraints map.
  - `assignShortId(orgId: string, variety: string | null | undefined, now?: Date): Promise<string>` — `"SH-7"`, atomic per (org, code, IST day).

- [ ] **Step 1: Add the `Counter` model**

Create `backend/src/models/Counter.ts`:

```typescript
import mongoose from 'mongoose'

// Generic atomic sequence store. key encodes its scope, e.g. "shortid:<org>:<code>:<yyyymmdd>".
const CounterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 },
})

export default mongoose.model('Counter', CounterSchema)
```

- [ ] **Step 2: Add `shortId` to ProductionJob**

In `backend/src/models/ProductionJob.ts`, add after the `statusBeforeExpiry` line:

```typescript
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
  shortId: { type: String, index: true },  // floor-facing stable id, e.g. "SH-7"; assigned at creation
```

- [ ] **Step 3: Write the failing test**

Create `backend/src/test-shortid.ts`:

```typescript
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import Counter from './models/Counter'
import { varietyCode, assignShortId } from './services/shortId'

const ORG = 'qa-shortid'
async function main() {
  await connectDB()

  assert.equal(varietyCode('sharbati'), 'SH')
  assert.equal(varietyCode('multigrain'), 'MG')
  assert.equal(varietyCode('mp-wheat'), 'MP')
  assert.equal(varietyCode(null), 'GN')
  assert.equal(varietyCode('kodo-millet'), 'KO')   // unknown -> first two alnum, upper

  const known = ['sharbati','sooji','multigrain','maida','mp-wheat','ragi','bajra','besan','jowar','khapli','wheat','foxtail-millet','barnyard-millet']
  const codes = known.map(varietyCode)
  assert.equal(new Set(codes).size, codes.length, 'known variety codes are unique')

  const day1 = new Date('2026-06-18T12:00:00+05:30')
  const day2 = new Date('2026-06-19T12:00:00+05:30')
  await Counter.deleteMany({ key: { $regex: '^shortid:qa-shortid:' } })

  assert.equal(await assignShortId(ORG, 'sharbati', day1), 'SH-1')
  assert.equal(await assignShortId(ORG, 'sharbati', day1), 'SH-2')
  assert.equal(await assignShortId(ORG, 'ragi', day1), 'RG-1', 'distinct variety -> own counter')
  assert.equal(await assignShortId(ORG, 'sharbati', day2), 'SH-1', 'resets next IST day')
  assert.equal(await assignShortId(ORG, null, day1), 'GN-1', 'null variety -> GN')

  await Counter.deleteMany({ key: { $regex: '^shortid:qa-shortid:' } })
  console.log('test-shortid: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 4: Run the test — verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-shortid.ts`
Expected: FAIL — `Cannot find module './services/shortId'`.

- [ ] **Step 5: Implement the service**

Create `backend/src/services/shortId.ts`:

```typescript
import Counter from '../models/Counter'

const VARIETY_CODE: Record<string, string> = {
  sharbati: 'SH', sooji: 'SO', multigrain: 'MG', maida: 'MD', 'mp-wheat': 'MP',
  ragi: 'RG', bajra: 'BJ', besan: 'BS', jowar: 'JW', khapli: 'KH', wheat: 'WH',
  'foxtail-millet': 'FM', 'barnyard-millet': 'BM',
}

// 2-char code: explicit map for the known set, else first two alnum chars (upper), else "GN".
export function varietyCode(variety?: string | null): string {
  if (!variety) return 'GN'
  const v = variety.toLowerCase()
  if (VARIETY_CODE[v]) return VARIETY_CODE[v]
  const letters = v.replace(/[^a-z0-9]/g, '')
  return (letters.slice(0, 2) || 'GN').toUpperCase()
}

// IST (UTC+5:30) calendar day as YYYYMMDD, for the daily counter reset.
function istDayKey(now: Date): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  return `${ist.getUTCFullYear()}${String(ist.getUTCMonth() + 1).padStart(2, '0')}${String(ist.getUTCDate()).padStart(2, '0')}`
}

// Stable, daily-reset short id like "SH-7" for a new job. Atomic per (org, code, IST day).
export async function assignShortId(orgId: string, variety: string | null | undefined, now: Date = new Date()): Promise<string> {
  const code = varietyCode(variety)
  const key = `shortid:${orgId}:${code}:${istDayKey(now)}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `${code}-${c.get('seq')}`
}
```

- [ ] **Step 6: Run the test — verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-shortid.ts`
Expected: PASS — `test-shortid: PASS`.

- [ ] **Step 7: Wire into `npm test` + typecheck + suite**

In `backend/package.json`, append ` && ts-node src/test-shortid.ts` to the `test` script.
Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass.

- [ ] **Step 8: Commit**

```bash
git add backend/src/models/Counter.ts backend/src/models/ProductionJob.ts backend/src/services/shortId.ts backend/src/test-shortid.ts backend/package.json
git commit -m "feat(shortid): atomic per-variety daily short job IDs (SH-7) + Counter model

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: Backend — assign `shortId` in both job-creation paths

**Files:**
- Modify: `backend/src/routes/jobs.ts`, `backend/src/routes/po.ts`

**Interfaces:**
- Consumes: `assignShortId` (Task 1).

- [ ] **Step 1: Manual job creation (`jobs.ts`)**

In `backend/src/routes/jobs.ts`, add the import near the other service imports:

```typescript
import { assignShortId } from '../services/shortId'
```

In the `POST /` handler, immediately before `const job = await ProductionJob.create({`, add:

```typescript
    const shortId = await assignShortId(res.locals.orgId, grainVariety)
```

Then add `shortId,` as a field inside that `ProductionJob.create({ ... })` object (next to `grainVariety,`).

- [ ] **Step 2: PO ingestion (`po.ts`)**

In `backend/src/routes/po.ts`, extend the shortId-less imports by adding:

```typescript
import { assignShortId } from '../services/shortId'
```

In the `POST /:id/create` handler's `for (const line of lines)` loop, immediately before `const job = await ProductionJob.create({`, add:

```typescript
      const shortId = await assignShortId(res.locals.orgId, line.grainVariety)
```

Then add `shortId,` as a field inside that `ProductionJob.create({ ... })` object (alongside `orgId: res.locals.orgId,`).

- [ ] **Step 3: Typecheck + suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass. (Wiring is glue; `assignShortId` logic is covered by Task 1's test. New jobs created via either path now carry a `shortId`, visible once the frontend renders it.)

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/jobs.ts backend/src/routes/po.ts
git commit -m "feat(shortid): assign shortId on manual + PO-ingestion job creation

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: Frontend — `varietyStyle` palette utility

**Files:**
- Create: `frontend/src/tasks/varietyStyle.ts`

**Interfaces:**
- Produces: `varietyStyle(variety?: string | null): { bar: string; idBg: string; idText: string }` — a stable per-variety palette (explicit map for the known set; deterministic hue fallback for unknown; neutral gray for null).

- [ ] **Step 1: Create the utility**

Create `frontend/src/tasks/varietyStyle.ts`:

```typescript
export interface VarietyStyle { bar: string; idBg: string; idText: string }

const MAP: Record<string, VarietyStyle> = {
  sharbati:          { bar: '#d97706', idBg: '#fef3c7', idText: '#b45309' },
  ragi:              { bar: '#92400e', idBg: '#f5e6d3', idText: '#7c3d12' },
  multigrain:        { bar: '#047857', idBg: '#d1fae5', idText: '#047857' },
  bajra:             { bar: '#6d28d9', idBg: '#ede9fe', idText: '#6d28d9' },
  besan:             { bar: '#ca8a04', idBg: '#fef9c3', idText: '#a16207' },
  maida:             { bar: '#0891b2', idBg: '#cffafe', idText: '#0e7490' },
  'mp-wheat':        { bar: '#b45309', idBg: '#ffedd5', idText: '#9a3412' },
  jowar:             { bar: '#be123c', idBg: '#ffe4e6', idText: '#be123c' },
  khapli:            { bar: '#4d7c0f', idBg: '#ecfccb', idText: '#3f6212' },
  sooji:             { bar: '#0d9488', idBg: '#ccfbf1', idText: '#0f766e' },
  wheat:             { bar: '#a16207', idBg: '#fef3c7', idText: '#854d0e' },
  'foxtail-millet':  { bar: '#7c3aed', idBg: '#f3e8ff', idText: '#6b21a8' },
  'barnyard-millet': { bar: '#0369a1', idBg: '#e0f2fe', idText: '#075985' },
}

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

// Stable palette for a variety. Known varieties get a hand-picked color; unknown ones get a
// deterministic hue (same variety -> same color every render); null/empty gets neutral gray.
export function varietyStyle(variety?: string | null): VarietyStyle {
  if (!variety) return { bar: '#94a3b8', idBg: '#e2e8f0', idText: '#475569' }
  const v = variety.toLowerCase()
  if (MAP[v]) return MAP[v]
  const hue = hash(v) % 360
  return { bar: `hsl(${hue} 60% 40%)`, idBg: `hsl(${hue} 70% 92%)`, idText: `hsl(${hue} 65% 30%)` }
}
```

- [ ] **Step 2: Typecheck**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/tasks/varietyStyle.ts
git commit -m "feat(task-queue): varietyStyle palette utility (per-variety color)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 4: Frontend — `TaskCard` variety border + shortId chip

**Files:**
- Modify: `frontend/src/tasks/TaskCard.tsx`

**Interfaces:**
- Consumes: `varietyStyle` (Task 3); `task.jobId.shortId`, `task.jobId.grainVariety`.

- [ ] **Step 1: Import and compute the palette**

In `frontend/src/tasks/TaskCard.tsx`, add the import after the existing imports:

```typescript
import { varietyStyle } from './varietyStyle'
```

Inside the component, after `const job = task.jobId`, add:

```typescript
  const vs = varietyStyle(job?.grainVariety)
```

- [ ] **Step 2: Color the left border by variety (status stays a pill)**

Replace the status-coupled border block:

```typescript
  const statusColor = task.status === 'in_progress'
    ? 'border-l-orange-400 bg-orange-50'
    : 'border-l-blue-400 bg-white'

  return (
    <div className={`border-l-4 ${statusColor} rounded-lg p-4 shadow-sm`}>
```

with:

```typescript
  return (
    <div className="border-l-4 bg-white rounded-lg p-4 shadow-sm" style={{ borderLeftColor: vs.bar }}>
```

(The Ready / In-Progress pill at the bottom of the header already conveys status, so dropping the status-colored border loses no information.)

- [ ] **Step 3: Add the shortId chip to the header**

In the header's left column, change the product line so the `shortId` chip sits before it. Replace:

```typescript
          <p className="text-xs text-gray-400 mb-0.5">{product}{job?.clientName ? ` ${job.clientName}` : ''}</p>
```

with:

```typescript
          <div className="flex items-center gap-2 mb-0.5">
            {job?.shortId && (
              <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{job.shortId}</span>
            )}
            <span className="text-xs text-gray-400">{product}{job?.clientName ? ` ${job.clientName}` : ''}</span>
          </div>
```

- [ ] **Step 4: Typecheck**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/tasks/TaskCard.tsx
git commit -m "feat(task-queue): TaskCard variety-colored border + shortId chip

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 5: Frontend — `VarietyRunCard` variety border + variety-code chip + per-order IDs

**Files:**
- Modify: `frontend/src/tasks/VarietyRunCard.tsx`, `frontend/src/tasks/consolidation.ts`

**Interfaces:**
- Consumes: `varietyStyle` (Task 3); the variety code from a member job's `shortId` prefix, with a fallback.
- Produces: `VarietyRun.orders[].shortId?: string` (each order's job shortId, surfaced in the run's expandable list).

- [ ] **Step 1: Import + compute palette and code**

In `frontend/src/tasks/VarietyRunCard.tsx`, add after the existing imports:

```typescript
import { varietyStyle } from './varietyStyle'
```

Inside the component, after `const isRush = run.tasks.some((t) => t.jobId?.rushClamped)`, add:

```typescript
  const vs = varietyStyle(run.variety)
  // Variety code from a member job's shortId ("SH-7" -> "SH"); fallback to first 2 letters.
  const code = run.leadTask.jobId?.shortId?.split('-')[0] ?? run.variety.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase()
```

- [ ] **Step 2: Color the run card's left border by variety (ship pill stays)**

Replace the root div:

```typescript
    <div className={`border-l-4 ${ship.border} bg-white rounded-lg p-4 shadow-sm`}>
```

with:

```typescript
    <div className="border-l-4 bg-white rounded-lg p-4 shadow-sm" style={{ borderLeftColor: vs.bar }}>
```

(The `ship.text` pill at line ~61 still shows ship-timing; only the border color changes. `ship.border` is now unused — leave the `shipBadge` return shape as-is to avoid touching unrelated code.)

- [ ] **Step 3: Add the variety-code chip to the header**

Replace the variety-name line:

```typescript
        <p className="font-semibold text-gray-900">
          {titleCase(run.variety)}
          <span className="ml-1.5 text-xs font-normal text-gray-400">· {runLabel}</span>
        </p>
```

with:

```typescript
        <p className="font-semibold text-gray-900 flex items-center gap-2">
          <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{code}</span>
          {titleCase(run.variety)}
          <span className="text-xs font-normal text-gray-400">· {runLabel}</span>
        </p>
```

- [ ] **Step 4: Surface each order's shortId in the run's expandable list**

In `frontend/src/tasks/consolidation.ts`, extend the `orders` field type in the `VarietyRun` interface:

```typescript
  orders: { product: string; clientName?: string; qty: number; deadline: number; shortId?: string }[]
```

Then, in `groupByVariety` where each order object is pushed onto `orders`, add `shortId` from that order's contributing job (the same task whose `product`/`qty`/`deadline` are being read — use its `task.jobId?.shortId`). Read the existing order-push in `groupByVariety` and add the one field; change nothing else.

In `frontend/src/tasks/VarietyRunCard.tsx`, render the id in the order row. Replace the order's product span:

```typescript
                <span className="text-gray-700">
                  {o.product}{o.clientName ? ` ${o.clientName}` : ''}
                </span>
```

with:

```typescript
                <span className="text-gray-700">
                  {o.shortId && <span className="font-mono font-bold mr-1" style={{ color: vs.idText }}>{o.shortId}</span>}
                  {o.product}{o.clientName ? ` ${o.clientName}` : ''}
                </span>
```

- [ ] **Step 5: Typecheck**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/tasks/VarietyRunCard.tsx frontend/src/tasks/consolidation.ts
git commit -m "feat(task-queue): VarietyRunCard variety-colored border + code chip + per-order IDs

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 6: Frontend — due-date divider in `TaskQueue`

**Files:**
- Modify: `frontend/src/tasks/consolidation.ts`, `frontend/src/tasks/TaskQueue.tsx`

**Interfaces:**
- Produces: `bucketOf(dueMs: number, nowMs: number): 'now' | 'later'` (in `consolidation.ts`).

- [ ] **Step 1: Add the `bucketOf` helper**

In `frontend/src/tasks/consolidation.ts`, append:

```typescript
// Due-date bucket for the queue divider: today-or-overdue = "now", else "later".
export function bucketOf(dueMs: number, nowMs: number): 'now' | 'later' {
  return daysFromToday(dueMs, nowMs) <= 0 ? 'now' : 'later'
}
```

- [ ] **Step 2: Add a divider component + inject it (consolidated run path)**

In `frontend/src/tasks/TaskQueue.tsx`, add `bucketOf` to the existing consolidation import and add a `ReactNode` type import (Vite's JSX transform doesn't import `React`, so use the named type):

```typescript
import type { ReactNode } from 'react'
import { groupByVariety, bucketOf } from './consolidation'
```

Add this divider element constant inside the component render (just before the `return`, near the other locals):

```typescript
  const CanWaitDivider = (
    <div className="flex items-center gap-2 pt-2 pb-1" key="divider-canwait">
      <div className="flex-1 border-t border-dashed border-gray-300" />
      <span className="text-[11px] font-bold uppercase tracking-wide text-gray-400">Can wait</span>
      <div className="flex-1 border-t border-dashed border-gray-300" />
    </div>
  )
```

Replace the consolidated-run map:

```typescript
          ? groupByVariety(tasks).map((run) => (
              <VarietyRunCard key={run.variety} run={run} role={user.role} onComplete={fetchTasks} />
            ))
```

with a version that inserts the divider once, where the bucket flips to "later":

```typescript
          ? (() => {
              const now = Date.now()
              const runs = groupByVariety(tasks)
              const out: ReactNode[] = []
              let dividerShown = false
              runs.forEach((run, i) => {
                const bucket = run.soonestDeadline === Infinity ? 'later' : bucketOf(run.soonestDeadline, now)
                if (bucket === 'later' && !dividerShown && i > 0) { out.push(CanWaitDivider); dividerShown = true }
                out.push(<VarietyRunCard key={run.variety} run={run} role={user.role} onComplete={fetchTasks} />)
              })
              return out
            })()
```

- [ ] **Step 3: Inject the divider (per-task path)**

Replace the per-task map:

```typescript
          : [...tasks].sort(byUrgency).map((task, i, sorted) => {
              const prevJob = i > 0 ? sorted[i - 1].jobId?._id : null
              const showHeader = task.jobId && task.jobId._id !== prevJob
              const deadline = task.jobId?.deliveryDeadline ?? task.jobId?.expiryDate
              return (
                <div key={task._id} className="space-y-3">
```

with a version that computes the effective due date and inserts the divider once at the boundary:

```typescript
          : (() => {
              const now = Date.now()
              const sorted = [...tasks].sort(byUrgency)
              const effDue = (t: typeof sorted[number]) => {
                const d = t.dueDate ?? t.jobId?.deliveryDeadline ?? t.jobId?.expiryDate
                return d ? Date.parse(d) : Infinity
              }
              const out: ReactNode[] = []
              let dividerShown = false
              sorted.forEach((task, i) => {
                const due = effDue(task)
                const bucket = due === Infinity ? 'later' : bucketOf(due, now)
                if (bucket === 'later' && !dividerShown && i > 0) { out.push(CanWaitDivider); dividerShown = true }
                const prevJob = i > 0 ? sorted[i - 1].jobId?._id : null
                const showHeader = task.jobId && task.jobId._id !== prevJob
                const deadline = task.jobId?.deliveryDeadline ?? task.jobId?.expiryDate
                out.push(
                  <div key={task._id} className="space-y-3">
```

Keep the existing inner JSX (the `showHeader` block + `<TaskCard task={task} onComplete={fetchTasks} />`) unchanged, then close the pushed element and the loop. The closing of that block changes from:

```typescript
                  <TaskCard task={task} onComplete={fetchTasks} />
                </div>
              )
            })}
```

to:

```typescript
                  <TaskCard task={task} onComplete={fetchTasks} />
                </div>
                )
              })
              return out
            })()}
```

- [ ] **Step 4: Typecheck**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/tasks/consolidation.ts frontend/src/tasks/TaskQueue.tsx
git commit -m "feat(task-queue): due-date divider (Due today / Can wait)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 7: Frontend — afterglow→collapse completion animation

**Files:**
- Modify: `frontend/src/tasks/TaskCard.tsx`, `frontend/src/tasks/VarietyRunCard.tsx`

**Interfaces:**
- Consumes: each card's existing `onComplete` callback (the queue's `fetchTasks`).

The behavior: when a task is **completed** (not when merely started), the card shows a green afterglow ~0.9s, then collapses while siblings glide up, then calls `onComplete` so the list reconciles. A standalone `TaskCard` animates itself; inside a `VarietyRunCard` the **run card** animates (so the whole moving element is the one that animates), so the inner merged `TaskCard` must NOT self-animate.

- [ ] **Step 1: `TaskCard` — phase state + animated root**

In `frontend/src/tasks/TaskCard.tsx`, add a phase state next to the other `useState`s:

```typescript
  const [phase, setPhase] = useState<'idle' | 'done' | 'removing'>('idle')
```

Change `handleTapDone` so that, when the card is standalone (`!merged`), it animates before calling `onComplete`; when `merged`, it behaves as before (the run card animates). Replace the body's success path:

```typescript
      const completePath = merged ? `/tasks/${task._id}/merged-complete` : `/tasks/${task._id}/complete`
      await apiPost(completePath, { completionData, userName: user?.displayName })
      onComplete()
```

with:

```typescript
      const completePath = merged ? `/tasks/${task._id}/merged-complete` : `/tasks/${task._id}/complete`
      await apiPost(completePath, { completionData, userName: user?.displayName })
      if (merged) { onComplete(); return }
      setPhase('done')
      setTimeout(() => setPhase('removing'), 900)
      setTimeout(() => onComplete(), 1380)
```

Update the root `<div>` (from Task 4) to carry the animation styles + a "Done ✓" afterglow. Replace:

```typescript
    <div className="border-l-4 bg-white rounded-lg p-4 shadow-sm" style={{ borderLeftColor: vs.bar }}>
```

with:

```typescript
    <div className="border-l-4 rounded-lg p-4 shadow-sm" style={{
      borderLeftColor: vs.bar,
      overflow: 'hidden',
      transition: 'max-height .45s ease, opacity .35s ease, margin .45s ease, padding .45s ease, background-color .3s ease',
      maxHeight: phase === 'removing' ? 0 : 1000,
      opacity: phase === 'removing' ? 0 : 1,
      backgroundColor: phase === 'idle' ? '#fff' : '#ecfdf5',
    }}>
      {phase !== 'idle' && <p className="text-sm font-extrabold text-emerald-700 mb-1">Done ✓</p>}
```

(The new `Done ✓` line opens right inside the div; the rest of the header follows unchanged.)

- [ ] **Step 2: `VarietyRunCard` — phase state + wrapped onComplete + animated root**

In `frontend/src/tasks/VarietyRunCard.tsx`, add `useState`:

```typescript
import { useState } from 'react'
```

Inside the component, add:

```typescript
  const [phase, setPhase] = useState<'idle' | 'done' | 'removing'>('idle')
  const handleRunComplete = () => {
    setPhase('done')
    setTimeout(() => setPhase('removing'), 900)
    setTimeout(() => onComplete(), 1380)
  }
```

Update the root `<div>` (from Task 5) to animate. Replace:

```typescript
    <div className="border-l-4 bg-white rounded-lg p-4 shadow-sm" style={{ borderLeftColor: vs.bar }}>
```

with:

```typescript
    <div className="border-l-4 rounded-lg p-4 shadow-sm" style={{
      borderLeftColor: vs.bar,
      overflow: 'hidden',
      transition: 'max-height .45s ease, opacity .35s ease, margin .45s ease, padding .45s ease, background-color .3s ease',
      maxHeight: phase === 'removing' ? 0 : 2000,
      opacity: phase === 'removing' ? 0 : 1,
      backgroundColor: phase === 'idle' ? '#fff' : '#ecfdf5',
    }}>
      {phase !== 'idle' && <p className="text-sm font-extrabold text-emerald-700 mb-1">Done ✓</p>}
```

Change the inner merged `TaskCard` to use the wrapped handler. Replace:

```typescript
        <TaskCard task={run.leadTask} merged onComplete={onComplete} />
```

with:

```typescript
        <TaskCard task={run.leadTask} merged onComplete={handleRunComplete} />
```

- [ ] **Step 3: Typecheck**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/tasks/TaskCard.tsx frontend/src/tasks/VarietyRunCard.tsx
git commit -m "feat(task-queue): afterglow -> collapse animation on task completion

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Notes for the maintainer (manual verification)

The frontend has no test runner, so verify in-browser (sign in as miller/siever for run cards, packer/dispatcher for per-task cards):

1. **shortId + color:** new jobs (create one via `/jobs/new` or ingest a PO) show a variety-colored left border and a `SH-7`-style chip; the same chip/color appears on every device for that job.
2. **Divider:** when the queue has both due-today and later work, a single "Can wait" divider sits at the boundary; with only one bucket, no divider.
3. **Completion animation:** completing a task flashes "Done ✓" green in place (~0.9s), then the card collapses and the rest glide up — no teleport. Confirm both a per-task card (packer) and a consolidated run card (siever).
