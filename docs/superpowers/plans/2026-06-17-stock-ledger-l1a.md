# Intermediate-Goods Stock — L1a Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Derive per-`grainVariety` intermediate-goods (atta) stock from existing primitives, project shortfall over a configurable working-day horizon, and let supervisors adjust physical counts.

**Architecture:** Stock is computed, not stored: `Σ sieved(SubLots×kgPerDrum) − Σ packed(packedTotalKg|fill PackTally) + Σ StockAdjustment`, keyed on `grainVariety`. Two pure functions (`combineStock`, `walkProjection`) carry the logic and are unit-tested by an assertion script; DB aggregation wraps them. A `/api/stock` route serves the view; a `StockAdjustment` collection is the one new primitive.

**Tech Stack:** Express 5 + Mongoose, React 19 + Vite + Tailwind, TypeScript. No test framework — pure functions verified by a `ts-node` assertion script (added to `npm test`); rest by `tsc` + `vite build` + manual.

**Spec:** `docs/superpowers/specs/2026-06-17-intermediate-goods-stock-design.md` (L1a = derived stock + projection + adjustment + view + config; L1b = declared-empty flag + packer-card stock; L2 = alert — both separate plans.)

**Verify commands:** backend `cd ~/code/mflow/backend && npx tsc --noEmit`; tests `npm test`; frontend `cd ~/code/mflow/frontend && npx tsc -b`.

---

## File Structure

| File | Responsibility | Action |
|------|----------------|--------|
| `backend/src/services/stock.ts` | Pure `combineStock` + `walkProjection`; DB `computeStock`, `projectShortfall` | Create |
| `backend/src/test-stock.ts` | Assertions for the pure functions | Create |
| `backend/src/models/StockAdjustment.ts` | The one new primitive | Create |
| `backend/src/routes/stock.ts` | GET `/stock`, POST/GET `/stock/adjustments` | Create |
| `backend/src/index.ts` | Register `/api/stock` | Modify |
| `backend/src/models/Organization.ts` | `settings.stockHorizonDays` | Modify |
| `backend/src/routes/admin.ts` | scheduling-config accepts `stockHorizonDays` | Modify |
| `backend/package.json` | add test-stock to `test` | Modify |
| `frontend/src/admin/SystemAdminPage.tsx` | `stockHorizonDays` input | Modify |
| `frontend/src/stock/StockView.tsx` | Per-variety on-hand + projection + adjust | Create |
| `frontend/src/stock/api.ts` | stock API client + types | Create |
| `frontend/src/App.tsx` (or router) | `/stock` route + nav | Modify |

---

## Task 1: Pure stock functions + assertions

**Files:**
- Create: `backend/src/services/stock.ts`
- Create (test): `backend/src/test-stock.ts`

- [ ] **Step 1: Write the failing assertion script** — `backend/src/test-stock.ts`:

```ts
import assert from 'assert'
import { combineStock, walkProjection } from './services/stock'

// combineStock: onHand = produced - consumed + adjustments, per variety.
const s = combineStock(
  { sharbati: 200, ragi: 40 },   // produced
  { sharbati: 150 },             // consumed
  { sharbati: 10 },              // adjustments (found stock)
)
assert.equal(s.sharbati.onHand, 60)   // 200 - 150 + 10
assert.equal(s.ragi.onHand, 40)       // 40 - 0 + 0
assert.equal(s.sharbati.produced, 200)

// walkProjection: balance carries across days; shortfall = first day balance < 0.
const p = walkProjection(60, [
  { day: '2026-06-18', supply: 0,  demand: 80 },  // 60 - 80 = -20  -> shortfall
  { day: '2026-06-19', supply: 100, demand: 0 },  // -20 + 100 = 80
])
assert.equal(p.shortfallDay, '2026-06-18')
assert.equal(p.points[1].balance, 80)

// No shortfall when supply keeps balance >= 0.
const ok = walkProjection(100, [{ day: '2026-06-18', supply: 0, demand: 50 }])
assert.equal(ok.shortfallDay, null)

console.log('✓ stock pure-function assertions passed')
```

- [ ] **Step 2: Run it — expect FAIL** (`Cannot find module './services/stock'`):

Run: `cd ~/code/mflow/backend && npx ts-node src/test-stock.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement the pure functions** — `backend/src/services/stock.ts`:

```ts
export interface VarietyStock {
  produced: number
  consumed: number
  adjustments: number
  onHand: number
}

