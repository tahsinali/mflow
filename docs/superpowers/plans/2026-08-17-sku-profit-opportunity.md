# SKU Profit Opportunity Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `plant_manager`/`accountant`-gated dashboard that ranks SKUs by profit ₹ contributed over a chosen date range, with a per-client drill-down per SKU, computed off the client order book (`PoDraft`) rather than actual dispatches.

**Architecture:** A new backend service (`services/skuProfit.ts`) reuses the existing per-unit cost helpers from `services/mis.ts` (`rawCostForKg`, `repackCostForKg`, `blendCostForKg`, `packingCostPerUnit`) but loops over `PoDraft.lines` (client demand) instead of `Challan` (actual dispatch), grouped into `(clientGstin, clientSku)` cells that roll up two ways — by SKU (the primary table) and by client (the per-SKU drill-down). No logistics/payroll/opex allocation: demand hasn't dispatched, so profit is simply revenue − raw − packing. A new route (`GET /reports/sku-profit`) reuses the date-range preset resolver already built for the Demand Dashboard (`routes/demand.ts`'s `resolveRange`). A new frontend page follows the existing `DemandDashboardPage`/`ProfitLossPage` UI conventions.

**Tech Stack:** Express 5 + TS + Mongoose (backend); React 19 + Vite + TS + Tailwind v4 (frontend). Tests: Vitest via `npx vitest run <file>` from `backend/`.

**Spec:** `docs/superpowers/specs/2026-08-17-sku-profit-opportunity-design.md`

## Global Constraints

- **Money gating:** `GET /reports/sku-profit` MUST gate on `hasMoneyAccess(res)` (plant_manager OR accountant, per `middleware/auth.ts`) → `403 { error: 'forbidden' }`. This is a *separate* gate from `/demand`, which is deliberately ungated (no ₹) and visible to `ops_manager` too — profit ₹ must never ride along on that existing response.
- **orgId** from `res.locals.orgId`; never `req.body`.
- **Demand scope:** `PoDraft.status ∈ {review, created, completed}` (all non-discarded/non-expired demand), filtered by `dispatchTargetDate` in the requested range.
- **No Challan involvement.** This report is demand-based, not dispatch-based. Do not modify `services/mis.ts` or `services/pnl.ts` — they stay exactly as-is for the existing MIS page.
- **Data-gap discipline:** a line with no price, no cost master, or a ₹0 cost master is EXCLUDED from every total and reported in `costGapFlags` — never silently booked as ₹0.
- **No logistics/payroll/opex.** Profit = revenue − raw material cost − packing cost. Nothing else.
- **Backend gate:** `npx tsc --noEmit` clean before every commit. **Frontend gate:** `npm run build`.

---

## File Structure

- **Create** `backend/src/services/skuProfit.ts` — `computeSkuProfitReport(orgId, from, to)`, the core computation.
- **Create** `backend/src/test-sku-profit.ts` — unit-level test of the service.
- **Modify** `backend/src/routes/demand.ts` — export `istDay` (already defined, just needs the keyword) so `routes/reports.ts` can reuse it for date display.
- **Modify** `backend/src/routes/reports.ts` — add `GET /reports/sku-profit`.
- **Modify** `backend/src/test-reports-routes.ts` — route-contract tests for the new endpoint.
- **Modify** `frontend/src/reports/api.ts` — add `SkuProfit*` types + `fetchSkuProfit`.
- **Create** `frontend/src/reports/SkuProfitPage.tsx` — the dashboard page.
- **Modify** `frontend/src/App.tsx` — register the route.
- **Modify** `frontend/src/nav/navItems.ts` — add the nav entry.

---

### Task 1: `services/skuProfit.ts` — core computation

**Files:**
- Create: `backend/src/services/skuProfit.ts`
- Test: `backend/src/test-sku-profit.ts`

