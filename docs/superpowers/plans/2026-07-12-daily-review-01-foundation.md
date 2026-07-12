# Daily Review Dashboard — Plan 1: Foundation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the `analyst` role, IST rolling-window helpers, and a gated `GET /api/daily-review` endpoint that returns a well-typed (empty) skeleton payload, plus a stub frontend page — so later phases just fill in each section.

**Architecture:** Follow the existing `fgValueReport` service pattern (typed skeleton returned by an async `computeDailyReview`), the `finishedGoods` route pattern (role-gated `router.get` in `createApp()`), and the existing IST helpers in `services/fgValueReport.ts`. Money (₹) is gated **server-side**: the route passes `includeValue = hasRole('plant_manager')` into the service, which only then attaches a `value` object.

**Tech Stack:** TypeScript · Express · Mongoose · Vitest (`test-*.ts`, mongodb-memory-server) · React 19 · Vite · Tailwind v4.

## Global Constraints

- Backend tests are `backend/src/test-*.ts`, run with `npx vitest run <file>`; globals on; DB via `await connectDB()`; auth via `as({ roles, orgId, uid })` from `./test/http`.
- Routes registered in `backend/src/app.ts` `createApp()` as `app.use('/api/<path>', <router>)`.
- Role check idiom: `if (!ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })`. Error codes are opaque strings, logged server-side only.
- **Units-led. ₹ only for `plant_manager`, omitted server-side otherwise.** Access roles for this endpoint: `analyst`, `plant_manager`, `ops_manager`.
- The `analyst` role string must be added in **four** places: `services/roles.ts` (`ROLES` + `ROLE_PRIORITY`), `models/User.ts` enum, `frontend/src/auth/AuthContext.tsx` `Role`, `frontend/src/nav/navItems.ts` `ALL_ROLES`.
- No frontend test harness exists — frontend tasks are verified with `npx tsc --noEmit` and `npm run build`, not unit tests.
- IST helpers live in `backend/src/services/fgValueReport.ts` (`IST_MS`, `DAY_MS`, `startOfIstDay`). Add new ones there and export them.

---

### Task 1: Add the `analyst` role

**Files:**
- Modify: `backend/src/services/roles.ts`
- Modify: `backend/src/models/User.ts`
- Modify: `frontend/src/auth/AuthContext.tsx`
- Modify: `frontend/src/nav/navItems.ts`
- Test: `backend/src/test-analyst-role.ts` (create)

**Interfaces:**
- Produces: role string `'analyst'` accepted by `User` validation and present in `ROLES`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-analyst-role.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { ROLES } from './services/roles'
import { User } from './models/User'

test('analyst is a known role', () => {
  assert.ok((ROLES as readonly string[]).includes('analyst'))
})

test('a user can be created with the analyst role', async () => {
  await connectDB()
  const u = await User.create({ uid: 'a1', orgId: 'role-test', displayName: 'Analyst', roles: ['analyst'] })
  assert.deepEqual(u.roles, ['analyst'])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-analyst-role.ts`
Expected: FAIL — `ROLES` lacks `'analyst'` and/or User enum validation rejects `'analyst'`.

- [ ] **Step 3: Add `analyst` to `services/roles.ts`**

In `backend/src/services/roles.ts`, add `'analyst'` to both arrays:
```typescript
export const ROLES = [
  'plant_manager', 'ops_manager', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer',
] as const

export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'miller', 'siever', 'packer',
]
```

- [ ] **Step 4: Add `analyst` to the `User` model enum**

In `backend/src/models/User.ts`, add `'analyst'` to the `roles.enum` array:
```typescript
  enum: ['plant_manager','ops_manager','analyst','quality_manager','supervisor',
         'inventory_manager','miller','siever','packer'],
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-analyst-role.ts`
Expected: PASS (both tests).

- [ ] **Step 6: Add `analyst` to the frontend `Role` type and nav roles**

In `frontend/src/auth/AuthContext.tsx`:
```typescript
export type Role = 'plant_manager' | 'ops_manager' | 'analyst' | 'quality_manager' | 'supervisor' |
            'inventory_manager' | 'miller' | 'siever' | 'packer'
```
In `frontend/src/nav/navItems.ts`, add `'analyst'` to `ALL_ROLES`:
```typescript
const ALL_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer',
]
```

- [ ] **Step 7: Verify frontend types compile**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/roles.ts backend/src/models/User.ts backend/src/test-analyst-role.ts frontend/src/auth/AuthContext.tsx frontend/src/nav/navItems.ts
git commit -m "feat: add analyst role"
```