// on-hand per variety = produced - consumed + adjustments.
export function combineStock(
  produced: Record<string, number>,
  consumed: Record<string, number>,
  adjustments: Record<string, number>,
): Record<string, VarietyStock> {
  const varieties = new Set<string>([
    ...Object.keys(produced), ...Object.keys(consumed), ...Object.keys(adjustments),
  ])
  const out: Record<string, VarietyStock> = {}
  for (const v of varieties) {
    const p = produced[v] ?? 0
    const c = consumed[v] ?? 0
    const a = adjustments[v] ?? 0
    out[v] = { produced: p, consumed: c, adjustments: a, onHand: p - c + a }
  }
  return out
}

export interface DayPoint { day: string; supply: number; demand: number }
export interface Projection {
  shortfallDay: string | null
  points: { day: string; balance: number }[]
}

// Walk days forward; balance carries over. shortfallDay = first day balance goes negative.
export function walkProjection(onHand: number, days: DayPoint[]): Projection {
  let balance = onHand
  let shortfallDay: string | null = null
  const points: { day: string; balance: number }[] = []
  for (const d of days) {
    balance += d.supply - d.demand
    points.push({ day: d.day, balance })
    if (balance < 0 && shortfallDay === null) shortfallDay = d.day
  }
  return { shortfallDay, points }
}
```

- [ ] **Step 4: Run it — expect PASS:**

Run: `cd ~/code/mflow/backend && npx ts-node src/test-stock.ts`
Expected: `✓ stock pure-function assertions passed`.

- [ ] **Step 5: Add to npm test** — in `backend/package.json`, extend the `test` script:

```json
    "test": "ts-node src/test-scheduling.ts && ts-node src/test-purge-cleanup.ts && ts-node src/test-stock.ts",
```

- [ ] **Step 6: Commit:**

```bash
cd ~/code/mflow && git add backend/src/services/stock.ts backend/src/test-stock.ts backend/package.json
git commit -m "feat(stock): pure combineStock + walkProjection with assertions"
```

---

## Task 2: StockAdjustment model

**Files:**
- Create: `backend/src/models/StockAdjustment.ts`

- [ ] **Step 1: Create the model:**

```ts
import mongoose from 'mongoose'

// The one fact stock can't derive: a physical-count truth-up (e.g. supervisor found 2 drums).
const StockAdjustmentSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  grainVariety: { type: String, required: true },
  deltaKg: { type: Number, required: true },  // signed: +found, -write-off/spillage
  reason: { type: String, required: true },   // 'found_stock'|'spillage'|'write_off'|'correction'|free text
  source: { type: String },                   // optional tag, e.g. 'outsourced'
  createdBy: { type: String, required: true },
}, { timestamps: true })

StockAdjustmentSchema.index({ orgId: 1, grainVariety: 1 })