**Interfaces:**
- Consumes: `PoDraft` (default export, `backend/src/models/PoDraft.ts`); `getConfigByVariety`, `rawCostForKg`, `repackCostForKg`, `blendCostForKg`, `packingCostPerUnit`, `CostGapFlag` (all named exports of `backend/src/services/mis.ts`).
- Produces: `computeSkuProfitReport(orgId: string, from: Date, to: Date): Promise<SkuProfitReport>`, and the exported types `SkuProfitClientRow`, `SkuProfitRow`, `SkuProfitTotals`, `SkuProfitReport` — consumed by Task 2's route.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-sku-profit.ts`:

```ts
import { test, expect, describe } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import ProductConfig from './models/ProductConfig'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import { computeSkuProfitReport } from './services/skuProfit'

const ORG = 'sku-profit-test'

async function wipe() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }),
    GrainLot.deleteMany({ orgId: ORG }),
    ProductConfig.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }),
    MaterialBom.deleteMany({ orgId: ORG }),
  ])
}

describe('computeSkuProfitReport', () => {
  test('rolls up by SKU and by client, flags gaps, filters by status + date range', async () => {
    await connectDB(); await wipe()

    // Ragi Atta: milled, ₹40/kg raw, yield 0.9 → grossUp factor 1.1 → raw cost 44/kg flour.
    const ragi = await RawMaterial.create({ orgId: ORG, varietyKey: 'ragi', name: 'Ragi', unitCost: 40, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: ragi._id, unitCost: 40, receivedAt: new Date('2026-08-01'), qtyReceived: 5000, lotId: 'GL1', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', rawMaterialId: ragi._id, yieldPct: 0.9, productType: 'milled', updatedBy: 'u' })
    const pouch = await PackingMaterial.create({ orgId: ORG, productSku: 'RAGI-1KG', unitCost: 5, size: '1kg', category: 'blank_pouch', name: 'pouch', tracking: 'manual', createdBy: 'u' })
    await MaterialBom.create({ orgId: ORG, productSku: 'RAGI-1KG', lines: [{ materialId: pouch._id, qty: 1 }], updatedBy: 'u' })

    // Besan: a repack SKU (procured ready — no yield gross-up), ₹50/kg.
    const besan = await RawMaterial.create({ orgId: ORG, varietyKey: 'besan', name: 'Besan', unitCost: 50, createdBy: 'u' })
    await GrainLot.create({ orgId: ORG, rawMaterialId: besan._id, unitCost: 50, receivedAt: new Date('2026-08-01'), qtyReceived: 1000, lotId: 'GL2', receivedBy: 'u' })
    await ProductConfig.create({ orgId: ORG, productKey: 'besan', rawMaterialId: besan._id, productType: 'milled', updatedBy: 'u' })
    // 'ghost' has no RawMaterial/ProductConfig at all — deliberately uncosted.

    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-1', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'created', dispatchTargetDate: new Date('2026-08-10'),
      lines: [
        { clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 100, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
        { clientSku: 'BESAN-1KG', productLabel: 'Besan', qty: 50, unitPrice: 55, packSizeGrams: 1000, grainVariety: 'besan', productionMode: 'repack' },
        { clientSku: 'GHOST-1KG', productLabel: 'Ghost', qty: 10, unitPrice: 30, packSizeGrams: 1000, grainVariety: 'ghost', productionMode: 'in_house' },
        { clientSku: 'FREE-1KG', productLabel: 'Free Sample', qty: 5, unitPrice: null, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' },
      ],
    })
    // Same SKU, different client, worse negotiated price — tests the per-client drilldown + SKU rollup.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-2', clientName: 'Firstclub', clientGstin: 'G2', createdBy: 'u',
      status: 'review', dispatchTargetDate: new Date('2026-08-11'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 20, unitPrice: 45, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })
    // Discarded — must be excluded entirely.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-3', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'discarded', dispatchTargetDate: new Date('2026-08-10'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 1000, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })
    // Out of the requested range — must be excluded.
    await PoDraft.create({
      orgId: ORG, poNumber: 'PO-4', clientName: 'Zomato', clientGstin: 'G1', createdBy: 'u',
      status: 'created', dispatchTargetDate: new Date('2026-09-01'),
      lines: [{ clientSku: 'RAGI-1KG', productLabel: 'Ragi Atta', qty: 1000, unitPrice: 60, packSizeGrams: 1000, grainVariety: 'ragi', productionMode: 'in_house' }],
    })

    const report = await computeSkuProfitReport(ORG, new Date('2026-08-01'), new Date('2026-08-31'))

    // Ragi Atta: 100u@₹60 (G1) + 20u@₹45 (G2) = 120 units. Raw cost/kg = 40 * (1 + (1-0.9)) = 44. Packing ₹5/unit.
    const ragiRow = report.skus.find(r => r.clientSku === 'RAGI-1KG')!
    expect(ragiRow.units).toBe(120)
    expect(ragiRow.revenue).toBe(100 * 60 + 20 * 45)
    expect(ragiRow.rawCost).toBeCloseTo(120 * 44, 5)
    expect(ragiRow.packingCost).toBe(120 * 5)
    expect(ragiRow.profit).toBeCloseTo(ragiRow.revenue - ragiRow.rawCost - ragiRow.packingCost, 5)
    expect(ragiRow.clients).toHaveLength(2)
    const g2 = ragiRow.clients.find(c => c.clientGstin === 'G2')!
    expect(g2.revenue).toBe(20 * 45)
    expect(g2.profit).toBeCloseTo(20 * 45 - 20 * 44 - 20 * 5, 5)   // this client loses money on this SKU

    // Besan (repack): no yield gross-up, raw cost/kg = 50 flat.
    const besanRow = report.skus.find(r => r.clientSku === 'BESAN-1KG')!
    expect(besanRow.rawCost).toBe(50 * 50)
    expect(besanRow.revenue).toBe(50 * 55)

    // Ghost (no cost master) and Free (null price) are excluded from totals and flagged.
    expect(report.skus.find(r => r.clientSku === 'GHOST-1KG')).toBeUndefined()
    expect(report.skus.find(r => r.clientSku === 'FREE-1KG')).toBeUndefined()
    const reasons = report.costGapFlags.map(f => `${f.sku}:${f.reason}`).sort()
    expect(reasons).toEqual(['FREE-1KG:unpriced', 'GHOST-1KG:uncosted'])

    // Totals reconcile to the sum of SKU rows.
    const sumProfit = report.skus.reduce((s, r) => s + r.profit, 0)
    expect(report.totals.profit).toBeCloseTo(sumProfit, 5)
    expect(report.totals.units).toBe(ragiRow.units + besanRow.units)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-sku-profit.ts`