---

### Task 2: IST rolling-window helpers

**Files:**
- Modify: `backend/src/services/fgValueReport.ts`
- Test: `backend/src/test-ist-windows.ts` (create)

**Interfaces:**
- Produces:
  - `startOfIstWeek(d: Date): Date` — Monday 00:00 IST of `d`'s week, as a UTC instant.
  - `rollingWindowIst(now: Date, hours: number): { from: Date; to: Date }` — `{ from: now - hours, to: now }`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-ist-windows.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { startOfIstWeek, rollingWindowIst, IST_MS, DAY_MS } from './services/fgValueReport'

test('startOfIstWeek returns Monday 00:00 IST', () => {
  // 2026-07-12 is a Sunday; IST week Monday is 2026-07-06
  const wed = new Date('2026-07-08T09:00:00Z') // Wed 14:30 IST
  const mon = startOfIstWeek(wed)
  // Monday 2026-07-06 00:00 IST == 2026-07-05T18:30:00Z
  assert.equal(mon.toISOString(), '2026-07-05T18:30:00.000Z')
})

test('rollingWindowIst spans the given hours ending at now', () => {
  const now = new Date('2026-07-12T03:00:00Z')
  const w = rollingWindowIst(now, 24)
  assert.equal(w.to.getTime(), now.getTime())
  assert.equal(w.from.getTime(), now.getTime() - 24 * 3600 * 1000)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-ist-windows.ts`
Expected: FAIL — `startOfIstWeek` / `rollingWindowIst` not exported.

- [ ] **Step 3: Add the helpers to `fgValueReport.ts`**

In `backend/src/services/fgValueReport.ts`, directly below the existing `startOfIstDay`:
```typescript
export function startOfIstWeek(d: Date): Date {
  const day = startOfIstDay(d)
  const dow = new Date(day.getTime() + IST_MS).getUTCDay() // 0=Sun..6=Sat, in IST
  const daysBack = dow === 0 ? 6 : dow - 1                 // Monday = start of week
  return new Date(day.getTime() - daysBack * DAY_MS)
}

export function rollingWindowIst(now: Date, hours: number): { from: Date; to: Date } {
  return { from: new Date(now.getTime() - hours * 3600 * 1000), to: now }
}
```
(`IST_MS` and `DAY_MS` are already exported constants in this file.)

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-ist-windows.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/fgValueReport.ts backend/src/test-ist-windows.ts
git commit -m "feat: add IST week + rolling-window helpers"
```

---

### Task 3: `dailyReview` service skeleton + types

**Files:**
- Create: `backend/src/services/dailyReview.ts`
- Test: `backend/src/test-daily-review-service.ts` (create)

**Interfaces:**
- Produces:
  - Types: `DailyReviewPayload`, `ThroughputTile`, `OrderCard`, `OutcomeSection`, `RiskSection` (empty-able skeletons).
  - `computeDailyReview(orgId: string, opts?: { now?: Date; includeValue?: boolean }): Promise<DailyReviewPayload>` — returns a payload with **empty** section collections; attaches `value: { currency: 'INR' }` **only** when `opts.includeValue` is true.
- Consumes: `startOfIstDay` from `./fgValueReport`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-daily-review-service.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { computeDailyReview } from './services/dailyReview'

test('skeleton payload has all three sections, empty', async () => {
  const p = await computeDailyReview('org-x', { now: new Date('2026-07-12T03:00:00Z') })
  assert.ok(typeof p.date === 'string')
  assert.deepEqual(p.production.throughput24h, [])
  assert.deepEqual(p.production.orders, [])
  assert.deepEqual(p.production.allOpenByProduct, [])
  assert.deepEqual(p.outcome7d.lagged, [])
  assert.deepEqual(p.risks.stockouts, [])
  assert.equal(p.value, undefined) // units-led by default
})

test('value block attached only when includeValue', async () => {
  const p = await computeDailyReview('org-x', { includeValue: true, now: new Date('2026-07-12T03:00:00Z') })
  assert.deepEqual(p.value, { currency: 'INR' })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-daily-review-service.ts`
Expected: FAIL — module `./services/dailyReview` does not exist.

- [ ] **Step 3: Create the service skeleton**

Create `backend/src/services/dailyReview.ts`:
```typescript
import { startOfIstDay } from './fgValueReport'

export interface ThroughputTile {
  stage: 'milled' | 'sieved' | 'batch_coded' | 'packed' | 'dispatched'
  value: number
  unit: 'kg' | 'units'
  count: number
  countLabel: string
  deltaPct: number | null
}
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; packedKg: number }
export interface OrderCard {
  soCode: string; customer: string; dispatchDate: string
  bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[]
}
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; packedKg: number; openSoCount: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
export interface StockoutRow {
  inputId: string; name: string; category: 'grain' | 'repack' | 'additive' | 'packing'
  onHand: number; breachDate: string | null; daysToBreach: number | null
  leadTimeDays: number; color: 'red' | 'amber' | 'green'; triggerPo: string | null
}
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface RiskSection {
  stockouts: StockoutRow[]; notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]
  producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[]
}
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  risks: RiskSection
  value?: { currency: 'INR' }
}

export async function computeDailyReview(
  orgId: string,
  opts: { now?: Date; includeValue?: boolean } = {},
): Promise<DailyReviewPayload> {
  const now = opts.now ?? new Date()
  const payload: DailyReviewPayload = {
    date: startOfIstDay(now).toISOString(),
    production: { throughput24h: [], orders: [], allOpenByProduct: [] },
    outcome7d: { onTimeRate: null, onTimeRateKg: null, lines: { onTime: 0, total: 0 }, sparkline7d: [], lagged: [] },
    risks: { stockouts: [], notReadySoon: [], overdueBacklog: [], producedNotDispatched: [], shortfallExpiring: [] },
  }
  if (opts.includeValue) payload.value = { currency: 'INR' }
  return payload
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-daily-review-service.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dailyReview.ts backend/src/test-daily-review-service.ts
git commit -m "feat: add dailyReview service skeleton + types"
```

---

### Task 4: `GET /api/daily-review` route with gating

**Files:**
- Create: `backend/src/routes/dailyReview.ts`
- Modify: `backend/src/app.ts`
- Test: `backend/src/test-daily-review-route.ts` (create)

**Interfaces:**
- Consumes: `computeDailyReview` (Task 3), `requireAuth`, `hasRole` from `../middleware/auth`.
- Produces: `GET /api/daily-review` — 403 for non-access roles; 200 for `analyst`/`ops_manager` with **no** `value`; 200 for `plant_manager` **with** `value`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-daily-review-route.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { as, expectDenied } from './test/http'

const orgId = 'dr-route'

test('denies roles without dashboard access', async () => {
  await connectDB()
  expectDenied(await as({ roles: ['packer'], orgId, uid: 'p' }).get('/api/daily-review'))
})

test('analyst gets 200 with no value block', async () => {
  await connectDB()
  const res = await as({ roles: ['analyst'], orgId, uid: 'a' }).get('/api/daily-review')
  assert.equal(res.status, 200)
  assert.equal(res.body.value, undefined)
  assert.ok(Array.isArray(res.body.production.throughput24h))
})

test('plant_manager gets 200 with value block', async () => {
  await connectDB()
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/daily-review')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.value, { currency: 'INR' })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-daily-review-route.ts`
Expected: FAIL — route not registered (404), so `expectDenied`/status assertions fail.

- [ ] **Step 3: Create the route module**

Create `backend/src/routes/dailyReview.ts`:
```typescript
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { computeDailyReview } from '../services/dailyReview'

const router = Router()
const ACCESS_ROLES = ['analyst', 'plant_manager', 'ops_manager']
const DAILY_REVIEW_VALUE_ROLES = ['plant_manager']

router.get('/', requireAuth, async (req, res) => {
  if (!ACCESS_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const includeValue = DAILY_REVIEW_VALUE_ROLES.some(r => hasRole(res, r))
    res.json(await computeDailyReview(res.locals.orgId, { includeValue }))
  } catch (err) {
    console.error('[daily-review]', err)
    res.status(400).json({ error: 'daily_review_failed' })
  }
})

export default router
```

- [ ] **Step 4: Register the router in `app.ts`**

In `backend/src/app.ts`, add the import near the other route imports and the registration near the other `app.use('/api/...')` lines:
```typescript
import dailyReviewRouter from './routes/dailyReview'
// ...
app.use('/api/daily-review', dailyReviewRouter)
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-daily-review-route.ts`
Expected: PASS (all three tests).

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/dailyReview.ts backend/src/app.ts backend/src/test-daily-review-route.ts
git commit -m "feat: add gated /api/daily-review endpoint"
```

---

### Task 5: Frontend stub page + api helper + gated nav

**Files:**
- Create: `frontend/src/dailyreview/api.ts`
- Create: `frontend/src/dailyreview/DailyReviewPage.tsx`
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/nav/navItems.ts`

**Interfaces:**
- Consumes: `apiGet` from `../api/client`; the `GET /api/daily-review` payload shape from Task 3.
- Produces: route `/daily-review` and a nav entry gated to `analyst`/`plant_manager`/`ops_manager`.

- [ ] **Step 1: Create the api helper**

Create `frontend/src/dailyreview/api.ts`:
```typescript
import { apiGet } from '../api/client'

export interface DailyReviewPayload {
  date: string
  production: { throughput24h: unknown[]; orders: unknown[]; allOpenByProduct: unknown[] }
  outcome7d: { onTimeRate: number | null; lagged: unknown[] }
  risks: { stockouts: unknown[] }
  value?: { currency: string }
}

export function fetchDailyReview(): Promise<DailyReviewPayload> {
  return apiGet<DailyReviewPayload>('/daily-review')
}
```
(Note: `apiGet` prefixes the API base; pass `/daily-review`, not `/api/daily-review`, matching the watchtower helper convention.)

- [ ] **Step 2: Create the stub page**

Create `frontend/src/dailyreview/DailyReviewPage.tsx`:
```typescript
import { useEffect, useState } from 'react'
import { fetchDailyReview, type DailyReviewPayload } from './api'

export default function DailyReviewPage() {
  const [data, setData] = useState<DailyReviewPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fetchDailyReview().then(d => { if (live) setData(d) }).catch(e => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [])
  return (
    <div className="p-4 md:p-6 space-y-4">
      <h1 className="text-xl font-semibold">Daily Review</h1>
      {error && <p className="text-red-600 text-sm">{error}</p>}
      <pre className="text-xs bg-gray-50 p-3 rounded overflow-auto">{JSON.stringify(data, null, 2)}</pre>
    </div>
  )
}
```

- [ ] **Step 3: Register the route in `App.tsx`**

In `frontend/src/App.tsx`, add the import and a route inside the protected `<Routes>` block (match the existing style — direct import like `WatchTowerPage`):
```typescript
import DailyReviewPage from './dailyreview/DailyReviewPage'
// ... inside <Routes>:
<Route path="/daily-review" element={<DailyReviewPage />} />
```

- [ ] **Step 4: Add the gated nav entry**

In `frontend/src/nav/navItems.ts`, add a `Gauge`-style entry (reuse an already-imported lucide icon, e.g. `LayoutDashboard`; add it to the existing lucide import) gated to the three roles. Add near the other Production/Work entries:
```typescript
{ label: 'Daily Review', path: '/daily-review', icon: LayoutDashboard, roles: ['analyst', 'plant_manager', 'ops_manager'] },
```
Ensure `LayoutDashboard` is added to the `lucide-react` import at the top of the file.

- [ ] **Step 5: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: type-check clean, build succeeds.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/dailyreview/api.ts frontend/src/dailyreview/DailyReviewPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat: add Daily Review stub page + gated nav"
```

---

## Self-Review

- **Spec coverage (foundation slice):** analyst role (§2/§13) → Task 1; IST rolling helpers (§3/§7) → Task 2; gated endpoint + skeleton payload shape (§7) → Tasks 3–4; units-led/₹-gating (§2) → Task 4 (`includeValue`); page+nav gating (§8) → Task 5. Section *content* (throughput, fill, outcome, stockout) is intentionally out of scope for this plan — Plans 2–5.
- **Placeholder scan:** none — every step has concrete code/commands.
- **Type consistency:** `computeDailyReview(orgId, {now?, includeValue?})` and `DailyReviewPayload` are defined in Task 3 and consumed unchanged in Task 4; `value: { currency: 'INR' }` shape is asserted identically in the service test and the route test; frontend `DailyReviewPayload` is a loose structural mirror (later plans tighten it).
