# Financial Reports P1 — MIS + Monthly Income Statement — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the accrual **margin engine** and render a channel-level **MIS** (CM1→CM2→EBITDA) plus a company-level **Monthly Income Statement**, for the plant manager.

**Architecture:** A pure aggregator `computeMis(inputs)` does the waterfall math (per-channel + company, unit-driven labour allocation, revenue-driven overhead allocation). An async wrapper `computeMisReport(orgId, month)` fetches revenue (Challan/GRN lines), resolves per-line COGS (raw grain via yield back-calc + packing via BOM), the monthly wage pool, and channel-tagged/overhead expenses, then calls the pure function. A `plant_manager`/`accountant`-gated `/api/reports` router exposes both reports; the frontend adds a Money → Reports area.

**Tech Stack:** Express 5 + Mongoose + TypeScript (backend), Vitest L2 route-contract tests, React 19 + Vite + Tailwind v4 (frontend).

## Global Constraints

- `orgId` always from `res.locals.orgId` — never from `req.body`. Every Mongoose query filtered by `orgId`.
- `createdBy` always from `res.locals.uid`. Explicit field allowlists on all `Model.create()` — no `...req.body`.
- Money surface = `hasMoneyAccess(res)` (`plant_manager` OR `accountant`). Gate every report route; opaque error codes to client, details logged server-side only.
- Backend: `npx tsc --noEmit` before every commit. Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Test files live at `backend/src/test-*.ts` (glob `test-*.ts`). Run one: `npm test -- src/test-<name>.ts` from `backend/`.
- New models: `orgId: { type: String, required: true, index: true }`, `{ timestamps: true }`, `isTest: { type: Boolean, default: false }`, sub-schemas `{ _id: false }`.
- Grain valued at **latest** lot cost. Revenue is **NLC-based**, net of GST and returns. Labour allocated by **units**, overhead by **revenue**. Report ends at **EBITDA**. No historical reconstruction — clean from go-live month.

---

## File Structure

- Create `backend/src/models/WorkerWage.ts` — monthly wage per worker (PM-only).
- Create `backend/src/routes/workerWages.ts` — CRUD for wages.
- Create `backend/src/services/misMonth.ts` — IST month-range helper (`istMonthRange`).
- Create `backend/src/services/mis.ts` — pure `computeMis` + async `computeMisReport`.
- Create `backend/src/routes/reports.ts` — `GET /mis`, `GET /income-statement`.
- Modify `backend/src/app.ts` — register `workerWages` + `reports` routers.
- Create `backend/src/test-worker-wages.ts`, `backend/src/test-mis-compute.ts`, `backend/src/test-mis-report.ts`, `backend/src/test-reports-routes.ts`.
- Create `frontend/src/reports/api.ts`, `frontend/src/reports/MisPage.tsx`, `frontend/src/reports/IncomeStatementPage.tsx`, `frontend/src/reports/WagesPage.tsx`.
- Modify `frontend/src/App.tsx` (routes), `frontend/src/nav/navItems.ts` (Money entries).
- Modify `frontend/src/accounts/ExpensesPage.tsx` — surface the channel (client) tag on expense entry.

---

I'll write the plan in slices. This message lands **Task 1 (WorkerWage)**; subsequent messages add Tasks 2–7. Each task is independently testable and committable.

## Task 1: WorkerWage model + PM-only CRUD routes

**Files:**
- Create: `backend/src/models/WorkerWage.ts`
- Create: `backend/src/routes/workerWages.ts`
- Modify: `backend/src/app.ts` (imports near line 36–38; `app.use` near 107–109)
- Test: `backend/src/test-worker-wages.ts`

**Interfaces:**
- Produces: `WorkerWage` model with fields `{ orgId, workerName: string, monthlyWage: number, effectiveMonth: string /* 'YYYY-MM' */, active: boolean, isTest, createdBy }`.
- Produces route `GET /api/reports/wages?month=YYYY-MM` → `{ wages: WageRow[], pool: number }`; `POST /api/reports/wages` (create); `PATCH /api/reports/wages/:id` (edit wage/active); all `hasMoneyAccess`-gated. (Mounted under the reports router in Task 4 — for now register a dedicated `workerWages` router at `/api/reports/wages`.)
- Consumes (Task 2/3): `sumWagePool(orgId, month)` → total active monthly wage for the month.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-worker-wages.ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('wages are money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/wages?month=2026-08'))
  expectDenied(await as({ roles: ['packer'], orgId }).post('/api/reports/wages').send({ workerName: 'X', monthlyWage: 100, effectiveMonth: '2026-08' }))
})

test('create + list wages returns rows and pool total', async () => {
  await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-08' })
  await pm().post('/api/reports/wages').send({ workerName: 'Sita', monthlyWage: 16000, effectiveMonth: '2026-08' })
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.wages).toHaveLength(2)
  expect(res.body.pool).toBe(34000)
})

