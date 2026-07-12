# Daily Review Dashboard — Plan 5: Frontend

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the real Daily Review UI — replacing the JSON-dump stub with the three-section dashboard (Production Progress · Delivery Outcome · Risks & Stockouts), light default + dark toggle, faithfully reproducing the committed mockup.

**Architecture:** React 19 + Tailwind v4 (CSS `@theme` tokens) + Recharts (donut, sparkline) + lucide icons. Hand-rolled Tailwind divs for proportional bars (stage-fill, runway). A tightened payload type, a small set of primitives, three section components, and the assembled page.

**Tech Stack:** React 19 · TypeScript · Vite · Tailwind v4 · Recharts · lucide-react. **No frontend unit-test harness exists — every task is verified with `cd frontend && npx tsc --noEmit && npm run build` (both must pass).** Final visual verification is by Tahsin in the browser.

## Global Constraints

- **Visual reference (authoritative):** `docs/superpowers/daily-review-mockup.html` — reproduce its layout, colors, spacing, and the light/dark token values. Implementers MUST read it before building a section and match it. Explanatory captions in the mockup are prototype scaffolding — render only the load-bearing labels (see spec §8), not the paragraph explainers; a few become `title=` tooltips.
- Verify each task with `cd frontend && npx tsc --noEmit && npm run build`. No `any` unless mirroring an existing repo pattern.
- Units-led: the payload omits `value` for non-`plant_manager`. The UI must render ₹ **only** when `payload.value` is present — but for this plan, render no ₹ anywhere (that's a later enhancement); just never assume `value` exists.
- Reuse the app's conventions: pages under `frontend/src/dailyreview/`, `apiGet` from `../api/client`, lucide icons, Tailwind classes (no CSS-in-JS). shadcn/ui is NOT installed — build the few needed primitives locally (Radix primitives + `tailwind-merge` are available if useful, but plain Tailwind divs are fine).
- Tokens are semantic CSS variables (Tailwind v4 `@theme`) so a theme swap is one class on `<html>`. Persist theme choice in `localStorage`.
- Backend payload types (mirror EXACTLY) live in `backend/src/services/dailyReview.ts`: `ThroughputTile`, `OrderLine`, `OrderCard`, `ProductRollup`, `LaggedLine`, `OutcomeSection`, `StockoutRow`, `ExceptionRow`, `RiskSection`, `DailyReviewPayload`.

---

### Task 1: Tighten the payload type + api helper

**Files:**
- Modify: `frontend/src/dailyreview/api.ts`

- [ ] **Step 1: Replace the loose stub type with the full mirror**

Rewrite `frontend/src/dailyreview/api.ts` to mirror the backend payload exactly:
```typescript
import { apiGet } from '../api/client'

export type Stage = 'milled' | 'sieved' | 'batch_coded' | 'packed' | 'dispatched'
export interface ThroughputTile { stage: Stage; value: number; unit: 'kg' | 'units'; count: number; countLabel: string; deltaPct: number | null }
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; packedKg: number }
export interface OrderCard { soCode: string; customer: string; dispatchDate: string; bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[] }
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; packedKg: number; openSoCount: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
export type StockoutColor = 'red' | 'amber' | 'green'
export interface StockoutRow { inputId: string; name: string; category: 'grain' | 'repack' | 'additive' | 'packing'; onHand: number; breachDate: string | null; daysToBreach: number | null; leadTimeDays: number; color: StockoutColor; triggerPo: string | null }
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface RiskSection { stockouts: StockoutRow[]; notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]; producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[] }
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  risks: RiskSection
  value?: { currency: string }
}

export function fetchDailyReview(): Promise<DailyReviewPayload> {
  return apiGet<DailyReviewPayload>('/daily-review')
}
```

- [ ] **Step 2: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean (the stub page renders `JSON.stringify` so it still compiles against the new type).

- [ ] **Step 3: Commit**

```bash
git add frontend/src/dailyreview/api.ts
git commit -m "feat: full Daily Review payload type on frontend"
```

---

### Task 2: Theme tokens + theme toggle

**Files:**
- Create: `frontend/src/dailyreview/theme.css`
- Create: `frontend/src/dailyreview/useTheme.ts`
- Modify: `frontend/src/index.css` (import the theme css)

**Interfaces:**
- Produces: CSS custom properties (light `:root[data-dr-theme="light"]` and dark `[data-dr-theme="dark"]`) scoped under a `.dr-root` wrapper; `useTheme()` hook returning `{ theme, toggle }` persisting to `localStorage['dr-theme']` and setting `data-dr-theme` on the `.dr-root` element.

- [ ] **Step 1: Create the token stylesheet**

Create `frontend/src/dailyreview/theme.css` — copy the light + dark token VALUES from `docs/superpowers/daily-review-mockup.html` (`:root` and `body.dark` blocks). Scope them under `.dr-root[data-dr-theme="light"]` and `.dr-root[data-dr-theme="dark"]`. Include the semantic tokens: `--dr-bg, --dr-card, --dr-ink, --dr-muted, --dr-line, --dr-green, --dr-amber, --dr-red, --dr-accent, --dr-millblue (faint), --dr-sievamber (medium), --dr-track, --dr-marker` plus the `*bg` chip tints. Example shape:
```css
.dr-root[data-dr-theme="light"] {
  --dr-bg:#eef0f3; --dr-card:#fff; --dr-ink:#1f2430; --dr-muted:#6b7280; --dr-line:#e4e7ec;
  --dr-green:#16a34a; --dr-amber:#d97706; --dr-red:#dc2626; --dr-accent:#7c4a1e;
  --dr-millblue:#aecbf0; --dr-sievamber:#f5a623; --dr-track:#eef0f2; --dr-marker:#111827;
}
.dr-root[data-dr-theme="dark"] {
  --dr-bg:#0f131b; --dr-card:#191f2b; --dr-ink:#e6eaf1; --dr-muted:#95a0b2; --dr-line:#2b313d;
  --dr-green:#34d17e; --dr-amber:#f4b740; --dr-red:#f4736e; --dr-accent:#cf9455;
  --dr-millblue:#5b7ba3; --dr-sievamber:#d1962f; --dr-track:#272e3b; --dr-marker:#e6eaf1;
}
.dr-root { background: var(--dr-bg); color: var(--dr-ink); min-height: 100%; }
```

- [ ] **Step 2: Import it in `index.css`**

Add to `frontend/src/index.css` (after the existing `@import "tailwindcss";`):
```css
@import "./dailyreview/theme.css";
```

- [ ] **Step 3: Create the theme hook**

Create `frontend/src/dailyreview/useTheme.ts`:
```typescript
import { useState, useCallback } from 'react'

type Theme = 'light' | 'dark'
const KEY = 'dr-theme'

export function useTheme(): { theme: Theme; toggle: () => void } {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(KEY) as Theme) || 'light')
  const toggle = useCallback(() => {
    setTheme((t) => {
      const next: Theme = t === 'light' ? 'dark' : 'light'
      localStorage.setItem(KEY, next)
      return next
    })
  }, [])
  return { theme, toggle }
}
```
(The page applies `data-dr-theme={theme}` on its `.dr-root` wrapper — wired in Task 7.)

- [ ] **Step 4: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/dailyreview/theme.css frontend/src/dailyreview/useTheme.ts frontend/src/index.css
git commit -m "feat: Daily Review theme tokens + light/dark hook"
```

---

### Task 3: Primitives — `StageFillBar` and `RunwayBar`

**Files:**
- Create: `frontend/src/dailyreview/components/StageFillBar.tsx`
- Create: `frontend/src/dailyreview/components/RunwayBar.tsx`

**Interfaces:**
- Produces:
  - `StageFillBar({ targetKg, milledKg, sievedKg, packedKg })` — a horizontal bar in `--dr-track`, showing three segments left→right (Milled faint `--dr-millblue`, Sieved medium `--dr-sievamber`, Packed solid `--dr-green`) sized as the *disjoint* buckets: packed, then sieved−packed, then milled−sieved (clamped ≥0), as % of targetKg; a dark `--dr-marker` line at the right edge (target). Matches the mockup's `.ptrack`/`.pseg` visual.
  - `RunwayBar({ color, daysToBreach, leadTimeDays })` — a track with a colored fill (`--dr-red/amber/green`) whose width ∝ `daysToBreach` (cap at ~14d → 100%; green/no-breach → full width), and a `--dr-marker` tick at the lead-time position. Matches the mockup's `.rtrack`/`.rfill`/`.lead`.

- [ ] **Step 1: Build `StageFillBar`**

Read the mockup's `.ptrack`/`.pseg`/`.ptrack::after` styles and reproduce with Tailwind + inline widths. Create `frontend/src/dailyreview/components/StageFillBar.tsx`:
```tsx
export function StageFillBar({ targetKg, milledKg, sievedKg, packedKg }: { targetKg: number; milledKg: number; sievedKg: number; packedKg: number }) {
  const t = targetKg || 1
  const pack = Math.max(0, Math.min(packedKg, targetKg))
  const siev = Math.max(0, Math.min(sievedKg, targetKg) - pack)
  const mill = Math.max(0, Math.min(milledKg, targetKg) - pack - siev)
  const pct = (v: number) => `${(v / t) * 100}%`
  return (
    <div className="relative flex h-6 overflow-hidden rounded-md" style={{ background: 'var(--dr-track)' }}>
      <div style={{ width: pct(mill), background: 'var(--dr-millblue)' }} />
      <div style={{ width: pct(siev), background: 'var(--dr-sievamber)' }} />
      <div style={{ width: pct(pack), background: 'var(--dr-green)' }} />
      <div className="absolute right-0 top-0 bottom-0 w-[3px] z-10" style={{ background: 'var(--dr-marker)' }} />
    </div>
  )
}
```

- [ ] **Step 2: Build `RunwayBar`**

Create `frontend/src/dailyreview/components/RunwayBar.tsx`:
```tsx
export function RunwayBar({ color, daysToBreach, leadTimeDays }: { color: 'red' | 'amber' | 'green'; daysToBreach: number | null; leadTimeDays: number }) {
  const HORIZON = 14
  const fillPct = daysToBreach == null ? 100 : Math.max(6, Math.min(100, (daysToBreach / HORIZON) * 100))
  const leadPct = Math.min(100, (leadTimeDays / HORIZON) * 100)
  const bg = color === 'red' ? 'var(--dr-red)' : color === 'amber' ? 'var(--dr-amber)' : 'var(--dr-green)'
  return (
    <div className="relative h-5 rounded-md" style={{ background: 'var(--dr-track)' }}>
      <div className="h-full rounded-md" style={{ width: `${fillPct}%`, background: bg }} />
      {daysToBreach != null && (
        <div className="absolute -top-1 -bottom-1 w-[2px]" style={{ left: `${leadPct}%`, background: 'var(--dr-marker)' }} />
      )}
    </div>
  )
}
```

- [ ] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/dailyreview/components/StageFillBar.tsx frontend/src/dailyreview/components/RunwayBar.tsx
git commit -m "feat: Daily Review StageFillBar + RunwayBar primitives"
```

---

### Task 4: Section 1 — Production Progress

**Files:**
- Create: `frontend/src/dailyreview/sections/ProductionProgress.tsx`

**Interfaces:**
- Consumes: `DailyReviewPayload['production']`, `StageFillBar`; lucide `ChevronLeft`/`ChevronRight`.
- Produces: `ProductionProgress({ production }: { production: DailyReviewPayload['production'] })` — the throughput tile strip (5 tiles, kg/units + count + ▲/▼ deltaPct colored green-up/red-down), and the SO carousel: an "All open SOs" chip (product aggregate `allOpenByProduct` → `StageFillBar` per product, worst-first) plus one chip per `orders` card (sorted by dispatchDate), with ◄ ► buttons and ← → keyboard nav switching the active panel; the active SO panel lists its lines with `StageFillBar`. Reproduce the mockup's Zone 1 layout (throughput `.counter` tiles, `.socar` chips, `.prod` rows, stage legend).

- [ ] **Step 1: Build the component**

Read the mockup's Zone 1 (counters, carousel, fill bars, legend) and reproduce. Key behaviors to implement in full:
- **Throughput tiles:** map `production.throughput24h` → tiles; headline `value` + `unit`; sub = `countLabel`; delta row = `deltaPct == null ? '—' : (deltaPct >= 0 ? '▲' : '▼') + Math.abs(deltaPct) + '% vs prev 24h'`, colored `var(--dr-green)` when `>=0` else `var(--dr-red)`.
- **Carousel state + keyboard nav:**
```tsx
import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { DailyReviewPayload } from '../api'
import { StageFillBar } from '../components/StageFillBar'

export function ProductionProgress({ production }: { production: DailyReviewPayload['production'] }) {
  const chips = [{ key: 'all', label: 'All open SOs' }, ...production.orders.map((o) => ({ key: o.soCode, label: o.soCode }))]
  const [idx, setIdx] = useState(0)
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') setIdx((i) => Math.max(0, i - 1))
      if (e.key === 'ArrowRight') setIdx((i) => Math.min(chips.length - 1, i + 1))
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [chips.length])
  const active = chips[Math.min(idx, chips.length - 1)]
  // ... render throughput tiles, chip strip (◄ setIdx-1 / ► setIdx+1), then:
  //  active.key==='all' → production.allOpenByProduct sorted worst-first, each row: name + StageFillBar + "packed/target kg · N%"
  //  else → the matching order card's lines, each row: product + StageFillBar
  // Reproduce mockup layout/classes. Use var(--dr-*) tokens for colors, var(--dr-card) surfaces, var(--dr-line) borders.
  return <section>{/* ... */}</section>
}
```
Fill in the full JSX to match the mockup (tiles grid, chip buttons with active styling `var(--dr-accent)`, fill-bar rows, the stage legend). Show `packedKg/targetKg` as `Math.round(packedKg)` / `Math.round(targetKg)` kg and `Math.round(packedKg/targetKg*100)%`.

- [ ] **Step 2: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/dailyreview/sections/ProductionProgress.tsx
git commit -m "feat: Daily Review Production Progress section"
```

---

### Task 5: Section 2 — Delivery Outcome (Recharts)

**Files:**
- Create: `frontend/src/dailyreview/sections/DeliveryOutcome.tsx`

**Interfaces:**
- Consumes: `OutcomeSection`; Recharts (`PieChart`/`Pie`/`Cell`, `LineChart`/`Line`).
- Produces: `DeliveryOutcome({ outcome }: { outcome: OutcomeSection })` — a donut of `onTimeRate` (green arc = on-time, track = remainder) with the % in the center + `lines.onTime/total` caption; a 7-point sparkline of `sparkline7d`; and the "What lagged" list (each `lagged` row: reason chip red for short/expired / amber for late · `soCode · customer · product` · due date · `gapKg` gap). Reproduce mockup Zone 2.

- [ ] **Step 1: Build with Recharts**

```tsx
import { PieChart, Pie, Cell, LineChart, Line } from 'recharts'
import type { OutcomeSection } from '../api'

export function DeliveryOutcome({ outcome }: { outcome: OutcomeSection }) {
  const rate = outcome.onTimeRate ?? 0
  const donut = [{ v: rate }, { v: 100 - rate }]
  const spark = outcome.sparkline7d.map((v, i) => ({ i, v }))
  return (
    <section>
      {/* donut */}
      <PieChart width={150} height={150}>
        <Pie data={donut} dataKey="v" innerRadius={52} outerRadius={70} startAngle={90} endAngle={-270} stroke="none">
          <Cell fill="var(--dr-green)" />
          <Cell fill="var(--dr-track)" />
        </Pie>
      </PieChart>
      {/* center label: outcome.onTimeRate==null ? '—' : rate+'%'; caption onTime/total */}
      {/* sparkline */}
      <LineChart width={150} height={40} data={spark}>
        <Line type="monotone" dataKey="v" stroke="var(--dr-green)" dot={false} strokeWidth={2} isAnimationActive={false} />
      </LineChart>
      {/* What lagged list from outcome.lagged — reproduce mockup rows */}
    </section>
  )
}
```
Fill in the center-overlay % (absolute-position over the PieChart), the on-time caption, and the lagged list rows to match the mockup (reason chip colors, dueDate formatted, `gapKg` shown). Handle `onTimeRate === null` (no due lines) → show "—" and an empty-state line.

- [ ] **Step 2: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean (Recharts is already a dependency).

- [ ] **Step 3: Commit**

```bash
git add frontend/src/dailyreview/sections/DeliveryOutcome.tsx
git commit -m "feat: Daily Review Delivery Outcome section"
```

---

### Task 6: Section 3 — Risks & Stockouts

**Files:**
- Create: `frontend/src/dailyreview/sections/RisksStockouts.tsx`

**Interfaces:**
- Consumes: `RiskSection`, `RunwayBar`.
- Produces: `RisksStockouts({ risks }: { risks: RiskSection })` — the tabbed runway (tabs: All / Raw grain / Repack / Additives / Packing; each tab filters `risks.stockouts` by category — "All" shows every row already soonest-first; tab shows a count + a red dot if any red in that category), each row = name + `RunwayBar` + "breaches in Nd · lead Md" (or "no breach"); then four count-badged exception-list cards (`notReadySoon`, `overdueBacklog`, `producedNotDispatched`, `shortfallExpiring`) rendering `ExceptionRow` (`soCode · customer · product` + `detail`). Reproduce mockup Zone 3 (tabs, runway rows, exception cards).

- [ ] **Step 1: Build the component**

Category tab map: `{ all: null, grain: 'grain', repack: 'repack', additive: 'additive', packing: 'packing' }`. Local `useState` for the active tab; filter `risks.stockouts` (already soonest-first from the backend) by category; a category has a red dot if any of its rows `color === 'red'`. Render `RunwayBar` per row + the breach/lead text (`daysToBreach == null ? 'no breach in horizon' : \`breaches in ${daysToBreach}d · lead ${leadTimeDays}d\``) and `triggerPo` when present. Then the four exception cards with count badges. Match the mockup's tab styling (active = `var(--dr-accent)` underline) and card layout.