export default mongoose.model('StockAdjustment', StockAdjustmentSchema)
```

- [ ] **Step 2: Verify types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS.

- [ ] **Step 3: Commit:**

```bash
cd ~/code/mflow && git add backend/src/models/StockAdjustment.ts
git commit -m "feat(stock): StockAdjustment model (physical-count truth-up)"
```

---

## Task 3: DB aggregation — `computeStock(orgId)`

**Files:**
- Modify: `backend/src/services/stock.ts` (append below the pure functions)

Builds the produced/consumed/adjustment maps from existing collections, then calls `combineStock`.

- [ ] **Step 1: Add imports at the top of `stock.ts`:**

```ts
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
import StockAdjustment from '../models/StockAdjustment'
```

- [ ] **Step 2: Append `computeStock`:**

```ts
// Derive current on-hand stock per grainVariety for an org, from existing primitives.
export async function computeStock(orgId: string): Promise<Record<string, VarietyStock>> {
  const [jobs, subs, kgConfigs, adjustments] = await Promise.all([
    ProductionJob.find({ orgId }).select('_id grainVariety packSizeGrams packedTotalKg qty'),
    SubLot.find({ orgId }).select('jobId drumCount'),
    ProductConfig.find({ orgId }).select('productKey kgPerDrum'),
    StockAdjustment.find({ orgId }).select('grainVariety deltaKg'),
  ])

  // jobId -> job fields; variety -> kgPerDrum
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const kgPerDrum = new Map(kgConfigs.map(c => [c.get('productKey') as string, c.get('kgPerDrum') as number]))

  const produced: Record<string, number> = {}
  const consumed: Record<string, number> = {}
  const adj: Record<string, number> = {}

  // Produced: each sub-lot's drums × kgPerDrum(variety), attributed to its job's variety.
  for (const sl of subs) {
    const job = jobById.get(String(sl.get('jobId')))
    const variety = job?.get('grainVariety') as string | undefined
    if (!variety) continue
    const perDrum = kgPerDrum.get(variety) ?? 0
    produced[variety] = (produced[variety] ?? 0) + (sl.get('drumCount') as number) * perDrum
  }

  // Consumed: completed packing uses packedTotalKg; in-progress packing uses fill PackTally.
  const fills = await PackTally.find({ orgId, taskType: 'packer_fill_pouches' }).select('jobId count')
  const fillUnitsByJob = new Map<string, number>()
  for (const f of fills) {
    const k = String(f.get('jobId'))
    fillUnitsByJob.set(k, (fillUnitsByJob.get(k) ?? 0) + (f.get('count') as number))
  }
  for (const job of jobs) {
    const variety = job.get('grainVariety') as string | undefined
    if (!variety) continue
    const packedTotalKg = job.get('packedTotalKg') as number | undefined
    let kg = 0
    if (packedTotalKg != null && packedTotalKg > 0) {
      kg = packedTotalKg                                  // packing finished
    } else {
      const units = fillUnitsByJob.get(String(job._id)) ?? 0
      const packSize = (job.get('packSizeGrams') as number) ?? 0
      kg = (units * packSize) / 1000                      // in-progress fill
    }
    if (kg > 0) consumed[variety] = (consumed[variety] ?? 0) + kg
  }

  // Adjustments: signed deltas per variety.
  for (const a of adjustments) {
    const v = a.get('grainVariety') as string
    adj[v] = (adj[v] ?? 0) + (a.get('deltaKg') as number)
  }

  return combineStock(produced, consumed, adj)
}
```

- [ ] **Step 3: Verify types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS.

- [ ] **Step 4: Commit:**

```bash
cd ~/code/mflow && git add backend/src/services/stock.ts
git commit -m "feat(stock): computeStock derives per-variety on-hand from sublots/packing/adjustments"
```

---

## Task 4: Shortfall projection — `projectShortfall(orgId, stock, horizonDays)`

**Files:**
- Modify: `backend/src/services/stock.ts`

Demand = packing tasks' `qty` by day (representative task `packer_fill_pouches`); supply = sieving tasks' `qty` by day (`siever_sieve_run`); both from the backward-scheduled `dueDate`.

- [ ] **Step 1: Add the Task import** at the top of `stock.ts`:

```ts
import Task from '../models/Task'
```

- [ ] **Step 2: Append `projectShortfall`:**

```ts
export interface VarietyProjection {
  onHand: number
  shortfallDay: string | null
  points: { day: string; balance: number }[]
}

const isoDay = (d: Date) => new Date(d).toISOString().slice(0, 10)