test('inactive wage excluded from pool; other org excluded', async () => {
  const r = await pm().post('/api/reports/wages').send({ workerName: 'Ravi', monthlyWage: 18000, effectiveMonth: '2026-08' })
  await pm().patch(`/api/reports/wages/${r.body._id}`).send({ active: false })
  const other = await makeOrg()
  await as({ roles: ['plant_manager'], orgId: other }).post('/api/reports/wages').send({ workerName: 'Z', monthlyWage: 999, effectiveMonth: '2026-08' })
  const res = await pm().get('/api/reports/wages?month=2026-08')
  expect(res.body.pool).toBe(0)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-worker-wages.ts`
Expected: FAIL (route 404 / model missing).

- [ ] **Step 3: Create the model**

```ts
// backend/src/models/WorkerWage.ts
import mongoose from 'mongoose'

const WorkerWageSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  workerName: { type: String, required: true },
  monthlyWage: { type: Number, required: true, min: 0 },
  effectiveMonth: { type: String, required: true }, // 'YYYY-MM'
  active: { type: Boolean, default: true, index: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

WorkerWageSchema.index({ orgId: 1, effectiveMonth: 1, active: 1 })

export default mongoose.model('WorkerWage', WorkerWageSchema)
```

- [ ] **Step 4: Create the router + `sumWagePool`**

```ts
// backend/src/routes/workerWages.ts
import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import WorkerWage from '../models/WorkerWage'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)

export async function sumWagePool(orgId: string, month: string): Promise<number> {
  const rows = await WorkerWage.find({ orgId, effectiveMonth: month, active: true }).select('monthlyWage').lean()
  return rows.reduce((s, r: any) => s + (Number(r.monthlyWage) || 0), 0)
}

router.get('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const month = String(req.query.month || '')
    const wages = await WorkerWage.find({ orgId, effectiveMonth: month }).sort({ workerName: 1 }).lean()
    const pool = wages.filter((w: any) => w.active).reduce((s, w: any) => s + (Number(w.monthlyWage) || 0), 0)
    res.json({ wages, pool })
  } catch (err) { console.error('[wages.list]', err); res.status(400).json({ error: 'wages_list_failed' }) }
})

router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const { workerName, monthlyWage, effectiveMonth } = req.body
    if (!workerName || !effectiveMonth || monthlyWage == null) return res.status(400).json({ error: 'wages_invalid' })
    const doc = await WorkerWage.create({
      orgId, workerName: String(workerName), monthlyWage: Number(monthlyWage),
      effectiveMonth: String(effectiveMonth), createdBy: res.locals.uid,
    })
    res.status(201).json(doc)
  } catch (err) { console.error('[wages.create]', err); res.status(400).json({ error: 'wages_create_failed' }) }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const set: Record<string, unknown> = {}
    if (req.body.monthlyWage != null) set.monthlyWage = Number(req.body.monthlyWage)
    if (req.body.active != null) set.active = !!req.body.active
    if (req.body.workerName != null) set.workerName = String(req.body.workerName)
    const doc = await WorkerWage.findOneAndUpdate({ _id: req.params.id, orgId }, { $set: set }, { new: true })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json(doc)
  } catch (err) { console.error('[wages.patch]', err); res.status(400).json({ error: 'wages_patch_failed' }) }
})

export default router
```

- [ ] **Step 5: Register the router**

In `backend/src/app.ts`, add near the other route imports:
```ts
import workerWagesRouter from './routes/workerWages'
```
And in `createApp()` near the other `app.use('/api/...')` lines:
```ts
app.use('/api/reports/wages', workerWagesRouter)
```

- [ ] **Step 6: Run tests + tsc**

Run: `npm test -- src/test-worker-wages.ts` → Expected: PASS.
Run: `npx tsc --noEmit` → Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add backend/src/models/WorkerWage.ts backend/src/routes/workerWages.ts backend/src/app.ts backend/src/test-worker-wages.ts
git commit -m "feat(reports): WorkerWage model + PM-only wage CRUD with monthly pool"
```

---

## Task 2: `computeMis` — pure waterfall math

**Files:**
- Create: `backend/src/services/mis.ts` (pure function + exported types; the DB wrapper is added in Task 3)
- Test: `backend/src/test-mis-compute.ts`

**Interfaces:**
- Produces:
```ts
export interface MisChannelInput {
  channel: string          // clientGstin ('' = untagged)
  clientName: string
  netRevenue: number       // ex-GST, net of returns
  rawMaterialCost: number
  packingCost: number
  units: number            // finished units shipped/billed
  channelDirectCost: number // costType='direct' expenses tagged to this channel
}
export interface MisInputs { channels: MisChannelInput[]; labourPool: number; overheadTotal: number }
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number   // margin % of netRevenue
}
export interface MisReport { channels: MisLine[]; company: MisLine }
export function computeMis(inp: MisInputs): MisReport
```
- Consumed by: Task 3 (`computeMisReport`) and Task 4 (route).