Expected: FAIL — `Cannot find module './services/skuProfit'` (or similar; the module doesn't exist yet).

- [ ] **Step 3: Write the implementation**

Create `backend/src/services/skuProfit.ts`:

```ts
// computeSkuProfitReport — the SKU-first profit-opportunity report behind GET /reports/sku-profit.
//
// Demand-based, not dispatch-based: it costs the CLIENT ORDER BOOK (PoDraft lines, statuses
// review/created/completed) over an arbitrary date range, not actual Challan dispatches — see
// docs/superpowers/specs/2026-08-17-sku-profit-opportunity-design.md for why. Reuses the same
// per-unit cost helpers as services/pnl.ts (rawCostForKg/repackCostForKg/blendCostForKg/
// packingCostPerUnit, all from services/mis.ts) but loops over PoDraft instead of Challan, and
// carries no logistics/payroll/opex allocation — a demand line hasn't dispatched yet, so
// revenue − raw − packing is the whole story.
//
// Same data-gap discipline as mis.ts/pnl.ts: a line with no price, no cost master, or a ₹0 cost
// master is EXCLUDED from every total and reported in costGapFlags — never silently booked as ₹0,
// which would make a real data gap misread as "this SKU is a loss."

import PoDraft from '../models/PoDraft'
import {
  getConfigByVariety, rawCostForKg, repackCostForKg, blendCostForKg, packingCostPerUnit, CostGapFlag,
} from './mis'

const DEMAND_STATUSES = ['review', 'created', 'completed']

export interface SkuProfitClientRow {
  clientGstin: string; clientName: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow {
  clientSku: string; productLabel: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitReport { skus: SkuProfitRow[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[] }

const margin = (revenue: number, cost: number) => (revenue > 0 ? (revenue - cost) / revenue : 0)

interface Cell { clientGstin: string; clientName: string; clientSku: string; productLabel: string; units: number; revenue: number; rawCost: number; packingCost: number }

export async function computeSkuProfitReport(orgId: string, from: Date, to: Date): Promise<SkuProfitReport> {
  const drafts = await PoDraft.find({ orgId, status: { $in: DEMAND_STATUSES }, dispatchTargetDate: { $gte: from, $lt: to } })
    .select('clientGstin clientName lines').lean() as any[]

  const cfgCache = new Map<string, any>()
  const costCache = new Map<string, { cost: number; found: boolean }>()
  const rmCache = new Map<string, any>()
  const bomCache = new Map<string, number>()
  const cells = new Map<string, Cell>()
  const costGapByKey = new Map<string, CostGapFlag>()

  for (const d of drafts) {
    const gstin: string = d.clientGstin || ''
    const clientName: string = d.clientName || gstin
    for (const l of d.lines || []) {
      const units = l.qty || 0
      if (units <= 0) continue
      const price: number | null = l.unitPrice ?? null
      const cfg = await getConfigByVariety(orgId, l.grainVariety, cfgCache)
      const isRepack = l.productionMode === 'repack' || l.productionMode === 'outsourced'
      const isAssemblyBlend = !isRepack && (cfg?.productType === 'blend' || (!!cfg?.blendRecipe?.length && !cfg?.milledRecipe?.length))
      const finishedKg = units * ((l.packSizeGrams || 0) / 1000)
      const rawResult = isRepack
        ? await repackCostForKg(orgId, cfg, costCache, finishedKg)
        : isAssemblyBlend
          ? await blendCostForKg(orgId, cfg, cfgCache, costCache, rmCache, finishedKg)
          : await rawCostForKg(orgId, { grainVariety: l.grainVariety }, cfg, cfgCache, costCache, rmCache, finishedKg)
      const packPerUnit = await packingCostPerUnit(orgId, l.clientSku, bomCache)

      const unpriced = price === null || price === 0
      const uncosted = finishedKg > 0 && !rawResult.found
      const zeroRaw = finishedKg > 0 && rawResult.found && rawResult.cost === 0
      const key = `${gstin}::${l.clientSku}`
      if (unpriced || uncosted || zeroRaw) {
        const reason: CostGapFlag['reason'] = unpriced ? 'unpriced' : uncosted ? 'uncosted' : 'zero_raw_cost'
        const netRevenue = units * (price ?? 0)
        const existing = costGapByKey.get(key)
        if (existing) { existing.units += units; existing.netRevenue += netRevenue }
        else costGapByKey.set(key, { channel: gstin, clientName, sku: l.clientSku, units, netRevenue, reason })
        continue
      }

      const cell = cells.get(key) ?? { clientGstin: gstin, clientName, clientSku: l.clientSku, productLabel: l.productLabel || l.clientSku, units: 0, revenue: 0, rawCost: 0, packingCost: 0 }
      cell.units += units
      cell.revenue += units * (price as number)
      cell.rawCost += rawResult.cost
      cell.packingCost += packPerUnit * units
      cells.set(key, cell)
    }
  }

  const bySku = new Map<string, { clientSku: string; productLabel: string; units: number; revenue: number; rawCost: number; packingCost: number; clients: SkuProfitClientRow[] }>()
  for (const c of cells.values()) {
    const clientProfit = c.revenue - c.rawCost - c.packingCost
    const row = bySku.get(c.clientSku) ?? { clientSku: c.clientSku, productLabel: c.productLabel, units: 0, revenue: 0, rawCost: 0, packingCost: 0, clients: [] }
    row.units += c.units; row.revenue += c.revenue; row.rawCost += c.rawCost; row.packingCost += c.packingCost
    row.clients.push({ clientGstin: c.clientGstin, clientName: c.clientName, units: c.units, revenue: c.revenue, rawCost: c.rawCost, packingCost: c.packingCost, profit: clientProfit, marginPct: margin(c.revenue, c.rawCost + c.packingCost) })
    bySku.set(c.clientSku, row)
  }

  const skus: SkuProfitRow[] = [...bySku.values()]
    .map(r => ({ ...r, profit: r.revenue - r.rawCost - r.packingCost, marginPct: margin(r.revenue, r.rawCost + r.packingCost) }))
    .sort((a, b) => b.profit - a.profit)

  const totals: SkuProfitTotals = skus.reduce((t, r) => ({
    units: t.units + r.units, revenue: t.revenue + r.revenue, rawCost: t.rawCost + r.rawCost, packingCost: t.packingCost + r.packingCost, profit: 0, marginPct: 0,
  }), { units: 0, revenue: 0, rawCost: 0, packingCost: 0, profit: 0, marginPct: 0 })
  totals.profit = totals.revenue - totals.rawCost - totals.packingCost
  totals.marginPct = margin(totals.revenue, totals.rawCost + totals.packingCost)

  return { skus, totals, costGapFlags: [...costGapByKey.values()] }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-sku-profit.ts`
Expected: PASS.

- [ ] **Step 5: Backend typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/skuProfit.ts backend/src/test-sku-profit.ts
git commit -m "feat(reports): SKU profit-opportunity computation off demand (PoDraft)"
```

---

### Task 2: `GET /reports/sku-profit` route

**Files:**
- Modify: `backend/src/routes/demand.ts` (export `istDay`)
- Modify: `backend/src/routes/reports.ts`
- Modify: `backend/src/test-reports-routes.ts`

**Interfaces:**
- Consumes: `computeSkuProfitReport` (Task 1); `resolveRange`, `istDay` (`routes/demand.ts`); `hasMoneyAccess` (`middleware/auth.ts`, already imported in `reports.ts` as `money`).
- Produces: `GET /reports/sku-profit?range=&from=&to=` → `{ range, from, to, skus, totals, costGapFlags }` (the shape Task 4's frontend consumes).

- [ ] **Step 1: Export `istDay` from `routes/demand.ts`**

In `backend/src/routes/demand.ts`, change:

```ts
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
```

to:

```ts
export const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
```

- [ ] **Step 2: Write the failing route-contract test**

Append to `backend/src/test-reports-routes.ts`:

```ts
test('sku-profit is money-gated and returns a zeroed shape with no demand', async () => {
  const res = await as({ roles: ['packer'], orgId }).get('/api/reports/sku-profit')
  expect(res.status).toBe(403)
  expect(res.body.error).toBe('forbidden')

  const ok = await pm().get('/api/reports/sku-profit?range=last7')
  expect(ok.status).toBe(200)
  expect(ok.body.skus).toEqual([])
  expect(ok.body.totals.profit).toBe(0)
  expect(ok.body.range).toBe('last7')
  expect(typeof ok.body.from).toBe('string')
  expect(typeof ok.body.to).toBe('string')
})

test('sku-profit defaults to last7 when range is omitted', async () => {
  const res = await pm().get('/api/reports/sku-profit')
  expect(res.status).toBe(200)
  expect(res.body.range).toBe('last7')
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-reports-routes.ts`
Expected: FAIL — `404` (route doesn't exist yet).

- [ ] **Step 4: Implement the route**

In `backend/src/routes/reports.ts`, add the import at the top (alongside the existing imports):

```ts
import { computeSkuProfitReport } from '../services/skuProfit'
import { resolveRange, istDay } from './demand'
```

Then add the route, after the `/cash-flow` block and before `export default router`:

```ts
// ── SKU profit opportunity (demand-based, per-SKU ranked) ────────────────────
router.get('/sku-profit', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const { range, from, to } = resolveRange(String(req.query.range ?? 'last7'), req.query.from, req.query.to, new Date())
    const { skus, totals, costGapFlags } = await computeSkuProfitReport(res.locals.orgId, from, to)
    res.json({ range, from: istDay(from), to: istDay(new Date(to.getTime() - 864e5)), skus, totals, costGapFlags })
  } catch (err) { console.error('[reports.sku-profit]', err); res.status(400).json({ error: 'sku_profit_failed' }) }
})
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-reports-routes.ts src/test-sku-profit.ts`
Expected: PASS.

- [ ] **Step 6: Backend typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add backend/src/routes/demand.ts backend/src/routes/reports.ts backend/src/test-reports-routes.ts
git commit -m "feat(reports): GET /reports/sku-profit route"
```

---

### Task 3: Frontend API types + fetcher

**Files:**
- Modify: `frontend/src/reports/api.ts`

**Interfaces:**
- Consumes: `apiGet` (`../api/client`, already imported in this file); the existing `CostGapFlag` interface already defined in this file (reused as-is, not redefined).
- Produces: `SkuProfitClientRow`, `SkuProfitRow`, `SkuProfitTotals`, `SkuProfitReport` types + `fetchSkuProfit(range, from?, to?)` — consumed by Task 4.

- [ ] **Step 1: Add types + fetcher**

Append to `frontend/src/reports/api.ts` (after the existing `CostGapFlag`/`CostWarning`/`UnmappedExpense` block, so the new report can reuse `CostGapFlag` directly):

```ts
// ── SKU Profit Opportunity (demand-based, per-SKU ranked) ────────────────────
export interface SkuProfitClientRow {
  clientGstin: string; clientName: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow {
  clientSku: string; productLabel: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitReport {
  range: string; from: string; to: string
  skus: SkuProfitRow[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[]
}
export const fetchSkuProfit = (range: string, from?: string, to?: string) => {
  const q = new URLSearchParams({ range })
  if (range === 'custom' && from && to) { q.set('from', from); q.set('to', to) }
  return apiGet<SkuProfitReport>(`/reports/sku-profit?${q.toString()}`)
}
```

- [ ] **Step 2: Frontend typecheck**

Run: `cd frontend && npm run build`
Expected: succeeds (the new exports are unused so far — no consumer yet, which is fine; TS doesn't error on unused exports).

- [ ] **Step 3: Commit**

```bash
git add frontend/src/reports/api.ts
git commit -m "feat(reports): frontend types + fetcher for SKU profit opportunity"
```

---

### Task 4: `SkuProfitPage.tsx`

**Files:**
- Create: `frontend/src/reports/SkuProfitPage.tsx`

**Interfaces:**
- Consumes: `fetchSkuProfit`, `SkuProfitReport` (Task 3, `./api`); `useStickyState` (`../hooks/useStickyState`).
- Produces: default export `SkuProfitPage` — consumed by Task 5's route registration.

- [ ] **Step 1: Write the page**

Create `frontend/src/reports/SkuProfitPage.tsx`:

```tsx
import { useEffect, useMemo, useState } from 'react'
import { fetchSkuProfit, type SkuProfitReport } from './api'
import { useStickyState } from '../hooks/useStickyState'

type RangeKey = 'today' | 'yesterday' | 'last7' | 'mtd' | 'custom'
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', yesterday: 'Yesterday', last7: 'Last 7 days', mtd: 'Month to date', custom: 'Custom' }
type SortKey = 'profit' | 'marginPct' | 'units'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const pct = (n: number) => `${(Number(n) * 100).toFixed(1)}%`
const fmtDate = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })

export default function SkuProfitPage() {
  const [range, setRange] = useStickyState('sku-profit.range', 'last7')
  const [customFrom, setCustomFrom] = useStickyState('sku-profit.from', '')
  const [customTo, setCustomTo] = useStickyState('sku-profit.to', '')
  const [report, setReport] = useState<SkuProfitReport | null>(null)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [sortKey, setSortKey] = useState<SortKey>('profit')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const customReady = range !== 'custom' || (!!customFrom && !!customTo)

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const r = await fetchSkuProfit(range, range === 'custom' ? customFrom : undefined, range === 'custom' ? customTo : undefined)
      setReport(r)
    } catch (e: any) {
      setErr(/403|forbidden/i.test(e.message) ? 'Visible to the plant manager / accountant only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }
  useEffect(() => { if (customReady) load() }, [range, customFrom, customTo])   // eslint-disable-line react-hooks/exhaustive-deps

  const sortedSkus = useMemo(() => {
    if (!report) return []
    return [...report.skus].sort((a, b) => b[sortKey] - a[sortKey])
  }, [report, sortKey])

  const toggle = (sku: string) => setExpanded(prev => ({ ...prev, [sku]: !prev[sku] }))

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-lg font-semibold">Profit Opportunity</h1>
        <button onClick={load} disabled={loading} className="text-xs text-gray-500 hover:text-gray-800 disabled:opacity-50">↻ Refresh</button>
      </div>
      <p className="text-xs text-gray-400 mb-3">
        Profit ₹ each SKU represents across your current order book (revenue − raw material − packing) — demand, not yet-dispatched actuals. Use this to decide what to drop or promote.
      </p>

      <div className="flex items-center gap-2 flex-wrap mb-3">
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Range
          <select value={range} onChange={e => setRange(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white">
            {(Object.keys(RANGE_LABELS) as RangeKey[]).map(k => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
          </select>
        </label>
        {range === 'custom' && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={e => setCustomFrom(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
            <span className="text-gray-400">→</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
          </label>
        )}
        {range === 'custom' && !customReady && <span className="text-xs text-amber-500">Pick both dates.</span>}
        <span className="text-gray-300">·</span>
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Sort by
          <select value={sortKey} onChange={e => setSortKey(e.target.value as SortKey)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white">
            <option value="profit">Profit ₹</option>
            <option value="marginPct">Margin %</option>
            <option value="units">Units</option>
          </select>
        </label>
        {report && <span className="text-xs text-gray-400">{fmtDate(report.from)} – {fmtDate(report.to)}</span>}
      </div>

      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      {loading && <p className="text-sm text-gray-500">Loading…</p>}

      {report && report.costGapFlags.length > 0 && (
        <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
          ⚠ {report.costGapFlags.length} line{report.costGapFlags.length === 1 ? '' : 's'} excluded — missing price or cost master ({[...new Set(report.costGapFlags.map(f => f.sku))].join(', ')}).
        </p>
      )}

      {report && (
        <div className="border border-gray-200 rounded-lg overflow-hidden">
          <div className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem] gap-2 px-3 py-2 bg-gray-50 text-[11px] font-medium text-gray-500 uppercase">
            <span>SKU</span><span className="text-right">Units</span><span className="text-right">Revenue</span><span className="text-right">Margin</span><span className="text-right">Profit</span>
          </div>
          {sortedSkus.map(row => (
            <div key={row.clientSku} className="border-t border-gray-100">
              <button onClick={() => toggle(row.clientSku)}
                className="w-full grid grid-cols-[1fr_5rem_6rem_5rem_6rem] gap-2 px-3 py-2 text-sm text-left hover:bg-gray-50">
                <span className="truncate">{row.productLabel} <span className="text-gray-400">({row.clients.length} client{row.clients.length === 1 ? '' : 's'})</span></span>
                <span className="text-right">{row.units.toLocaleString('en-IN')}</span>
                <span className="text-right">{rupees(row.revenue)}</span>
                <span className={`text-right ${row.marginPct < 0 ? 'text-red-600' : 'text-gray-700'}`}>{pct(row.marginPct)}</span>
                <span className={`text-right font-medium ${row.profit < 0 ? 'text-red-600' : 'text-green-700'}`}>{rupees(row.profit)}</span>
              </button>
              {expanded[row.clientSku] && (
                <div className="bg-gray-50 px-3 pb-2">
                  {[...row.clients].sort((a, b) => b.profit - a.profit).map(c => (
                    <div key={c.clientGstin} className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem] gap-2 py-1 text-xs text-gray-600">
                      <span className="pl-4">{c.clientName}</span>
                      <span className="text-right">{c.units.toLocaleString('en-IN')}</span>
                      <span className="text-right">{rupees(c.revenue)}</span>
                      <span className={`text-right ${c.marginPct < 0 ? 'text-red-600' : ''}`}>{pct(c.marginPct)}</span>
                      <span className={`text-right ${c.profit < 0 ? 'text-red-600' : ''}`}>{rupees(c.profit)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          {sortedSkus.length === 0 && <p className="px-3 py-4 text-sm text-gray-400">No priced, costed demand in this range.</p>}
          <div className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem] gap-2 px-3 py-2 border-t border-gray-200 bg-gray-50 text-sm font-medium">
            <span>Total</span>
            <span className="text-right">{report.totals.units.toLocaleString('en-IN')}</span>
            <span className="text-right">{rupees(report.totals.revenue)}</span>
            <span className="text-right">{pct(report.totals.marginPct)}</span>
            <span className="text-right">{rupees(report.totals.profit)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 2: Commit**

```bash
git add frontend/src/reports/SkuProfitPage.tsx
git commit -m "feat(reports): Profit Opportunity page"
```

(No standalone build check here — the page isn't routed/imported anywhere yet, so `tsc -b`'s unused-file detection won't touch it; Task 5's build check covers it once wired in.)

---

### Task 5: Nav + route wiring

**Files:**
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/nav/navItems.ts`

**Interfaces:**
- Consumes: `SkuProfitPage` default export (Task 4).

- [ ] **Step 1: Register the route**

In `frontend/src/App.tsx`, add the import alongside the existing `ProfitLossPage` import (near line 75):

```ts
import SkuProfitPage from './reports/SkuProfitPage'
```

Add the route alongside `/reports/mis` (near line 205):

```tsx
<Route path="/reports/sku-profit" element={<SkuProfitPage />} />
```

- [ ] **Step 2: Add the nav entry**

In `frontend/src/nav/navItems.ts`, add to the `'Money'` section's `entries`, right after the `MIS` entry:

```ts
{ label: 'Profit Opportunity', path: '/reports/sku-profit', icon: Wallet, roles: ['plant_manager', 'accountant'] },
```

(`Wallet` is already imported in this file — no new import needed.)

- [ ] **Step 3: Frontend build**

Run: `cd frontend && npm run build`
Expected: succeeds with no TypeScript errors.

- [ ] **Step 4: Backend regression**

Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-sku-profit.ts src/test-reports-routes.ts src/test-pnl.ts`
Expected: all pass (the last file confirms the existing MIS page is untouched).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(reports): wire Profit Opportunity into nav + routes"
```

---

## Verification (after all tasks)

- [ ] `cd backend && npx tsc --noEmit` — clean.
- [ ] `cd backend && npx vitest run src/test-sku-profit.ts src/test-reports-routes.ts` — pass.
- [ ] `cd frontend && npm run build` — clean.
- [ ] Manual/browser check (via `verifier-ui` or a dev-server smoke test): log in as `tahsin@millstory.in` (plant_manager), open **Profit Opportunity** from the Money nav section, confirm the range picker and SKU table render, expand a SKU row to see its per-client breakdown, and confirm a non-money role (e.g. `packer`) gets a 403-driven error message rather than data.