// Walk the next `horizonDays` for each variety: + sieving supply, - packing demand, from due dates.
export async function projectShortfall(
  orgId: string,
  stock: Record<string, VarietyStock>,
  horizonDays: number,
): Promise<Record<string, VarietyProjection>> {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0)
  const end = new Date(today); end.setUTCDate(end.getUTCDate() + horizonDays)
  const startIso = isoDay(today), endIso = isoDay(end)

  const tasks = await Task.find({
    orgId,
    taskType: { $in: ['packer_fill_pouches', 'siever_sieve_run'] },
    status: { $ne: 'done' },
    dueDate: { $ne: null },
  }).select('jobId taskType dueDate')

  const jobs = await ProductionJob.find({ orgId }).select('_id grainVariety qty')
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  // variety -> day -> { supply, demand }
  const byVarDay = new Map<string, Map<string, { supply: number; demand: number }>>()
  for (const t of tasks) {
    const due = t.get('dueDate') as Date | undefined
    if (!due) continue
    const day = isoDay(due)
    if (day < startIso || day > endIso) continue
    const job = jobById.get(String(t.get('jobId')))
    const variety = job?.get('grainVariety') as string | undefined
    if (!variety) continue
    const qty = (job?.get('qty') as number) ?? 0
    if (!byVarDay.has(variety)) byVarDay.set(variety, new Map())
    const dayMap = byVarDay.get(variety)!
    if (!dayMap.has(day)) dayMap.set(day, { supply: 0, demand: 0 })
    const cell = dayMap.get(day)!
    if (t.get('taskType') === 'packer_fill_pouches') cell.demand += qty
    else cell.supply += qty
  }

  const out: Record<string, VarietyProjection> = {}
  const varieties = new Set<string>([...Object.keys(stock), ...byVarDay.keys()])
  for (const variety of varieties) {
    const dayMap = byVarDay.get(variety) ?? new Map<string, { supply: number; demand: number }>()
    const days: DayPoint[] = [...dayMap.keys()].sort().map(day => ({ day, ...dayMap.get(day)! }))
    const onHand = stock[variety]?.onHand ?? 0
    const proj = walkProjection(onHand, days)
    out[variety] = { onHand, shortfallDay: proj.shortfallDay, points: proj.points }
  }
  return out
}
```

- [ ] **Step 3: Verify types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS.

- [ ] **Step 4: Commit:**

```bash
cd ~/code/mflow && git add backend/src/services/stock.ts
git commit -m "feat(stock): projectShortfall walks demand/supply over the horizon from due dates"
```

---

## Task 5: Config — `stockHorizonDays`

**Files:**
- Modify: `backend/src/models/Organization.ts`
- Modify: `backend/src/routes/admin.ts` (the `scheduling-config` GET + PATCH added earlier)

- [ ] **Step 1: Add the setting** in `Organization.ts`, next to `leadTimeOffsetDays`:

```ts
    stockHorizonDays: { type: Number, default: 3 }, // shortfall look-ahead; set >= outsource lead
```

- [ ] **Step 2: Return it from GET `/admin/scheduling-config`** — add to the response object:

```ts
    stockHorizonDays: s?.stockHorizonDays ?? 3,
```

- [ ] **Step 3: Accept it in PATCH `/admin/scheduling-config`** — add this block alongside the offset/off-day validation:

```ts
  if (body.stockHorizonDays !== undefined) {
    const h = Number(body.stockHorizonDays)
    if (!Number.isInteger(h) || h < 1 || h > 30) return res.status(400).json({ error: 'invalid_horizon' })
    set['settings.stockHorizonDays'] = h
  }
```

- [ ] **Step 4: Verify types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS.

- [ ] **Step 5: Commit:**

```bash
cd ~/code/mflow && git add backend/src/models/Organization.ts backend/src/routes/admin.ts
git commit -m "feat(stock): stockHorizonDays org setting + scheduling-config wiring"
```

---

## Task 6: Stock routes (`/api/stock`)

**Files:**
- Create: `backend/src/routes/stock.ts`
- Modify: `backend/src/index.ts`

- [ ] **Step 1: Create `backend/src/routes/stock.ts`:**

```ts
import { Router } from 'express'
import Organization from '../models/Organization'
import StockAdjustment from '../models/StockAdjustment'
import { requireAuth } from '../middleware/auth'
import { computeStock, projectShortfall } from '../services/stock'

const router = Router()
const STOCK_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const REASONS = new Set(['found_stock', 'spillage', 'write_off', 'correction'])

// Per-variety on-hand + shortfall projection.
router.get('/', requireAuth, async (_req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
    const horizonDays = (org?.get('settings')?.stockHorizonDays as number) ?? 3
    const stock = await computeStock(res.locals.orgId)
    const projection = await projectShortfall(res.locals.orgId, stock, horizonDays)
    res.json({ horizonDays, stock, projection })
  } catch (err) {
    console.error('[stock get]', err)
    res.status(400).json({ error: 'stock_failed' })
  }
})

router.get('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const filter: Record<string, unknown> = { orgId: res.locals.orgId }
  if (req.query.variety) filter.grainVariety = String(req.query.variety)
  const items = await StockAdjustment.find(filter).sort({ createdAt: -1 }).limit(100)
  res.json(items)
})