**Allocation rules:** labour to a channel = `labourPool × units/Σunits`; overhead to a channel = `overheadTotal × netRevenue/ΣnetRevenue`. If the denominator is 0, every channel gets 0 (guard divide-by-zero). Company row = sum of channel rows (its labour == labourPool, overhead == overheadTotal by construction). Margin % = value ÷ netRevenue, 0 when netRevenue is 0. Round money to whole rupees at the end (`Math.round`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-mis-compute.ts
import { test, expect } from 'vitest'
import { computeMis, type MisInputs } from './services/mis'

const base: MisInputs = {
  channels: [
    { channel: 'G1', clientName: 'FirstClub', netRevenue: 6000, rawMaterialCost: 3000, packingCost: 500, units: 100, channelDirectCost: 300 },
    { channel: 'G2', clientName: 'Zomato',    netRevenue: 4000, rawMaterialCost: 2000, packingCost: 300, units: 100, channelDirectCost: 700 },
  ],
  labourPool: 1000,      // split by units: 100/200 each → 500/500
  overheadTotal: 500,    // split by revenue: 6000/10000 & 4000/10000 → 300/200
}

test('CM1/CM2/EBITDA per channel with unit-labour and revenue-overhead allocation', () => {
  const r = computeMis(base)
  const g1 = r.channels.find(c => c.channel === 'G1')!
  // CM1 = 6000 - 3000 - 500 - 500(labour) = 2000
  expect(g1.labour).toBe(500)
  expect(g1.cm1).toBe(2000)
  // CM2 = 2000 - 300 = 1700
  expect(g1.cm2).toBe(1700)
  // EBITDA = 1700 - 300(overhead) = 1400
  expect(g1.overhead).toBe(300)
  expect(g1.ebitda).toBe(1400)
})

test('company row sums channels and carries full pools', () => {
  const r = computeMis(base)
  expect(r.company.netRevenue).toBe(10000)
  expect(r.company.labour).toBe(1000)
  expect(r.company.overhead).toBe(500)
  // CM1 = 10000 - 5000 - 800 - 1000 = 3200 ; CM2 = 3200-1000=2200 ; EBITDA=2200-500=1700
  expect(r.company.cm1).toBe(3200)
  expect(r.company.cm2).toBe(2200)
  expect(r.company.ebitda).toBe(1700)
  expect(r.company.ebitdaPct).toBeCloseTo(17, 5)
})

test('zero units and zero revenue do not divide-by-zero', () => {
  const r = computeMis({ channels: [{ channel: 'G', clientName: 'X', netRevenue: 0, rawMaterialCost: 0, packingCost: 0, units: 0, channelDirectCost: 0 }], labourPool: 1000, overheadTotal: 500 })
  expect(r.channels[0].labour).toBe(0)
  expect(r.channels[0].overhead).toBe(0)
  expect(r.channels[0].ebitdaPct).toBe(0)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-mis-compute.ts`
Expected: FAIL ("computeMis is not a function").

- [ ] **Step 3: Implement `computeMis`**

```ts
// backend/src/services/mis.ts
export interface MisChannelInput {
  channel: string; clientName: string; netRevenue: number
  rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number
}
export interface MisInputs { channels: MisChannelInput[]; labourPool: number; overheadTotal: number }
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface MisReport { channels: MisLine[]; company: MisLine }

const r0 = (n: number) => Math.round(n)
const pct = (v: number, rev: number) => (rev > 0 ? (v / rev) * 100 : 0)

export function computeMis(inp: MisInputs): MisReport {
  const totalUnits = inp.channels.reduce((s, c) => s + c.units, 0)
  const totalRev = inp.channels.reduce((s, c) => s + c.netRevenue, 0)

  const channels: MisLine[] = inp.channels.map(c => {
    const labour = totalUnits > 0 ? inp.labourPool * (c.units / totalUnits) : 0
    const overhead = totalRev > 0 ? inp.overheadTotal * (c.netRevenue / totalRev) : 0
    const cm1 = c.netRevenue - c.rawMaterialCost - c.packingCost - labour
    const cm2 = cm1 - c.channelDirectCost
    const ebitda = cm2 - overhead
    return {
      channel: c.channel, clientName: c.clientName,
      netRevenue: r0(c.netRevenue), rawMaterial: r0(c.rawMaterialCost), packing: r0(c.packingCost),
      labour: r0(labour), cm1: r0(cm1), channelDirect: r0(c.channelDirectCost), cm2: r0(cm2),
      overhead: r0(overhead), ebitda: r0(ebitda),
      cm1Pct: pct(cm1, c.netRevenue), cm2Pct: pct(cm2, c.netRevenue), ebitdaPct: pct(ebitda, c.netRevenue),
    }
  })

  const sum = (f: (c: MisChannelInput) => number) => inp.channels.reduce((s, c) => s + f(c), 0)
  const cRev = totalRev
  const cRaw = sum(c => c.rawMaterialCost), cPack = sum(c => c.packingCost), cDirect = sum(c => c.channelDirectCost)
  const cCm1 = cRev - cRaw - cPack - inp.labourPool
  const cCm2 = cCm1 - cDirect
  const cEbitda = cCm2 - inp.overheadTotal
  const company: MisLine = {
    channel: '__company__', clientName: 'All channels',
    netRevenue: r0(cRev), rawMaterial: r0(cRaw), packing: r0(cPack), labour: r0(inp.labourPool),
    cm1: r0(cCm1), channelDirect: r0(cDirect), cm2: r0(cCm2), overhead: r0(inp.overheadTotal), ebitda: r0(cEbitda),
    cm1Pct: pct(cCm1, cRev), cm2Pct: pct(cCm2, cRev), ebitdaPct: pct(cEbitda, cRev),
  }
  return { channels, company }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/test-mis-compute.ts` → Expected: PASS. Then `npx tsc --noEmit`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/mis.ts backend/src/test-mis-compute.ts
git commit -m "feat(reports): computeMis pure waterfall (CM1/CM2/EBITDA, unit+revenue allocation)"
```

---

## Task 3: `computeMisReport` — DB wrapper + per-line COGS

**Files:**
- Create: `backend/src/services/misMonth.ts` (IST month range)
- Modify: `backend/src/services/mis.ts` (append async `computeMisReport` + helpers)
- Test: `backend/src/test-mis-report.ts`

**Interfaces:**
- Consumes: `computeMis` (Task 2), `sumWagePool` (Task 1).
- Produces: `export async function computeMisReport(orgId: string, month: string): Promise<MisReport>`.
- Produces `export function istMonthRange(month: string): { start: Date; end: Date }` in `misMonth.ts`.

**Data sources (all filtered by `orgId`, `isTest` NOT filtered — the report reflects whatever the org's mode produced):**
- Revenue/quantity: **`Challan` lines** with `status ∈ ['dispatched','reconciled','discrepancy']` and `dispatchedAt` in month. GRN-primary override is a documented follow-up within this task's Step 1 (see note). Fields used: `clientGstin`, `clientName`, `lines[].{clientSku, jobId, dispatchedUnits, dispatchedWeightKg, gstRate, unitSellPrice}`.
- Price: `ClientSkuMapping` by `clientSku` → `nlc` (fallback to line `unitSellPrice` if no NLC). **Assumption: `nlc` is stored ex-GST** (net landing). Step 1 confirms; if it turns out GST-inclusive, divide by `(1 + gstRate)`.
- COGS grain: `ProductionJob` (jobId → `grainVariety`, `productType`, `grainRecipe`), `ProductConfig` (`productKey` → `yieldPct`, `grainRecipe`, `productType`), `RawMaterial` (`varietyKey` → `_id`), `GrainLot` (`unitCost`, latest by `receivedAt`).
- COGS packing: `MaterialBom` (`productSku` → `lines[].{materialId, qty}`), `PackingMaterial` (`unitCost`).
- Labour: `sumWagePool(orgId, month)`.
- Expenses: `Expense` (status ∈ verified/logged, a line `expenseDate` in month) with each line's `categoryKey` classified via `Organization.settings.expenseCategories` `costType`; `direct` → grouped by `Expense.clientGstin` (channel); `overhead` → summed; `excluded` → ignored.

- [ ] **Step 1: Confirm field bindings (read-only)**

Read these models and confirm the field names used below, adjusting the code if they differ:
- `backend/src/models/GrnReceipt.ts` — does a committed GRN carry per-SKU accepted units/weight and a link to the challan/PO? If yes, prefer GRN-accepted quantity over `dispatchedUnits` for lines whose GRN is committed; else use the challan line (dispatch fallback). Bind the accepted-qty field name here.
- `backend/src/models/Challan.ts` — confirm `lines[].{clientSku, jobId, dispatchedUnits, dispatchedWeightKg, gstRate, unitSellPrice}` and `DISPATCHED_STATUSES`.
- `backend/src/models/ClientSkuMapping.ts` — confirm `clientSku`, `nlc`, `gstRate`, and whether `nlc` is ex-GST.
- `backend/src/models/Organization.ts` — confirm `settings.expenseCategories[].{key, costType}`.

Write a one-line comment in `mis.ts` recording the GRN decision (override vs dispatch-only for P1).

- [ ] **Step 2: Write the failing test**

```ts
// backend/src/test-mis-report.ts
import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import Challan from './models/Challan'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import MaterialBom from './models/MaterialBom'
import PackingMaterial from './models/PackingMaterial'
import ProductionJob from './models/ProductionJob'
import ClientSkuMapping from './models/ClientSkuMapping'
import WorkerWage from './models/WorkerWage'
import Expense from './models/Expense'
import { computeMisReport } from './services/mis'

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seedMilledSku(sku: string, variety: string, yieldPct: number, grainCost: number, bomCost: number) {
  const rm = await RawMaterial.create({ orgId, varietyKey: variety, name: variety, unitCost: grainCost })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, unitCost: grainCost, receivedAt: new Date('2026-08-01') })
  await ProductConfig.create({ orgId, productKey: variety, yieldPct, productType: 'milled' })
  const pm = await PackingMaterial.create({ orgId, productSku: sku, unitCost: bomCost, size: '5kg' })
  await MaterialBom.create({ orgId, productSku: sku, lines: [{ materialId: pm._id, qty: 1 }] })
  await ClientSkuMapping.create({ orgId, clientSku: sku, nlc: 60, gstRate: 0.05, status: 'active' })
}

test('single milled channel builds a correct waterfall', async () => {
  const sku = 'SHARBATI-5KG'
  await seedMilledSku(sku, 'sharbati', 0.9, 40 /* ₹/kg */, 5 /* ₹/unit packing */)
  const job = await ProductionJob.create({ orgId, grainVariety: 'sharbati', productType: 'milled', clientGstin: 'G1', clientName: 'FirstClub', clientSku: sku, isTest: true })
  await Challan.create({
    orgId, status: 'dispatched', dispatchedAt: new Date('2026-08-10'), clientGstin: 'G1', clientName: 'FirstClub',
    lines: [{ clientSku: sku, jobId: job._id, dispatchedUnits: 100, dispatchedWeightKg: 500, gstRate: 0.05, unitSellPrice: 60 }],
  })
  await WorkerWage.create({ orgId, workerName: 'Ravi', monthlyWage: 1000, effectiveMonth: '2026-08', createdBy: 'u' })
  await Expense.create({ orgId, loggedBy: 'u', createdBy: 'u', status: 'verified', clientGstin: 'G1', clientName: 'FirstClub',
    lines: [{ categoryKey: 'freight', categoryLabel: 'Freight', amount: 200, expenseDate: new Date('2026-08-12') }] })
  // NOTE: seed org.settings.expenseCategories so 'freight' has costType 'direct' (see Step 4).

  const rep = await computeMisReport(orgId, '2026-08')
  const g1 = rep.channels.find(c => c.channel === 'G1')!
  // revenue = 100 × 60 = 6000
  expect(g1.netRevenue).toBe(6000)
  // raw = 500kg × (1 + (1-0.9)) = 550kg × 40 = 22000  → (loss-making by design, fine for the math check)
  expect(g1.rawMaterial).toBe(22000)
  // packing = 100 × 5 = 500 ; labour = 1000 (only channel) ; channelDirect = 200 (freight)
  expect(g1.packing).toBe(500)
  expect(g1.labour).toBe(1000)
  expect(g1.channelDirect).toBe(200)
})
```

- [ ] **Step 3: Create the IST month-range helper**

```ts
// backend/src/services/misMonth.ts
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
// Half-open [start, end) UTC instants bounding an IST 'YYYY-MM'.
export function istMonthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS)
  const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - IST_OFFSET_MS)
  return { start, end }
}
```

- [ ] **Step 4: Seed expense categories in the test**

`makeOrg()` creates a bare org; expense-category `costType` lives on `Organization.settings.expenseCategories`. In the test's `beforeEach` (after `makeOrg`), set them so classification works:
```ts
import Organization from './models/Organization'
// after orgId = await makeOrg():
await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': [
  { key: 'freight', label: 'Freight', costType: 'direct', usableFor: ['expense'], active: true },
  { key: 'rent', label: 'Rent', costType: 'overhead', usableFor: ['expense'], active: true },
] } })
```

- [ ] **Step 5: Implement `computeMisReport` + COGS helpers in `mis.ts`**

Append to `backend/src/services/mis.ts`:
```ts
import mongoose from 'mongoose'
import Challan from '../models/Challan'
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'
import GrainLot from '../models/GrainLot'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import ProductionJob from '../models/ProductionJob'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Expense from '../models/Expense'
import Organization from '../models/Organization'
import { sumWagePool } from '../routes/workerWages'
import { istMonthRange } from './misMonth'

const DISPATCHED = ['dispatched', 'reconciled', 'discrepancy']

// grams→raw grain gross-up factor from yield: raw = flour × (1 + (1 - yieldPct))
const grossUp = (yieldPct: number) => 1 + (1 - (yieldPct ?? 0.92))

async function latestGrainCost(orgId: string, varietyKey: string, cache: Map<string, number>): Promise<number> {
  if (cache.has(varietyKey)) return cache.get(varietyKey)!
  const rm = await RawMaterial.findOne({ orgId, varietyKey }).select('_id unitCost').lean() as any
  let cost = 0
  if (rm) {
    const lot = await GrainLot.find({ orgId, rawMaterialId: rm._id, unitCost: { $ne: null } })
      .sort({ receivedAt: -1, createdAt: -1 }).select('unitCost').limit(1).lean() as any[]
    cost = lot[0]?.unitCost ?? rm.unitCost ?? 0
  }
  cache.set(varietyKey, cost)
  return cost
}

// raw-material ₹ for `finishedKg` of a job's product (milled single-grain or in-house blend)
async function rawCostForKg(orgId: string, job: any, cfgCache: Map<string, any>, costCache: Map<string, number>, finishedKg: number): Promise<number> {
  const variety = job?.grainVariety
  let cfg = variety ? cfgCache.get(variety) : undefined
  if (variety && cfg === undefined) { cfg = await ProductConfig.findOne({ orgId, productKey: variety }).lean(); cfgCache.set(variety, cfg) }
  const recipe = (job?.grainRecipe?.length ? job.grainRecipe : cfg?.grainRecipe) as { rawMaterialId: any; fraction: number }[] | undefined
  if (recipe && recipe.length) {
    let total = 0
    for (const part of recipe) {
      const rm = await RawMaterial.findOne({ orgId, _id: part.rawMaterialId }).select('varietyKey unitCost').lean() as any
      if (!rm) continue
      const partCfg = cfgCache.get(rm.varietyKey) ?? await ProductConfig.findOne({ orgId, productKey: rm.varietyKey }).lean()
      cfgCache.set(rm.varietyKey, partCfg)
      const cost = await latestGrainCost(orgId, rm.varietyKey, costCache)
      total += finishedKg * (part.fraction || 0) * grossUp(partCfg?.yieldPct) * cost
    }
    return total
  }
  if (!variety) return 0
  const cost = await latestGrainCost(orgId, variety, costCache)
  return finishedKg * grossUp(cfg?.yieldPct) * cost
}

async function packingCostPerUnit(orgId: string, sku: string, cache: Map<string, number>): Promise<number> {
  if (cache.has(sku)) return cache.get(sku)!
  const bom = await MaterialBom.findOne({ orgId, productSku: sku }).lean() as any
  let cost = 0
  if (bom?.lines?.length) {
    const ids = bom.lines.map((l: any) => l.materialId)
    const mats = await PackingMaterial.find({ orgId, _id: { $in: ids } }).select('unitCost').lean() as any[]
    const byId = new Map(mats.map(m => [String(m._id), m.unitCost ?? 0]))
    cost = bom.lines.reduce((s: number, l: any) => s + (l.qty || 0) * (byId.get(String(l.materialId)) ?? 0), 0)
  }
  cache.set(sku, cost)
  return cost
}

export async function computeMisReport(orgId: string, month: string): Promise<MisReport> {
  const { start, end } = istMonthRange(month)

  // --- revenue + COGS per channel, from dispatched challan lines ---
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED }, dispatchedAt: { $gte: start, $lt: end } })
    .select('clientGstin clientName lines').lean() as any[]
  const skuIds = new Set<string>()
  challans.forEach(c => c.lines?.forEach((l: any) => l.clientSku && skuIds.add(l.clientSku)))
  const skuMaps = await ClientSkuMapping.find({ orgId, clientSku: { $in: [...skuIds] } }).select('clientSku nlc gstRate').lean() as any[]
  const nlcBySku = new Map(skuMaps.map(s => [s.clientSku, s]))
  const jobIds = new Set<string>()
  challans.forEach(c => c.lines?.forEach((l: any) => l.jobId && jobIds.add(String(l.jobId))))
  const jobs = await ProductionJob.find({ orgId, _id: { $in: [...jobIds].map(id => new mongoose.Types.ObjectId(id)) } })
    .select('grainVariety productType grainRecipe').lean() as any[]
  const jobById = new Map(jobs.map(j => [String(j._id), j]))

  const cfgCache = new Map<string, any>(), costCache = new Map<string, number>(), bomCache = new Map<string, number>()
  type Agg = { channel: string; clientName: string; netRevenue: number; rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number }
  const byChannel = new Map<string, Agg>()
  const chan = (gstin: string, name: string): Agg => {
    const key = gstin || '__untagged__'
    if (!byChannel.has(key)) byChannel.set(key, { channel: key, clientName: name || key, netRevenue: 0, rawMaterialCost: 0, packingCost: 0, units: 0, channelDirectCost: 0 })
    return byChannel.get(key)!
  }

  for (const c of challans) {
    for (const l of c.lines || []) {
      const a = chan(c.clientGstin, c.clientName)
      const map = nlcBySku.get(l.clientSku)
      const price = map?.nlc ?? l.unitSellPrice ?? 0   // NLC ex-GST assumed (see Step 1)
      const units = l.dispatchedUnits || 0
      a.netRevenue += units * price
      a.units += units
      a.packingCost += units * await packingCostPerUnit(orgId, l.clientSku, bomCache)
      const job = jobById.get(String(l.jobId))
      a.rawMaterialCost += await rawCostForKg(orgId, job, cfgCache, costCache, l.dispatchedWeightKg || 0)
    }
  }

  // --- expenses: classify by costType, direct→channel, overhead→pool ---
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  const costTypeByKey = new Map<string, string>((org?.settings?.expenseCategories || []).map((c: any) => [c.key, c.costType || 'overhead']))
  const expenses = await Expense.find({ orgId, status: { $in: ['verified', 'logged'] } }).select('clientGstin lines').lean() as any[]
  let overheadTotal = 0
  for (const e of expenses) {
    for (const l of e.lines || []) {
      if (!(l.expenseDate >= start && l.expenseDate < end)) continue
      const ct = costTypeByKey.get(l.categoryKey) || 'overhead'
      if (ct === 'excluded' || ct === 'capex') continue
      if (ct === 'direct') { if (e.clientGstin) chan(e.clientGstin, e.clientGstin).channelDirectCost += l.amount || 0 }
      else overheadTotal += l.amount || 0
    }
  }

  const labourPool = await sumWagePool(orgId, month)
  return computeMis({ channels: [...byChannel.values()], labourPool, overheadTotal })
}
```

- [ ] **Step 6: Run tests + tsc**

Run: `npm test -- src/test-mis-report.ts` → adjust field bindings from Step 1 until PASS. Then `npm test -- src/test-mis-compute.ts` (still green) and `npx tsc --noEmit`.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/mis.ts backend/src/services/misMonth.ts backend/src/test-mis-report.ts
git commit -m "feat(reports): computeMisReport — per-line COGS (yield back-calc + BOM) + expense classification"
```

---

## Task 4: `/api/reports` routes — MIS + Income Statement

**Files:**
- Create: `backend/src/routes/reports.ts`
- Modify: `backend/src/app.ts` (register `app.use('/api/reports', reportsRouter)` — mount BEFORE `/api/reports/wages` is fine; Express matches longest/first — keep `wages` mount and add this general one; the wages router is already at `/api/reports/wages`, this router owns `/api/reports/mis` etc., no overlap)
- Test: `backend/src/test-reports-routes.ts`

**Interfaces:**
- Consumes: `computeMisReport` (Task 3).
- Produces: `GET /api/reports/mis?month=YYYY-MM` → `MisReport`; `GET /api/reports/income-statement?month=YYYY-MM` → `{ company: MisLine, month: string }`. Both `hasMoneyAccess`-gated; default month = current IST month when omitted.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-reports-routes.ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('reports are money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/mis?month=2026-08'))
  expectDenied(await as({ roles: ['siever'], orgId }).get('/api/reports/income-statement?month=2026-08'))
})

test('empty month returns a zeroed company row and empty channels', async () => {
  const res = await pm().get('/api/reports/mis?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.channels).toEqual([])
  expect(res.body.company.netRevenue).toBe(0)
})

test('income-statement returns only the company column', async () => {
  const res = await pm().get('/api/reports/income-statement?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.company).toBeDefined()
  expect(res.body.company.channel).toBe('__company__')
  expect(res.body.month).toBe('2026-08')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-reports-routes.ts` → Expected: FAIL (404).

- [ ] **Step 3: Implement the router**

```ts
// backend/src/routes/reports.ts
import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { computeMisReport } from '../services/mis'
import { istMonth } from '../services/recurringExpenses'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-\d{2}$/.test(q) ? q : istMonth(new Date()))

router.get('/mis', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeMisReport(res.locals.orgId, monthOf(req.query.month))
    res.json(report)
  } catch (err) { console.error('[reports.mis]', err); res.status(400).json({ error: 'mis_failed' }) }
})

router.get('/income-statement', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    const report = await computeMisReport(res.locals.orgId, month)
    res.json({ company: report.company, month })
  } catch (err) { console.error('[reports.income]', err); res.status(400).json({ error: 'income_statement_failed' }) }
})

export default router
```

- [ ] **Step 4: Register in `app.ts`**

```ts
import reportsRouter from './routes/reports'
// ...
app.use('/api/reports', reportsRouter)          // add near app.use('/api/reports/wages', ...)
```

- [ ] **Step 5: Run tests + tsc**

Run: `npm test -- src/test-reports-routes.ts` → PASS. Then `npx tsc --noEmit`.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/reports.ts backend/src/app.ts backend/src/test-reports-routes.ts
git commit -m "feat(reports): /api/reports mis + income-statement (money-gated)"
```

---

## Task 5: Frontend — API layer + MIS + Income Statement pages

**Files:**
- Create: `frontend/src/reports/api.ts`, `frontend/src/reports/MisPage.tsx`, `frontend/src/reports/IncomeStatementPage.tsx`
- Modify: `frontend/src/App.tsx` (import + `<Route>`)

**Interfaces:**
- Consumes: `apiGet` from `../api/client`; backend `MisReport` / `MisLine` shapes from Task 2.
- Produces: `MisPage` at `/reports/mis`, `IncomeStatementPage` at `/reports/income-statement`.

Frontend has no unit tests here — verify with `npm run build` (`tsc -b && vite build`).

- [ ] **Step 1: API layer**

```ts
// frontend/src/reports/api.ts
import { apiGet } from '../api/client'
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface MisReport { channels: MisLine[]; company: MisLine }
export const fetchMis = (month: string) => apiGet<MisReport>(`/reports/mis?month=${month}`)
export const fetchIncomeStatement = (month: string) => apiGet<{ company: MisLine; month: string }>(`/reports/income-statement?month=${month}`)
```

- [ ] **Step 2: MIS page (channel columns + company)**

```tsx
// frontend/src/reports/MisPage.tsx
import { useCallback, useEffect, useState } from 'react'
import { fetchMis, type MisReport, type MisLine } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const pct = (n: number) => `${(Number(n) || 0).toFixed(1)}%`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

const ROWS: { key: keyof MisLine; label: string; strong?: boolean }[] = [
  { key: 'netRevenue', label: 'Net Revenue', strong: true },
  { key: 'rawMaterial', label: '− Raw material' },
  { key: 'packing', label: '− Packing' },
  { key: 'labour', label: '− Direct labour' },
  { key: 'cm1', label: 'CM1', strong: true },
  { key: 'channelDirect', label: '− Channel costs' },
  { key: 'cm2', label: 'CM2', strong: true },
  { key: 'overhead', label: '− Overheads' },
  { key: 'ebitda', label: 'EBITDA', strong: true },
]

export default function MisPage() {
  const [month, setMonth] = useState(thisMonth())
  const [data, setData] = useState<MisReport | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setErr(''); setData(await fetchMis(month)) }
    catch (e: any) { setErr(/403|forbidden/i.test(e.message) ? 'MIS is visible to the plant manager only.' : 'Failed to load.') }
  }, [month])
  useEffect(() => { load() }, [load])

  const cols: MisLine[] = data ? [...data.channels, data.company] : []
  const csv = () => {
    if (!data) return
    const header = ['Line', ...cols.map(c => c.clientName)].join(',')
    const lines = ROWS.map(r => [r.label, ...cols.map(c => c[r.key])].join(','))
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `mis-${month}.csv`; a.click()
  }

  return (
    <div className="p-4">
      <div className="flex items-center gap-3 mb-4">
        <h1 className="text-xl font-semibold">MIS — Contribution Margin</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" />
        <button onClick={csv} className="ml-auto text-sm border rounded px-3 py-1">Export CSV</button>
      </div>
      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3">{err}</div>}
      {data && (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm border-collapse">
            <thead>
              <tr><th className="text-left p-2">Line</th>
                {cols.map(c => <th key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'font-bold border-l' : ''}`}>{c.clientName}</th>)}</tr>
            </thead>
            <tbody>
              {ROWS.map(r => (
                <tr key={r.key} className={r.strong ? 'font-semibold bg-gray-50' : ''}>
                  <td className="p-2">{r.label}</td>
                  {cols.map(c => <td key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'border-l' : ''}`}>{rupees(c[r.key] as number)}</td>)}
                </tr>
              ))}
              <tr className="text-xs text-gray-500">
                <td className="p-2">EBITDA %</td>
                {cols.map(c => <td key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'border-l' : ''}`}>{pct(c.ebitdaPct)}</td>)}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Income Statement page (company column only)**

```tsx
// frontend/src/reports/IncomeStatementPage.tsx
import { useCallback, useEffect, useState } from 'react'
import { fetchIncomeStatement, type MisLine } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const ROWS: [keyof MisLine, string, boolean][] = [
  ['netRevenue', 'Net Revenue', true], ['rawMaterial', 'Raw material', false], ['packing', 'Packing', false],
  ['labour', 'Direct labour', false], ['cm1', 'CM1', true], ['channelDirect', 'Channel costs', false],
  ['cm2', 'CM2', true], ['overhead', 'Overheads', false], ['ebitda', 'EBITDA', true],
]

export default function IncomeStatementPage() {
  const [month, setMonth] = useState(thisMonth())
  const [row, setRow] = useState<MisLine | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setErr(''); setRow((await fetchIncomeStatement(month)).company) }
    catch (e: any) { setErr(/403|forbidden/i.test(e.message) ? 'Visible to the plant manager only.' : 'Failed to load.') }
  }, [month])
  useEffect(() => { load() }, [load])

  return (
    <div className="p-4 max-w-md">
      <div className="flex items-center gap-3 mb-4">
        <h1 className="text-xl font-semibold">Monthly Income Statement</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" />
      </div>
      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3">{err}</div>}
      {row && (
        <table className="min-w-full text-sm">
          <tbody>
            {ROWS.map(([k, label, strong]) => (
              <tr key={k} className={strong ? 'font-semibold border-t' : ''}>
                <td className="p-2">{label}</td>
                <td className="text-right p-2">{rupees(row[k] as number)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
```

- [ ] **Step 4: Register routes in `App.tsx`**

```tsx
import MisPage from './reports/MisPage'
import IncomeStatementPage from './reports/IncomeStatementPage'
// inside the authed layout <Routes>:
<Route path="/reports/mis" element={<MisPage />} />
<Route path="/reports/income-statement" element={<IncomeStatementPage />} />
```

- [ ] **Step 5: Build + commit**

Run: `cd frontend && npm run build` → Expected: build succeeds.
```bash
git add frontend/src/reports/ frontend/src/App.tsx
git commit -m "feat(reports): MIS + Income Statement pages"
```

---

## Task 6: Expense channel tag in the UI

**Files:**
- Modify: `frontend/src/accounts/ExpensesPage.tsx` (expense-entry form)

**Interfaces:**
- Consumes: existing expense create/update payload; adds `clientGstin` + `clientName` (already accepted by the Expense model — confirm the expenses route allowlists them; if not, add them to the route's allowlist in `backend/src/routes/expenses.ts`).

- [ ] **Step 1: Confirm backend accepts the tag**

Read `backend/src/routes/expenses.ts` create/update handlers. If `clientGstin`/`clientName` are not in the field allowlist, add them (explicit fields only — no `...req.body`). If a client list endpoint exists (e.g. from `ClientTerms`/`ClientSkuMapping`), note it for the dropdown; else a free-text + known-GSTIN datalist is fine.

- [ ] **Step 2: Add a channel selector to the expense form**

Add a "Channel (client)" `<select>`/datalist to the expense-entry form that sets `clientGstin` + `clientName` on the payload. Only meaningful for `direct` categories, but harmless on others. Populate from whatever client source Step 1 found (fallback: free text GSTIN + name).

- [ ] **Step 3: Build + commit**

Run: `cd frontend && npm run build` → succeeds. (If the backend allowlist changed: `cd backend && npx tsc --noEmit`.)
```bash
git add frontend/src/accounts/ExpensesPage.tsx backend/src/routes/expenses.ts
git commit -m "feat(reports): tag expenses to a channel for CM2 attribution"
```

---

## Task 7: Nav entries + Wages management page

**Files:**
- Create: `frontend/src/reports/WagesPage.tsx`
- Modify: `frontend/src/reports/api.ts` (wage calls), `frontend/src/App.tsx` (route), `frontend/src/nav/navItems.ts` (Money section)

- [ ] **Step 1: Wage API calls**

Append to `frontend/src/reports/api.ts`:
```ts
import { apiPost, apiPatch } from '../api/client'
export interface WageRow { _id: string; workerName: string; monthlyWage: number; effectiveMonth: string; active: boolean }
export const fetchWages = (month: string) => apiGet<{ wages: WageRow[]; pool: number }>(`/reports/wages?month=${month}`)
export const addWage = (workerName: string, monthlyWage: number, effectiveMonth: string) => apiPost('/reports/wages', { workerName, monthlyWage, effectiveMonth })
export const updateWage = (id: string, patch: Partial<Pick<WageRow, 'monthlyWage' | 'active' | 'workerName'>>) => apiPatch(`/reports/wages/${id}`, patch)
```

- [ ] **Step 2: Wages page**

Build `WagesPage.tsx` (month picker, list of `WageRow` with edit-wage / toggle-active, an add form, and the `pool` total shown). Mirror `CashFlowPage`'s state/`useCallback`/403-catch pattern and the `rupees` helper. Register `<Route path="/reports/wages" element={<WagesPage />} />` in `App.tsx`.

- [ ] **Step 3: Nav entries**

In `frontend/src/nav/navItems.ts`, add to the `Money` section entries (all `roles: ['plant_manager','accountant']`):
```ts
{ label: 'MIS',              path: '/reports/mis',              icon: Wallet, roles: ['plant_manager','accountant'] },
{ label: 'Income Statement', path: '/reports/income-statement', icon: Wallet, roles: ['plant_manager','accountant'] },
{ label: 'Worker Wages',     path: '/reports/wages',            icon: Wallet, roles: ['plant_manager','accountant'] },
```

- [ ] **Step 4: Build + commit**

Run: `cd frontend && npm run build` → succeeds.
```bash
git add frontend/src/reports/WagesPage.tsx frontend/src/reports/api.ts frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(reports): wages management page + Money nav entries"
```

---

## Self-Review (spec coverage)

Checked against `docs/superpowers/specs/2026-07-30-financial-reports-design.md`:

- **§2 two engines / accrual from ops data** → Tasks 2–4 (margin engine only reads MFlow ops data). Cash engine (bank) is out of P1 by design → P2 plan.
- **§3 channel = client** → revenue grouped by `Challan.clientGstin` (Task 3). ✅
- **§3 net revenue GRN-based, dispatch fallback** → Task 3 implements dispatch as the concrete basis with GRN-override confirmed/bound in Step 1. ⚠️ *Partial by intent:* if Step 1 finds GRN accepted-qty fields, wire the override; otherwise P1 ships dispatch-based and GRN-primary becomes a fast follow. Called out explicitly, not hidden.
- **§3 NLC, net GST, net returns** → NLC from `ClientSkuMapping` (Task 3), GST assumption confirmed in Step 1. ⚠️ *Returns netting* is not yet a distinct source — add a note: if returns live on a model (credit notes / negative challan lines), subtract them in `computeMisReport`. **Gap flagged for the executor to resolve in Task 3 Step 1** (confirm where returns are recorded; if none exist yet, netting is a no-op).
- **§3 COGS raw (milled + blend) via yieldPct + latest grain cost** → `rawCostForKg` + `latestGrainCost` (Task 3). ✅
- **§3 COGS packing via BOM** → `packingCostPerUnit` (Task 3). ✅
- **§3 labour by units, overhead by revenue** → `computeMis` allocations (Task 2). ✅
- **§3 waterfall to EBITDA** → `computeMis` + pages (Tasks 2, 5). ✅
- **§5.1 WorkerWage model, PM-only** → Task 1. ✅
- **§5.2 expense channel tag (reuse clientGstin)** → Task 6. ✅
- **§5.3 costType direct/overhead/excluded** → classification in Task 3. ✅ (`capex` also skipped, forward-compatible.)
- **§7 access plant_manager/accountant, ₹ server-side** → `hasMoneyAccess` on every route (Tasks 1, 4). ✅
- **§7 UI Money → Reports, month picker, channel drill, CSV** → Tasks 5, 7. ✅
- **§5.4 capex, §4 cash flow, §6 bridge** → intentionally **out of P1** (P2/P3 plans). ✅

**Two flagged items** for the executor to close during Task 3 Step 1 (both are "confirm the source, then it's a no-op or a small addition"): (a) GRN-accepted quantity override, (b) returns netting location. Neither blocks the engine; both are honest partials, not placeholders.

Type consistency: `MisLine`/`MisReport`/`MisChannelInput` names identical across backend (Task 2) and frontend (Task 5); `sumWagePool`, `computeMis`, `computeMisReport`, `istMonthRange` signatures consistent across tasks.
