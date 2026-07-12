# Daily Review Dashboard — Plan 4: Delivery Outcome

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Populate `outcome7d` in `computeDailyReview` — the rolling-7-day on-time delivery scorecard: on-time rate (count + kg), a 7-day sparkline, and the "what lagged" list of missed lines with reason and gap.

**Architecture:** Pure `classifyLine` (on-time + miss reason) and pure `buildOutcome7d` (enriched lines → `OutcomeSection`) in `services/deliveryOutcome.ts`, unit-tested; a DB wrapper `computeOutcome7d(orgId, now)` that loads due-in-window PO lines + their dispatch (matched by `jobId`) into enriched lines, then calls the pure builder; wired into `computeDailyReview`.

**Tech Stack:** TypeScript · Express · Mongoose · Vitest (`test-*.ts`).

## Global Constraints

- Backend tests are `backend/src/test-*.ts`, run with `cd backend && npx vitest run src/<file>`.
- Types already exist and are exported by `services/dailyReview.ts`: `OutcomeSection`, `LaggedLine`. Import — do NOT redefine. `OutcomeSection = { onTimeRate: number|null; onTimeRateKg: number|null; lines:{onTime:number;total:number}; sparkline7d:number[]; lagged:LaggedLine[] }`; `LaggedLine = { soCode; customer; product; dueDate; reason:'late'|'short'|'expired'; gapKg }`.
- **On-time definition:** a PO line is on-time if `cumulative dispatchedUnits by end of its dispatch-target IST day ≥ line.qty`. Cumulative dispatch = Σ `Challan.lines[].dispatchedUnits` for challans (`status:'dispatched'`) whose `line.jobId === poLine.jobId` — split by `Challan.dispatchedAt ≤ endOfIstDay(dispatchTargetDate)` (by-due) vs all-time (final).
- **Cohort (rolling last 7 days):** PO lines whose `PoDraft.dispatchTargetDate` falls in `[startOfIstDay(now)−6d, endOfIstDay(now)]`, with PO `status ∈ {created, completed, expired}` (exclude `review`/`discarded` — no jobs/dispatch).
- **Miss reason** (when not on-time): `expired` if PO status is `expired`; else `late` if final cumulative ≥ qty (shipped, but after due); else `short`.
- **Rate:** count-weighted `onTimeRate = onTime/total×100`; `onTimeRateKg = Σ kg(onTime) / Σ kg(all) ×100`; both `null` when total is 0. kg per line = `qty × packSizeGrams / 1000`.
- **gapKg** for a lagged line = `max(0, qty − finalDispatched) × packSizeGrams / 1000` (so `late` lines, fully shipped eventually, have gap 0).
- Reuse `startOfIstDay` (`services/fgValueReport.ts`) and `soCode` (`services/productionProgress.ts`). Money (₹) stays out.

---

### Task 1: Pure `classifyLine`

**Files:**
- Create: `backend/src/services/deliveryOutcome.ts`
- Test: `backend/src/test-outcome-classify.ts` (create)

**Interfaces:**
- Produces:
  - `interface LineOutcome { onTime: boolean; reason: 'late' | 'short' | 'expired' | null }`
  - `classifyLine(args: { qty: number; dispatchedByDue: number; finalDispatched: number; poExpired: boolean }): LineOutcome`

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-outcome-classify.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { classifyLine } from './services/deliveryOutcome'

