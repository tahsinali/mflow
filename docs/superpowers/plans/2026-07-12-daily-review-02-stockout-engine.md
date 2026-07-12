# Daily Review Dashboard — Plan 2: Stockout Engine

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the time-phased MRP-lite stockout forecast — explode open PO lines into raw-grain / repack / additive / packing draws, net against on-hand, find per-input breach dates colored by lead time — and wire it into `computeDailyReview`'s `risks.stockouts`.

**Architecture:** Pure functions (`explodeDemand`, `computeBreach`, `resolveRecipe`, `aggregateStockoutForecast`) in a new `services/stockoutForecast.ts`, unit-tested with hardcoded inputs (mirroring `fgValueReport`'s pure core). A thin DB wrapper `computeStockoutForecast(orgId, now)` loads materials/ledgers/POs/recipes/BOMs, normalizes them into the pure inputs, and returns `StockoutRow[]`. `computeDailyReview` calls the wrapper.

**Tech Stack:** TypeScript · Express · Mongoose · Vitest (`test-*.ts`).

## Global Constraints

- Backend tests are `backend/src/test-*.ts`, run with `cd backend && npx vitest run src/<file>`.
- Reuse existing on-hand helpers: `computeOnHandByMaterial` (`services/rawStock.ts`) for raw materials, `computeOnHand` (`services/materials.ts`) for packing materials.
- `StockoutRow` is already defined and exported in `services/dailyReview.ts` (fields: `inputId, name, category:'grain'|'repack'|'additive'|'packing', onHand, breachDate:string|null, daysToBreach:number|null, leadTimeDays, color:'red'|'amber'|'green', triggerPo:string|null`). Do NOT redefine it — import it.
- Grain extraction formula: `rawKg = finishedKg / yieldPct` (NOT `× (1 + (1 − yield))`).
- Breach floor per material = `redThreshold ?? 0`. Color: `daysToBreach <= leadTimeDays` → red; `> leadTimeDays` → amber; no breach → green. A breach already in the past (`daysToBreach <= 0`) is red.
- Open non-expired POs: `status ∈ {review, created}` AND `poExpiryDate > now`.
- Remaining units for a line = `line.qty − packedUnits` (packed from the line's `ProductionJob`; `line.jobId` links it, fallback match by `clientSku`). Never negative (clamp at 0).
- v1 simplifications (keep, do not over-build): draw dated at `dispatchTargetDate`; on-hand only (ignore in-transit `MaterialPO`); `blendRecipe` `kind:'intermediate'` is treated as a grain draw on its `ref` variety (no deeper recursion).
- All ₹/money stays out of this engine (units/kg only).

---

### Task 1: `explodeDemand` — one demand line → input draws (pure)

**Files:**
- Create: `backend/src/services/stockoutForecast.ts`
- Test: `backend/src/test-stockout-explode.ts` (create)

**Interfaces:**
- Produces:
  - `type Category = 'grain' | 'repack' | 'additive' | 'packing'`
  - `interface ResolvedComponent { inputId: string; category: 'grain' | 'repack' | 'additive'; fraction: number; appliesYield: boolean; yieldPct: number }`
  - `interface BomLine { inputId: string; qtyPerUnit: number }`
  - `interface DemandLine { poNumber: string; dueDate: Date; remainingUnits: number; packSizeGrams: number; recipe: ResolvedComponent[]; bomLines: BomLine[] }`
  - `interface Draw { inputId: string; category: Category; qty: number; dueDate: Date; poNumber: string }`
  - `function explodeDemand(line: DemandLine): Draw[]`

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-stockout-explode.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { explodeDemand, type DemandLine } from './services/stockoutForecast'

const base = { poNumber: 'PO-1', dueDate: new Date('2026-07-15T00:00:00Z') }

test('grain component applies yield; packing uses qtyPerUnit × units', () => {
  const line: DemandLine = {
    ...base, remainingUnits: 200, packSizeGrams: 1000, // 200 units × 1kg = 200 kg finished
    recipe: [{ inputId: 'g1', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 0.8 }],
    bomLines: [{ inputId: 'pouch1', qtyPerUnit: 1 }, { inputId: 'label1', qtyPerUnit: 2 }],
  }
  const draws = explodeDemand(line)
  const grain = draws.find(d => d.inputId === 'g1')!
  assert.equal(grain.category, 'grain')
  assert.equal(grain.qty, 250) // 200 kg / 0.8 yield
  assert.equal(draws.find(d => d.inputId === 'pouch1')!.qty, 200) // 200 × 1
  assert.equal(draws.find(d => d.inputId === 'label1')!.qty, 400) // 200 × 2
  assert.equal(grain.dueDate.getTime(), base.dueDate.getTime())
})

test('repack/additive components split by fraction, no yield', () => {
  const line: DemandLine = {
    ...base, remainingUnits: 100, packSizeGrams: 500, // 50 kg finished
    recipe: [
      { inputId: 'r1', category: 'repack', fraction: 0.9, appliesYield: false, yieldPct: 1 },
      { inputId: 'a1', category: 'additive', fraction: 0.1, appliesYield: false, yieldPct: 1 },
    ],
    bomLines: [],
  }
  const draws = explodeDemand(line)
  assert.equal(draws.find(d => d.inputId === 'r1')!.qty, 45) // 50 × 0.9
  assert.equal(draws.find(d => d.inputId === 'a1')!.qty, 5)  // 50 × 0.1
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stockout-explode.ts`
Expected: FAIL — module `./services/stockoutForecast` does not exist.

- [ ] **Step 3: Write minimal implementation**

Create `backend/src/services/stockoutForecast.ts`:
```typescript
export type Category = 'grain' | 'repack' | 'additive' | 'packing'

export interface ResolvedComponent {
  inputId: string
  category: 'grain' | 'repack' | 'additive'
  fraction: number
  appliesYield: boolean
  yieldPct: number
}
export interface BomLine { inputId: string; qtyPerUnit: number }
export interface DemandLine {
  poNumber: string
  dueDate: Date
  remainingUnits: number
  packSizeGrams: number
  recipe: ResolvedComponent[]
  bomLines: BomLine[]
}
export interface Draw {
  inputId: string
  category: Category
  qty: number
  dueDate: Date
  poNumber: string
}

export function explodeDemand(line: DemandLine): Draw[] {
  const finishedKg = (line.remainingUnits * line.packSizeGrams) / 1000
  const draws: Draw[] = []
  for (const c of line.recipe) {
    const yieldFactor = c.appliesYield && c.yieldPct > 0 ? 1 / c.yieldPct : 1
    draws.push({
      inputId: c.inputId,
      category: c.category,
      qty: finishedKg * c.fraction * yieldFactor,
      dueDate: line.dueDate,
      poNumber: line.poNumber,
    })
  }
  for (const b of line.bomLines) {
    draws.push({
      inputId: b.inputId,
      category: 'packing',
      qty: line.remainingUnits * b.qtyPerUnit,
      dueDate: line.dueDate,
      poNumber: line.poNumber,
    })
  }
  return draws
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-stockout-explode.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/stockoutForecast.ts backend/src/test-stockout-explode.ts
git commit -m "feat: stockout explodeDemand (pure)"
```

---

### Task 2: `computeBreach` — time-phased running balance → breach + color (pure)

**Files:**
- Modify: `backend/src/services/stockoutForecast.ts`
- Test: `backend/src/test-stockout-breach.ts` (create)

**Interfaces:**
- Consumes: `Draw` (Task 1).
- Produces:
  - `interface BreachResult { breachDate: Date | null; daysToBreach: number | null; color: 'red' | 'amber' | 'green'; triggerPo: string | null }`
  - `function computeBreach(onHand: number, floor: number, draws: Draw[], leadTimeDays: number, today: Date): BreachResult`

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-stockout-breach.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { computeBreach, type Draw } from './services/stockoutForecast'

const today = new Date('2026-07-12T00:00:00Z')
const d = (iso: string, qty: number, po = 'PO-1'): Draw =>
  ({ inputId: 'x', category: 'grain', qty, dueDate: new Date(iso), poNumber: po })

test('no breach when on-hand covers all draws → green', () => {
  const r = computeBreach(1000, 0, [d('2026-07-14', 200), d('2026-07-16', 300)], 4, today)
  assert.equal(r.color, 'green')
  assert.equal(r.breachDate, null)
})

test('breach inside lead time is red; names the triggering PO + day', () => {
  // on-hand 250, floor 0; draw 200 on 14th (bal 50), 100 on 16th (bal -50 → breach)
  const r = computeBreach(250, 0, [d('2026-07-16', 100, 'PO-B'), d('2026-07-14', 200, 'PO-A')], 4, today)
  assert.equal(r.breachDate!.toISOString(), '2026-07-16T00:00:00.000Z') // draws sorted by date
  assert.equal(r.daysToBreach, 4)
  assert.equal(r.color, 'red')      // 4 <= leadTime 4
  assert.equal(r.triggerPo, 'PO-B')
})

test('breach beyond lead time is amber', () => {
  const r = computeBreach(250, 0, [d('2026-07-20', 300)], 4, today) // 8 days out, lead 4
  assert.equal(r.daysToBreach, 8)
  assert.equal(r.color, 'amber')
})

test('breach against a non-zero floor', () => {
  const r = computeBreach(100, 60, [d('2026-07-14', 50)], 2, today) // bal 50 < floor 60 → breach
  assert.equal(r.breachDate!.toISOString(), '2026-07-14T00:00:00.000Z')
  assert.equal(r.color, 'red') // 2 <= 2
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stockout-breach.ts`
Expected: FAIL — `computeBreach` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/stockoutForecast.ts`:
```typescript
const DAY_MS = 24 * 60 * 60 * 1000

export interface BreachResult {
  breachDate: Date | null
  daysToBreach: number | null
  color: 'red' | 'amber' | 'green'
  triggerPo: string | null
}

export function computeBreach(
  onHand: number,
  floor: number,
  draws: Draw[],
  leadTimeDays: number,
  today: Date,
): BreachResult {
  const sorted = [...draws].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())
  let balance = onHand
  for (const dr of sorted) {
    balance -= dr.qty
    if (balance < floor) {
      const daysToBreach = Math.ceil((dr.dueDate.getTime() - today.getTime()) / DAY_MS)
      const color = daysToBreach <= leadTimeDays ? 'red' : 'amber'
      return { breachDate: dr.dueDate, daysToBreach, color, triggerPo: dr.poNumber }
    }
  }
  return { breachDate: null, daysToBreach: null, color: 'green', triggerPo: null }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-stockout-breach.ts`
Expected: PASS (all four tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/stockoutForecast.ts backend/src/test-stockout-breach.ts
git commit -m "feat: stockout computeBreach (pure)"
```

---

### Task 3: `aggregateStockoutForecast` — compose across all demands + materials (pure)

**Files:**
- Modify: `backend/src/services/stockoutForecast.ts`
- Test: `backend/src/test-stockout-aggregate.ts` (create)

**Interfaces:**
- Consumes: `DemandLine`, `explodeDemand`, `computeBreach` (Tasks 1–2), `StockoutRow` from `./dailyReview`.
- Produces:
  - `interface MaterialSpec { inputId: string; name: string; category: Category; onHand: number; floor: number; leadTimeDays: number }`
  - `function aggregateStockoutForecast(args: { demands: DemandLine[]; materials: MaterialSpec[]; today: Date }): StockoutRow[]`
  - Rows sorted: red first, then amber, then green; within a color by `daysToBreach` ascending (nulls last). One row per material.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-stockout-aggregate.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { aggregateStockoutForecast, type DemandLine, type MaterialSpec } from './services/stockoutForecast'

const today = new Date('2026-07-12T00:00:00Z')

test('produces one row per material, worst (red) first, greens last', () => {
  const demands: DemandLine[] = [
    { poNumber: 'PO-A', dueDate: new Date('2026-07-14'), remainingUnits: 300, packSizeGrams: 1000,
      recipe: [{ inputId: 'wheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 1 }], bomLines: [{ inputId: 'pouch', qtyPerUnit: 1 }] },
  ]
  const materials: MaterialSpec[] = [
    { inputId: 'wheat', name: 'Wheat', category: 'grain', onHand: 100, floor: 0, leadTimeDays: 5 }, // needs 300, breaches 14th (2d) ≤ lead 5 → red
    { inputId: 'pouch', name: 'Pouch', category: 'packing', onHand: 10000, floor: 0, leadTimeDays: 7 }, // plenty → green
  ]
  const rows = aggregateStockoutForecast({ demands, materials, today })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].inputId, 'wheat')
  assert.equal(rows[0].color, 'red')
  assert.equal(rows[0].triggerPo, 'PO-A')
  assert.equal(rows[0].breachDate, new Date('2026-07-14').toISOString())
  assert.equal(rows[1].inputId, 'pouch')
  assert.equal(rows[1].color, 'green')
  assert.equal(rows[1].breachDate, null)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stockout-aggregate.ts`
Expected: FAIL — `aggregateStockoutForecast` / `MaterialSpec` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/stockoutForecast.ts` (add `import type { StockoutRow } from './dailyReview'` at the top of the file):
```typescript
export interface MaterialSpec {
  inputId: string
  name: string
  category: Category
  onHand: number
  floor: number
  leadTimeDays: number
}

const COLOR_RANK: Record<'red' | 'amber' | 'green', number> = { red: 0, amber: 1, green: 2 }

export function aggregateStockoutForecast(args: {
  demands: DemandLine[]
  materials: MaterialSpec[]
  today: Date
}): StockoutRow[] {
  const drawsByInput = new Map<string, Draw[]>()
  for (const line of args.demands) {
    for (const dr of explodeDemand(line)) {
      const arr = drawsByInput.get(dr.inputId) ?? []
      arr.push(dr)
      drawsByInput.set(dr.inputId, arr)
    }
  }
  const rows: StockoutRow[] = args.materials.map((m) => {
    const b = computeBreach(m.onHand, m.floor, drawsByInput.get(m.inputId) ?? [], m.leadTimeDays, args.today)
    return {
      inputId: m.inputId,
      name: m.name,
      category: m.category,
      onHand: m.onHand,
      breachDate: b.breachDate ? b.breachDate.toISOString() : null,
      daysToBreach: b.daysToBreach,
      leadTimeDays: m.leadTimeDays,
      color: b.color,
      triggerPo: b.triggerPo,
    }
  })
  rows.sort((a, b) => {
    if (COLOR_RANK[a.color] !== COLOR_RANK[b.color]) return COLOR_RANK[a.color] - COLOR_RANK[b.color]
    const ad = a.daysToBreach ?? Infinity
    const bd = b.daysToBreach ?? Infinity
    return ad - bd
  })
  return rows
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-stockout-aggregate.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/stockoutForecast.ts backend/src/test-stockout-aggregate.ts
git commit -m "feat: stockout aggregateStockoutForecast (pure)"
```

---

### Task 4: `resolveRecipe` — ProductConfig → normalized components (pure)

**Files:**
- Modify: `backend/src/services/stockoutForecast.ts`
- Test: `backend/src/test-stockout-resolve.ts` (create)

**Interfaces:**
- Consumes: `ResolvedComponent` (Task 1).
- Produces:
  - `interface RecipeConfig { productType: 'milled' | 'blend'; yieldPct: number; rawMaterialId?: string | null; grainRecipe: { rawMaterialId: string; fraction: number }[]; blendRecipe: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number }[] }`
  - `function resolveRecipe(cfg: RecipeConfig, rawIdByVariety: Record<string, string>): ResolvedComponent[]`
  - Rules: `productType 'milled'` with non-empty `grainRecipe` → one grain component per entry (`appliesYield: true`). `productType 'milled'` with only `rawMaterialId` → single grain component `{ inputId: rawMaterialId, fraction: 1, appliesYield: true }`. `productType 'blend'` → walk `blendRecipe`: `kind 'grain'|'intermediate'` → grain component with `inputId = rawIdByVariety[ref]` and `appliesYield: true`; `kind 'repack'` → `{ category:'repack', inputId: ref, appliesYield: false }`; `kind 'additive'` → `{ category:'additive', inputId: ref, appliesYield: false }`. Skip any grain/intermediate whose `ref` is not in `rawIdByVariety` (unmapped variety → cannot draw; omit).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-stockout-resolve.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { resolveRecipe, type RecipeConfig } from './services/stockoutForecast'

test('milled single-grain via rawMaterialId → one grain component, yield applied', () => {
  const cfg: RecipeConfig = { productType: 'milled', yieldPct: 0.9, rawMaterialId: 'rawWheat', grainRecipe: [], blendRecipe: [] }
  const out = resolveRecipe(cfg, {})
  assert.deepEqual(out, [{ inputId: 'rawWheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 0.9 }])
})

test('blend splits grain (by variety), repack, additive; grain applies yield, others do not', () => {
  const cfg: RecipeConfig = {
    productType: 'blend', yieldPct: 0.85, rawMaterialId: null, grainRecipe: [],
    blendRecipe: [
      { kind: 'grain', ref: 'ragi', fraction: 0.6 },
      { kind: 'repack', ref: 'rawSpice', fraction: 0.3 },
      { kind: 'additive', ref: 'rawSalt', fraction: 0.1 },
    ],
  }
  const out = resolveRecipe(cfg, { ragi: 'rawRagi' })
  assert.deepEqual(out, [
    { inputId: 'rawRagi', category: 'grain', fraction: 0.6, appliesYield: true, yieldPct: 0.85 },
    { inputId: 'rawSpice', category: 'repack', fraction: 0.3, appliesYield: false, yieldPct: 0.85 },
    { inputId: 'rawSalt', category: 'additive', fraction: 0.1, appliesYield: false, yieldPct: 0.85 },
  ])
})

test('unmapped grain variety is omitted', () => {
  const cfg: RecipeConfig = { productType: 'blend', yieldPct: 0.9, rawMaterialId: null, grainRecipe: [],
    blendRecipe: [{ kind: 'grain', ref: 'unknownVariety', fraction: 1 }] }
  assert.deepEqual(resolveRecipe(cfg, {}), [])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stockout-resolve.ts`
Expected: FAIL — `resolveRecipe` / `RecipeConfig` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/stockoutForecast.ts`:
```typescript
export interface RecipeConfig {
  productType: 'milled' | 'blend'
  yieldPct: number
  rawMaterialId?: string | null
  grainRecipe: { rawMaterialId: string; fraction: number }[]
  blendRecipe: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number }[]
}

export function resolveRecipe(cfg: RecipeConfig, rawIdByVariety: Record<string, string>): ResolvedComponent[] {
  const y = cfg.yieldPct
  if (cfg.productType === 'milled') {
    if (cfg.grainRecipe.length > 0) {
      return cfg.grainRecipe.map((g) => ({
        inputId: g.rawMaterialId, category: 'grain' as const, fraction: g.fraction, appliesYield: true, yieldPct: y,
      }))
    }
    if (cfg.rawMaterialId) {
      return [{ inputId: cfg.rawMaterialId, category: 'grain', fraction: 1, appliesYield: true, yieldPct: y }]
    }
    return []
  }
  // blend
  const out: ResolvedComponent[] = []
  for (const c of cfg.blendRecipe) {
    if (c.kind === 'grain' || c.kind === 'intermediate') {
      const inputId = rawIdByVariety[c.ref]
      if (!inputId) continue // unmapped variety — cannot draw
      out.push({ inputId, category: 'grain', fraction: c.fraction, appliesYield: true, yieldPct: y })
    } else {
      out.push({ inputId: c.ref, category: c.kind, fraction: c.fraction, appliesYield: false, yieldPct: y })
    }
  }
  return out
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-stockout-resolve.ts`
Expected: PASS (all three tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/stockoutForecast.ts backend/src/test-stockout-resolve.ts
git commit -m "feat: stockout resolveRecipe (pure)"
```

---

### Task 5: DB wrapper `computeStockoutForecast` + wire into `computeDailyReview`

**Files:**
- Create: `backend/src/services/stockoutForecastDb.ts`
- Modify: `backend/src/services/dailyReview.ts`
- Test: `backend/src/test-stockout-db.ts` (create)

**Interfaces:**
- Consumes: pure fns from `stockoutForecast.ts`; models `RawMaterial`, `PackingMaterial`, `RawMaterialLedger`, `MaterialLedger`, `PoDraft`, `ProductionJob`, `ProductConfig`, `MaterialBom`; `computeOnHandByMaterial` (`services/rawStock.ts`), `computeOnHand` (`services/materials.ts`).
- Produces: `async function computeStockoutForecast(orgId: string, now: Date): Promise<StockoutRow[]>`. `computeDailyReview` sets `payload.risks.stockouts = await computeStockoutForecast(orgId, now)`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-stockout-db.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeRawMaterial, makePoDraft, makeJob } from './test/http'
import { RawMaterialLedger } from './models/RawMaterialLedger'
import { ProductConfig } from './models/ProductConfig'
import { computeStockoutForecast } from './services/stockoutForecastDb'

const now = new Date('2026-07-12T00:00:00Z')

test('forecasts a grain breach from an open PO line', async () => {
  await connectDB()
  const orgId = 'so-db-1'
  // Raw wheat: lead 5d, red floor 0, on-hand 100 kg (one receipt)
  const wheat = await makeRawMaterial(orgId, { name: 'Sharbati Wheat', varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'seed' })
  // Recipe: sharbati milled, yield 1.0, single-grain via rawMaterialId
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  // Open PO due in 2 days: 300 units × 1kg = 300 kg finished → needs 300 kg wheat, only 100 on hand → breach
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-77', dispatchTargetDate: new Date('2026-07-14T00:00:00Z'), poExpiryDate: new Date('2026-07-20T00:00:00Z'),
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'Sharbati 1kg', productionMode: 'in_house' }],
  })

  const rows = await computeStockoutForecast(orgId, now)
  const wheatRow = rows.find(r => r.inputId === String(wheat._id))!
  assert.ok(wheatRow, 'wheat row present')
  assert.equal(wheatRow.category, 'grain')
  assert.equal(wheatRow.color, 'red') // breaches in 2d, lead 5d
  assert.equal(wheatRow.triggerPo, 'PO-77')
  assert.equal(wheatRow.breachDate, new Date('2026-07-14T00:00:00Z').toISOString())
})

test('expired POs are excluded from demand', async () => {
  await connectDB()
  const orgId = 'so-db-2'
  const wheat = await makeRawMaterial(orgId, { varietyKey: 'sharbati', category: 'grain', leadTimeDays: 5, redThreshold: 0 })
  await RawMaterialLedger.create({ orgId, rawMaterialId: wheat._id, lotId: 'L1', delta: 100, reason: 'receipt', createdBy: 'seed' })
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', yieldPct: 1, rawMaterialId: wheat._id, updatedBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-OLD', dispatchTargetDate: new Date('2026-07-05T00:00:00Z'), poExpiryDate: new Date('2026-07-10T00:00:00Z'), // expired before now
    lines: [{ clientSku: 'SKU1', qty: 300, packSizeGrams: 1000, grainVariety: 'sharbati', productLabel: 'X', productionMode: 'in_house' }],
  })
  const rows = await computeStockoutForecast(orgId, now)
  assert.equal(rows.find(r => r.inputId === String(wheat._id))!.color, 'green') // no live demand
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stockout-db.ts`
Expected: FAIL — module `./services/stockoutForecastDb` does not exist.

- [ ] **Step 3: Write the DB wrapper**

Create `backend/src/services/stockoutForecastDb.ts`:
```typescript
import { RawMaterial } from '../models/RawMaterial'
import { PackingMaterial } from '../models/PackingMaterial'
import { RawMaterialLedger } from '../models/RawMaterialLedger'
import { MaterialLedger } from '../models/MaterialLedger'
import { PoDraft } from '../models/PoDraft'
import { ProductionJob } from '../models/ProductionJob'
import { ProductConfig } from '../models/ProductConfig'
import { MaterialBom } from '../models/MaterialBom'
import { computeOnHandByMaterial } from './rawStock'
import { computeOnHand } from './materials'
import type { StockoutRow } from './dailyReview'
import {
  aggregateStockoutForecast, resolveRecipe,
  type DemandLine, type MaterialSpec, type RecipeConfig, type BomLine,
} from './stockoutForecast'

export async function computeStockoutForecast(orgId: string, now: Date): Promise<StockoutRow[]> {
  // --- materials + on-hand ---
  const [raws, packs] = await Promise.all([
    RawMaterial.find({ orgId, active: true }).lean(),
    PackingMaterial.find({ orgId, active: true }).lean(),
  ])
  const [rawLedgers, matLedgers] = await Promise.all([
    RawMaterialLedger.find({ orgId }).select('rawMaterialId delta').lean(),
    MaterialLedger.find({ orgId }).select('materialId delta').lean(),
  ])
  const rawOnHand = computeOnHandByMaterial(rawLedgers.map(l => ({ rawMaterialId: String(l.rawMaterialId), delta: l.delta })))
  const packOnHand = computeOnHand(matLedgers.map(l => ({ materialId: String(l.materialId), delta: l.delta })))

  const materials: MaterialSpec[] = [
    ...raws.map(r => ({
      inputId: String(r._id), name: r.name,
      category: (r.category === 'additive' ? 'additive' : r.category === 'other' ? 'repack' : 'grain') as MaterialSpec['category'],
      onHand: rawOnHand[String(r._id)] ?? 0, floor: r.redThreshold ?? 0, leadTimeDays: r.leadTimeDays ?? 0,
    })),
    ...packs.map(p => ({
      inputId: String(p._id), name: p.name, category: 'packing' as const,
      onHand: packOnHand[String(p._id)] ?? 0, floor: p.redThreshold ?? 0, leadTimeDays: p.leadTimeDays ?? 0,
    })),
  ]

  // --- lookup maps for recipe resolution ---
  const rawIdByVariety: Record<string, string> = {}
  for (const r of raws) if (r.varietyKey) rawIdByVariety[r.varietyKey] = String(r._id)
  const configs = await ProductConfig.find({ orgId }).lean()
  const cfgByKey = new Map(configs.map(c => [c.productKey, c]))
  const boms = await MaterialBom.find({ orgId }).lean()
  const bomBySku = new Map(boms.map(b => [b.productSku, b]))

  // --- open, non-expired POs → demand lines ---
  const pos = await PoDraft.find({ orgId, status: { $in: ['review', 'created'] }, poExpiryDate: { $gt: now } }).lean()
  const jobs = await ProductionJob.find({ orgId }).select('clientSku packedUnits').lean()
  const packedBySku = new Map<string, number>()
  for (const j of jobs) if (j.clientSku) packedBySku.set(j.clientSku, (packedBySku.get(j.clientSku) ?? 0) + (j.packedUnits ?? 0))

  const demands: DemandLine[] = []
  for (const po of pos) {
    const dueDate: Date = po.dispatchTargetDate ?? po.poExpiryDate ?? now
    for (const line of (po.lines ?? [])) {
      const remainingUnits = Math.max(0, Number(line.qty ?? 0) - (packedBySku.get(line.clientSku) ?? 0))
      if (remainingUnits <= 0) continue
      const cfg = line.grainVariety ? cfgByKey.get(line.grainVariety) : undefined
      const recipe = cfg ? resolveRecipe(cfg as unknown as RecipeConfig, rawIdByVariety) : []
      const bom = bomBySku.get(line.clientSku)
      const bomLines: BomLine[] = bom ? bom.lines.map((bl: any) => ({ inputId: String(bl.materialId), qtyPerUnit: Number(bl.qty) })) : []
      demands.push({
        poNumber: po.poNumber ?? String(po._id), dueDate,
        remainingUnits, packSizeGrams: Number(line.packSizeGrams ?? 0),
        recipe, bomLines,
      })
    }
  }

  return aggregateStockoutForecast({ demands, materials, today: now })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-stockout-db.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Wire into `computeDailyReview`**

In `backend/src/services/dailyReview.ts`: add the import `import { computeStockoutForecast } from './stockoutForecastDb'`, and in `computeDailyReview` replace the empty `stockouts: []` by assigning after building the payload:
```typescript
  payload.risks.stockouts = await computeStockoutForecast(orgId, now)
```
(Place it before `if (opts.includeValue) ...`. Keep the other empty risk arrays untouched — later plans fill them.)

- [ ] **Step 6: Add/adjust the service test for the wired call**

Append to `backend/src/test-daily-review-service.ts` a test proving stockouts flow through (empty org → empty array, no throw):
```typescript
test('computeDailyReview includes stockouts array from the engine', async () => {
  const p = await computeDailyReview('empty-org-stockout', { now: new Date('2026-07-12T03:00:00Z') })
  assert.ok(Array.isArray(p.risks.stockouts))
})
```
Note: `computeDailyReview` is now DB-backed for stockouts, so this test needs a DB connection — add `import { connectDB } from './db'` at the top of the file if not present, and `await connectDB()` as the first line of this new test.

- [ ] **Step 7: Run both affected test files**

Run: `cd backend && npx vitest run src/test-stockout-db.ts src/test-daily-review-service.ts`
Expected: PASS all.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/stockoutForecastDb.ts backend/src/services/dailyReview.ts backend/src/test-stockout-db.ts backend/src/test-daily-review-service.ts
git commit -m "feat: wire stockout forecast into daily-review"
```

---

## Self-Review

- **Spec coverage (§6a):** requirements explosion (grain via yield, repack/additive via fraction, packing via BOM) → Tasks 1, 4; time-phased breach + lead-time color → Task 2; all-open-non-expired-PO demand + on-hand netting + per-material rows sorted worst-first → Tasks 3, 5; committed-demand basis (run-rate canary is a later/deferred drill-down, not in scope) → noted. `triggerPo` surfaced → Tasks 2/3/5.
- **Placeholder scan:** none — every step carries concrete code + commands.
- **Type consistency:** `Draw`, `DemandLine`, `ResolvedComponent`, `MaterialSpec`, `RecipeConfig`, `BreachResult` are defined once in `stockoutForecast.ts` and consumed unchanged downstream; the wrapper maps Mongoose docs into these exact shapes; `StockoutRow` is imported from `dailyReview.ts` (never redefined). Category mapping: `RawMaterial.category` `grain→grain`, `additive→additive`, `other→repack`; packing materials → `packing`.
- **v1 simplification honesty:** `intermediate` treated as grain draw (no recursion), draw dated at dispatch date, on-hand only — all called out in Global Constraints, matching spec §6a.