- [ ] **Step 2: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/dailyreview/sections/RisksStockouts.tsx
git commit -m "feat: Daily Review Risks & Stockouts section"
```

---

### Task 7: Assemble `DailyReviewPage` (replace the stub)

**Files:**
- Modify: `frontend/src/dailyreview/DailyReviewPage.tsx`

**Interfaces:**
- Consumes: `fetchDailyReview`, `useTheme`, the three section components.
- Produces: the full page — a `.dr-root` wrapper with `data-dr-theme`, a header (title, date, `analyst@`/units badge, 🌙/☀ theme toggle button calling `useTheme().toggle`), loading + error states, then the three sections in order (Production Progress · Delivery Outcome · Risks & Stockouts). Reproduce the mockup's header + zone order.

- [ ] **Step 1: Rewrite the page**

```tsx
import { useEffect, useState } from 'react'
import { fetchDailyReview, type DailyReviewPayload } from './api'
import { useTheme } from './useTheme'
import { ProductionProgress } from './sections/ProductionProgress'
import { DeliveryOutcome } from './sections/DeliveryOutcome'
import { RisksStockouts } from './sections/RisksStockouts'

export default function DailyReviewPage() {
  const [data, setData] = useState<DailyReviewPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { theme, toggle } = useTheme()
  useEffect(() => {
    let live = true
    fetchDailyReview().then((d) => live && setData(d)).catch((e) => live && setError(String(e)))
    return () => { live = false }
  }, [])
  return (
    <div className="dr-root p-4 md:p-6" data-dr-theme={theme}>
      <header className="flex items-center justify-between rounded-xl px-5 py-3 text-white" style={{ background: 'var(--dr-accent)' }}>
        <div><h1 className="text-lg font-semibold">Daily Review</h1><div className="text-xs opacity-80">{data ? new Date(data.date).toDateString() : ''}</div></div>
        <button onClick={toggle} className="rounded-full px-3 py-1 text-sm" style={{ background: 'rgba(255,255,255,.18)' }}>{theme === 'light' ? '🌙 Dark' : '☀ Light'}</button>
      </header>
      {error && <p className="mt-4 text-sm" style={{ color: 'var(--dr-red)' }}>{error}</p>}
      {!data && !error && <p className="mt-4 text-sm" style={{ color: 'var(--dr-muted)' }}>Loading…</p>}
      {data && (
        <div className="mt-6 space-y-6">
          <ProductionProgress production={data.production} />
          <DeliveryOutcome outcome={data.outcome7d} />
          <RisksStockouts risks={data.risks} />
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 2: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/dailyreview/DailyReviewPage.tsx
git commit -m "feat: assemble Daily Review dashboard page"
```

- [ ] **Step 4: Hand off for browser verification**

The dashboard is code-complete. Tahsin verifies in the browser (`cd ~/code/mflow/backend && npm run dev`, frontend on :5173, open Daily Review) against `docs/superpowers/daily-review-mockup.html` — checking the three sections render, the carousel arrows/keys work, and the light/dark toggle flips cleanly.

---

## Self-Review

- **Spec coverage (§4–§8):** payload type (§7) → Task 1; theme tokens + light-default/dark-toggle (§8) → Tasks 2, 7; stage-fill + runway primitives → Task 3; Production Progress (throughput, carousel, fill) → Task 4; Delivery Outcome (donut, sparkline, lagged) → Task 5; Risks (tabbed runway + exceptions) → Task 6; assembled page + header + role/theme → Task 7.
- **No unit tests by design** — frontend has no harness; every task gates on `tsc --noEmit` + `npm run build`, and the mockup is the visual contract. Final sign-off is Tahsin's browser pass (Task 7 Step 4).
- **Placeholder note:** Tasks 4–6 provide the structural code + behaviors in full and delegate exact Tailwind class values to the committed mockup (`docs/superpowers/daily-review-mockup.html`) — the authoritative visual spec — rather than duplicating 500 lines of markup here. Implementers MUST open the mockup and match it; "match the mockup" is a concrete instruction because the artifact is precise.
- **Type consistency:** all section props are slices of the `DailyReviewPayload` defined in Task 1, mirroring the backend exactly.