test('fully shipped by due → on-time', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 100, finalDispatched: 100, poExpired: false }), { onTime: true, reason: null })
})
test('expired PO not fully shipped → expired', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 40, finalDispatched: 60, poExpired: true }), { onTime: false, reason: 'expired' })
})
test('shipped in full but after due → late', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 50, finalDispatched: 100, poExpired: false }), { onTime: false, reason: 'late' })
})
test('never fully shipped, not expired → short', () => {
  assert.deepEqual(classifyLine({ qty: 100, dispatchedByDue: 30, finalDispatched: 70, poExpired: false }), { onTime: false, reason: 'short' })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-outcome-classify.ts`
Expected: FAIL — module `./services/deliveryOutcome` does not exist.

- [ ] **Step 3: Write minimal implementation**

Create `backend/src/services/deliveryOutcome.ts`:
```typescript
export interface LineOutcome { onTime: boolean; reason: 'late' | 'short' | 'expired' | null }

export function classifyLine(args: {
  qty: number
  dispatchedByDue: number
  finalDispatched: number
  poExpired: boolean
}): LineOutcome {
  if (args.dispatchedByDue >= args.qty) return { onTime: true, reason: null }
  if (args.poExpired) return { onTime: false, reason: 'expired' }
  if (args.finalDispatched >= args.qty) return { onTime: false, reason: 'late' }
  return { onTime: false, reason: 'short' }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-outcome-classify.ts`
Expected: PASS (all four).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/deliveryOutcome.ts backend/src/test-outcome-classify.ts
git commit -m "feat: delivery classifyLine (pure)"
```

---

### Task 2: Pure `buildOutcome7d`

**Files:**
- Modify: `backend/src/services/deliveryOutcome.ts`
- Test: `backend/src/test-outcome-build.ts` (create)

**Interfaces:**
- Consumes: `classifyLine` (Task 1); `OutcomeSection`, `LaggedLine` from `./dailyReview`; `startOfIstDay` from `./fgValueReport`; `soCode` from `./productionProgress`.
- Produces:
  - `interface EnrichedLine { customer: string; product: string; dueDate: Date; qty: number; packSizeGrams: number; dispatchedByDue: number; finalDispatched: number; poExpired: boolean }`
  - `buildOutcome7d(lines: EnrichedLine[], now: Date): OutcomeSection`
  - `sparkline7d`: 7 numbers, oldest→newest IST day; each = on-time rate (%) of lines due that day, `0` if none. `lagged`: all non-on-time lines, sorted by `gapKg` desc then `dueDate` desc.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-outcome-build.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { buildOutcome7d, type EnrichedLine } from './services/deliveryOutcome'

const now = new Date('2026-07-12T06:00:00Z') // 11:30 IST Jul 12
const line = (o: Partial<EnrichedLine>): EnrichedLine => ({
  customer: 'Moksh', product: 'Sharbati 1kg', dueDate: new Date('2026-07-11T06:00:00Z'),
  qty: 100, packSizeGrams: 1000, dispatchedByDue: 100, finalDispatched: 100, poExpired: false, ...o,
})

test('rate counts on-time lines; kg-weights by pack size', () => {
  const lines = [
    line({}),                                                   // on-time, 100kg
    line({ dispatchedByDue: 0, finalDispatched: 50, qty: 200, packSizeGrams: 1000 }), // short, 200kg
  ]
  const o = buildOutcome7d(lines, now)
  assert.equal(o.lines.total, 2)
  assert.equal(o.lines.onTime, 1)
  assert.equal(o.onTimeRate, 50)                 // 1 of 2
  assert.equal(o.onTimeRateKg, 33)               // 100 on-time of 300 kg → 33%
  assert.equal(o.sparkline7d.length, 7)
})

test('lagged list carries reason + gapKg, worst-first', () => {
  const lines = [
    line({ product: 'A', dispatchedByDue: 0, finalDispatched: 20, qty: 100, packSizeGrams: 1000 }), // short, gap 80kg
    line({ product: 'B', dispatchedByDue: 0, finalDispatched: 100, qty: 100, packSizeGrams: 1000 }), // late, gap 0
  ]
  const o = buildOutcome7d(lines, now)
  assert.equal(o.lagged.length, 2)
  assert.equal(o.lagged[0].product, 'A')         // bigger gap first
  assert.equal(o.lagged[0].reason, 'short')
  assert.equal(o.lagged[0].gapKg, 80)
  assert.equal(o.lagged[1].reason, 'late')
  assert.equal(o.lagged[1].gapKg, 0)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-outcome-build.ts`
Expected: FAIL — `buildOutcome7d` / `EnrichedLine` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/deliveryOutcome.ts`:
```typescript
import type { OutcomeSection, LaggedLine } from './dailyReview'
import { startOfIstDay } from './fgValueReport'
import { soCode } from './productionProgress'

const DAY_MS = 24 * 60 * 60 * 1000

export interface EnrichedLine {
  customer: string
  product: string
  dueDate: Date
  qty: number
  packSizeGrams: number
  dispatchedByDue: number
  finalDispatched: number
  poExpired: boolean
}

const kgOf = (l: EnrichedLine) => (l.qty * l.packSizeGrams) / 1000

export function buildOutcome7d(lines: EnrichedLine[], now: Date): OutcomeSection {
  const classified = lines.map((l) => ({ l, c: classifyLine(l) }))
  const total = classified.length
  const onTime = classified.filter((x) => x.c.onTime).length
  const onTimeKg = classified.filter((x) => x.c.onTime).reduce((s, x) => s + kgOf(x.l), 0)
  const totalKg = classified.reduce((s, x) => s + kgOf(x.l), 0)

  // 7-day sparkline (oldest→newest), rate per IST due-day
  const today = startOfIstDay(now).getTime()
  const sparkline7d: number[] = []
  for (let i = 6; i >= 0; i--) {
    const dayStart = today - i * DAY_MS
    const dayLines = classified.filter((x) => startOfIstDay(x.l.dueDate).getTime() === dayStart)
    sparkline7d.push(dayLines.length === 0 ? 0 : Math.round((dayLines.filter((x) => x.c.onTime).length / dayLines.length) * 100))
  }

  const lagged: LaggedLine[] = classified
    .filter((x) => !x.c.onTime)
    .map((x) => ({
      soCode: soCode(x.l.customer, x.l.dueDate),
      customer: x.l.customer,
      product: x.l.product,
      dueDate: x.l.dueDate.toISOString(),
      reason: x.c.reason as 'late' | 'short' | 'expired',
      gapKg: Math.round((Math.max(0, x.l.qty - x.l.finalDispatched) * x.l.packSizeGrams) / 1000),
    }))
    .sort((a, b) => b.gapKg - a.gapKg || b.dueDate.localeCompare(a.dueDate))

  return {
    onTimeRate: total === 0 ? null : Math.round((onTime / total) * 100),
    onTimeRateKg: totalKg === 0 ? null : Math.round((onTimeKg / totalKg) * 100),
    lines: { onTime, total },
    sparkline7d,
    lagged,
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-outcome-build.ts`
Expected: PASS (both).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/deliveryOutcome.ts backend/src/test-outcome-build.ts
git commit -m "feat: delivery buildOutcome7d (pure)"
```

---

### Task 3: DB wrapper `computeOutcome7d` + wire into `computeDailyReview`

**Files:**
- Create: `backend/src/services/deliveryOutcomeDb.ts`
- Modify: `backend/src/services/dailyReview.ts`
- Test: `backend/src/test-outcome-db.ts` (create), `backend/src/test-daily-review-service.ts` (modify)

**Interfaces:**
- Consumes: `PoDraft`, `Challan` models; `buildOutcome7d`, `EnrichedLine` (Task 2); `startOfIstDay` (`./fgValueReport`).
- Produces: `async function computeOutcome7d(orgId: string, now: Date): Promise<OutcomeSection>`. `computeDailyReview` sets `payload.outcome7d = await computeOutcome7d(orgId, now)`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-outcome-db.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import mongoose from 'mongoose'
import { makePoDraft, makeChallan } from './test/http'
import { computeOutcome7d } from './services/deliveryOutcomeDb'

const now = new Date('2026-07-12T06:00:00Z')

test('a line fully shipped by its due date counts on-time', async () => {
  await connectDB()
  const orgId = 'oc-1'
  const jobId = new mongoose.Types.ObjectId()
  const due = new Date('2026-07-10T06:00:00Z') // 2 days ago, in the 7d window
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-1', clientName: 'Moksh', dispatchTargetDate: due,
    lines: [{ clientSku: 'S1', qty: 100, packSizeGrams: 1000, productLabel: 'Sharbati 1kg', jobId }],
  })
  await makeChallan(orgId, {
    status: 'dispatched', dispatchedAt: new Date('2026-07-10T03:00:00Z'), // before end of due day
    lines: [{ jobId, dispatchedUnits: 100 }],
  })
  const o = await computeOutcome7d(orgId, now)
  assert.equal(o.lines.total, 1)
  assert.equal(o.lines.onTime, 1)
  assert.equal(o.onTimeRate, 100)
  assert.equal(o.lagged.length, 0)
})

test('a short line is lagged with a kg gap', async () => {
  await connectDB()
  const orgId = 'oc-2'
  const jobId = new mongoose.Types.ObjectId()
  const due = new Date('2026-07-10T06:00:00Z')
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-2', clientName: 'Zepto', dispatchTargetDate: due,
    lines: [{ clientSku: 'S1', qty: 100, packSizeGrams: 1000, productLabel: 'Ragi 1kg', jobId }],
  })
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: new Date('2026-07-10T03:00:00Z'), lines: [{ jobId, dispatchedUnits: 60 }] })
  const o = await computeOutcome7d(orgId, now)
  assert.equal(o.onTimeRate, 0)
  assert.equal(o.lagged.length, 1)
  assert.equal(o.lagged[0].reason, 'short')
  assert.equal(o.lagged[0].gapKg, 40) // (100−60)×1000/1000
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-outcome-db.ts`
Expected: FAIL — module `./services/deliveryOutcomeDb` does not exist.

- [ ] **Step 3: Write the DB wrapper**

Create `backend/src/services/deliveryOutcomeDb.ts`:
```typescript
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import type { OutcomeSection } from './dailyReview'
import { startOfIstDay } from './fgValueReport'
import { buildOutcome7d, type EnrichedLine } from './deliveryOutcome'

const DAY_MS = 24 * 60 * 60 * 1000

export async function computeOutcome7d(orgId: string, now: Date): Promise<OutcomeSection> {
  const to = new Date(startOfIstDay(now).getTime() + DAY_MS)          // end of today IST
  const from = new Date(startOfIstDay(now).getTime() - 6 * DAY_MS)    // start of 6 days ago IST
  const pos = await PoDraft.find({
    orgId, status: { $in: ['created', 'completed', 'expired'] },
    dispatchTargetDate: { $gte: from, $lt: to },
  }).lean()

  // collect all line jobIds, load their dispatch movements
  const jobIds = pos.flatMap((po: any) => (po.lines ?? []).map((l: any) => l.jobId).filter(Boolean))
  const challans = await Challan.find({ orgId, status: 'dispatched', 'lines.jobId': { $in: jobIds } })
    .select('dispatchedAt lines').lean()
  // per jobId → list of { at, units }
  const movesByJob = new Map<string, { at: Date; units: number }[]>()
  for (const ch of challans as any[]) {
    for (const l of ch.lines ?? []) {
      if (!l.jobId) continue
      const k = String(l.jobId)
      const arr = movesByJob.get(k) ?? []
      arr.push({ at: ch.dispatchedAt, units: l.dispatchedUnits ?? 0 })
      movesByJob.set(k, arr)
    }
  }

  const lines: EnrichedLine[] = []
  for (const po of pos as any[]) {
    const due: Date = po.dispatchTargetDate
    const dueEnd = new Date(startOfIstDay(due).getTime() + DAY_MS)
    for (const l of po.lines ?? []) {
      const moves = l.jobId ? (movesByJob.get(String(l.jobId)) ?? []) : []
      const byDue = moves.filter((m) => m.at && m.at < dueEnd).reduce((s, m) => s + m.units, 0)
      const final = moves.reduce((s, m) => s + m.units, 0)
      lines.push({
        customer: po.clientName ?? '',
        product: l.productLabel ?? l.clientSku ?? 'Line',
        dueDate: due,
        qty: Number(l.qty ?? 0),
        packSizeGrams: Number(l.packSizeGrams ?? 0),
        dispatchedByDue: byDue,
        finalDispatched: final,
        poExpired: po.status === 'expired',
      })
    }
  }

  return buildOutcome7d(lines, now)
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-outcome-db.ts`
Expected: PASS (both).

- [ ] **Step 5: Wire into `computeDailyReview`**

In `backend/src/services/dailyReview.ts`, add `import { computeOutcome7d } from './deliveryOutcomeDb'`, and in `computeDailyReview` (before the `if (opts.includeValue)` block, alongside the production/stockout assignments) set:
```typescript
  payload.outcome7d = await computeOutcome7d(orgId, now)
```

- [ ] **Step 6: Update the service test**

Append to `backend/src/test-daily-review-service.ts`:
```typescript
test('computeDailyReview populates outcome7d shape', async () => {
  await connectDB()
  const p = await computeDailyReview('empty-outcome-org', { now: new Date('2026-07-12T12:00:00Z') })
  assert.equal(p.outcome7d.sparkline7d.length, 7)
  assert.ok(Array.isArray(p.outcome7d.lagged))
  assert.equal(p.outcome7d.onTimeRate, null) // no due lines → null
})
```

- [ ] **Step 7: Run both affected test files**

Run: `cd backend && npx vitest run src/test-outcome-db.ts src/test-daily-review-service.ts src/test-daily-review-route.ts`
Expected: PASS all.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/deliveryOutcomeDb.ts backend/src/services/dailyReview.ts backend/src/test-outcome-db.ts backend/src/test-daily-review-service.ts
git commit -m "feat: wire delivery outcome into daily-review"
```

---

## Self-Review

- **Spec coverage (§5):** on-time definition (cumulative dispatched by due IST day) → classifyLine + DB by-due split; rolling-7d cohort → DB `from/to`; rate count + kg → buildOutcome7d; 7-day sparkline → buildOutcome7d; what-lagged with reason + gapKg → buildOutcome7d; wired into payload → Task 3. Cumulative-from-PO-open rule (§3.1) is respected — dispatch is summed across all matching challans, only the *cohort* is date-bounded.
- **Placeholder scan:** none — concrete code + commands throughout.
- **Type consistency:** `OutcomeSection`/`LaggedLine` imported from `dailyReview.ts` (never redefined); `EnrichedLine` defined once in `deliveryOutcome.ts`, produced by the DB wrapper and consumed by `buildOutcome7d`; `classifyLine` signature stable across tasks.
- **Model imports:** default exports (`PoDraft`, `Challan`) per repo convention — matches Plan 3 usage.