router.post('/adjustments', requireAuth, async (req, res) => {
  if (!STOCK_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const grainVariety = String(req.body?.grainVariety ?? '').trim()
  const deltaKg = Number(req.body?.deltaKg)
  const reason = String(req.body?.reason ?? '').trim()
  if (!grainVariety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(deltaKg) || deltaKg === 0) return res.status(400).json({ error: 'invalid_delta' })
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  try {
    const adj = await StockAdjustment.create({
      orgId: res.locals.orgId, grainVariety, deltaKg,
      reason: REASONS.has(reason) ? reason : reason.slice(0, 120),
      createdBy: res.locals.uid,
    })
    res.json(adj)
  } catch (err) {
    console.error('[stock adjust]', err)
    res.status(400).json({ error: 'stock_adjust_failed' })
  }
})

export default router
```

- [ ] **Step 2: Register the route** in `backend/src/index.ts` — add the import near the other route imports and mount it after `adminRouter`:

```ts
import stockRouter from './routes/stock'
// ...
app.use('/api/stock', stockRouter)
```

- [ ] **Step 3: Verify types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS.

- [ ] **Step 4: Manual smoke (optional):** restart backend (`~/code/mflow/dev.sh`); as plant_manager the StockView (next task) will hit this. Or check the route is mounted (404 vanishes).

- [ ] **Step 5: Commit:**

```bash
cd ~/code/mflow && git add backend/src/routes/stock.ts backend/src/index.ts
git commit -m "feat(stock): /api/stock route (on-hand + projection + adjustments)"
```

---

## Task 7: Frontend — stock API client

**Files:**
- Create: `frontend/src/stock/api.ts`

- [ ] **Step 1: Create `frontend/src/stock/api.ts`:**

```ts
import { apiGet, apiPost } from '../api/client'

export interface VarietyStock { produced: number; consumed: number; adjustments: number; onHand: number }
export interface VarietyProjection { onHand: number; shortfallDay: string | null; points: { day: string; balance: number }[] }
export interface StockResponse {
  horizonDays: number
  stock: Record<string, VarietyStock>
  projection: Record<string, VarietyProjection>
}

export const getStock = () => apiGet<StockResponse>('/stock')
export const addAdjustment = (grainVariety: string, deltaKg: number, reason: string) =>
  apiPost('/stock/adjustments', { grainVariety, deltaKg, reason })
```

- [ ] **Step 2: Verify types:** `cd ~/code/mflow/frontend && npx tsc -b` → PASS.

- [ ] **Step 3: Commit:**

```bash
cd ~/code/mflow && git add frontend/src/stock/api.ts
git commit -m "feat(stock): frontend stock API client + types"
```

---

## Task 8: Frontend — StockView page (on-hand, projection, adjust)

**Files:**
- Create: `frontend/src/stock/StockView.tsx`
- Modify: `frontend/src/App.tsx` (route)
- Modify: `frontend/src/admin/SystemAdminPage.tsx` (nav link)

- [ ] **Step 1: Create `frontend/src/stock/StockView.tsx`:**

```tsx
import { useEffect, useState } from 'react'
import { getStock, addAdjustment, type StockResponse } from './api'

const REASONS = ['found_stock', 'spillage', 'write_off', 'correction'] as const

export default function StockView() {
  const [data, setData] = useState<StockResponse | null>(null)
  const [variety, setVariety] = useState('')
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState<string>('found_stock')
  const [err, setErr] = useState<string | null>(null)

  const load = async () => setData(await getStock())
  useEffect(() => { load() }, [])

  const submit = async () => {
    setErr(null)
    const d = Number(delta)
    if (!variety || !Number.isFinite(d) || d === 0) { setErr('Pick a variety and a non-zero kg.'); return }
    try { await addAdjustment(variety, d, reason); setDelta(''); await load() }
    catch { setErr("Couldn't save — check your permissions.") }
  }

  if (!data) return <div className="p-4 text-sm text-gray-500">Loading stock…</div>
  const varieties = Object.keys(data.stock).sort()

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Intermediate-Goods Stock</h1>
        <span className="text-xs text-gray-400">horizon {data.horizonDays}d</span>
      </div>

      {varieties.length === 0 && <p className="text-sm text-gray-400">No stock yet.</p>}

      {varieties.map(v => {
        const s = data.stock[v]
        const proj = data.projection[v]
        const short = proj?.shortfallDay
        return (
          <div key={v} className={`bg-white rounded-lg p-4 shadow-sm border-l-4 ${short ? 'border-l-red-500' : 'border-l-green-500'}`}>
            <div className="flex justify-between items-baseline">
              <p className="font-semibold capitalize">{v}</p>
              {short
                ? <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">short {short}</span>
                : <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">covered</span>}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-2xl font-bold">{Math.round(s.onHand)}</span><span className="text-xs text-gray-400">kg on hand</span>
            </div>
            <p className="text-[11px] text-gray-400 mt-0.5">produced {Math.round(s.produced)} · packed {Math.round(s.consumed)} · adj {Math.round(s.adjustments)}</p>
            {proj?.points?.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {proj.points.map(p => (
                  <span key={p.day} className={`text-[11px] rounded px-2 py-0.5 border ${p.balance < 0 ? 'bg-red-50 border-red-200 text-red-600' : 'bg-gray-50 border-gray-200 text-gray-600'}`}>
                    {p.day.slice(5)} · {Math.round(p.balance)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )
      })}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust stock (physical count)</p>
        <select value={variety} onChange={e => setVariety(e.target.value)} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select variety…</option>
          {varieties.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <div className="flex gap-2">
          <input type="number" value={delta} onChange={e => setDelta(e.target.value)} placeholder="± kg" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={reason} onChange={e => setReason(e.target.value)} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {REASONS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Add the route** in `frontend/src/App.tsx` — import and add a `<Route>` next to `/admin`:

```tsx
import StockView from './stock/StockView'
// ...
          <Route path="/stock" element={<ProtectedRoute><StockView /></ProtectedRoute>} />
```

- [ ] **Step 3: Add a nav link** in `frontend/src/admin/SystemAdminPage.tsx` — next to the existing `→ Product Config` link:

```tsx
      <a href="/stock" className="text-sm text-blue-600 ml-3">→ Stock</a>
```

- [ ] **Step 4: Verify types + build:** `cd ~/code/mflow/frontend && npx tsc -b && npx vite build` → PASS.

- [ ] **Step 5: Manual (with Tahsin — ASK before browser):** as plant_manager open `/stock`; confirm per-variety on-hand, a short badge when demand outruns supply within the horizon, and that recording a `+kg found_stock` adjustment raises on-hand on reload.

- [ ] **Step 6: Commit:**

```bash
cd ~/code/mflow && git add frontend/src/stock/StockView.tsx frontend/src/App.tsx frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(stock): StockView page — on-hand, shortfall projection, adjustments"
```

---

## Final verification

- [ ] Backend: `cd ~/code/mflow/backend && npx tsc --noEmit && npm test` → tsc OK + 3 assertion scripts pass.
- [ ] Frontend: `cd ~/code/mflow/frontend && npx tsc -b && npx vite build` → PASS.
- [ ] Restart backend (`~/code/mflow/dev.sh`); run `npm run check:adc` first if you'll touch RTDB (not needed for stock).
- [ ] Browser (with Tahsin): seed/exercise a Sharbati job through sieving → on-hand rises; pack some → falls; add an adjustment → moves; create packing demand due within the horizon exceeding supply → shortfall badge + day.

## Self-Review (done during authoring)

- **Spec coverage:** derived stock (Tasks 1,3) ✓; StockAdjustment primitive (Task 2) + adjust route/UI (Tasks 6,8) ✓; shortfall projection over configurable working-day-ish horizon (Tasks 4,5) ✓; stock view surface (Task 8) ✓; `stockHorizonDays` config + admin (Task 5; admin input is L1a-light — the horizon is editable via the scheduling-config PATCH, a dedicated input can ride with the existing scheduling editor) ✓.
- **Deferred (own plans, per spec slice):** declared-empty cross-check + packer-card remaining-stock = **L1b**; low-stock alert = **L2**. Noted, not silently dropped.
- **Type consistency:** `VarietyStock`/`VarietyProjection`/`DayPoint` defined in `stock.ts` (Tasks 1,4) and re-declared in `frontend/src/stock/api.ts` (Task 7) with matching shapes; `computeStock`/`projectShortfall` signatures match their callers in the route (Task 6).
- **Placeholders:** none; every code step is complete.

## Notes
- Projection uses representative tasks (`packer_fill_pouches` for demand, `siever_sieve_run` for supply); both exist once per job. Demand/supply use `job.qty` (flour kg target).
- `stockHorizonDays` admin **input field** in SystemAdminPage can be added in the same edit as the scheduling offsets — optional polish; the value is already wired end-to-end via the PATCH (Task 5). Add an input mirroring the offset inputs if desired.
