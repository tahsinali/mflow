# Daily Review Dashboard — Design Spec

- **Date:** 2026-07-12
- **Status:** Draft (awaiting review)
- **Author:** Tahsin + Claude (brainstorm)
- **Prototype:** hand-rolled HTML mockup (light + dark) produced during brainstorm;
  structure is authoritative, styling is indicative. Explanatory captions in the
  mockup are prototype aids — in production they become tooltips or are dropped.

## 1. Purpose

A single-page **daily group standup** dashboard for the plant manager and their
reports. Read together, once each morning, projected on a shared screen, top-to-bottom
as the meeting agenda. It tells one story in three acts — **Produce → Deliver →
Protect**:

1. **Production Progress** — *are we producing on schedule?* (the daily heartbeat)
2. **Delivery Outcome** — *did we keep our delivery promises?* (lagging scorecard)
3. **Risks & Stockouts** — *what will stop us next?* (forward risk)

Section 1 is **leading/operational** (what's happening now, what to push today).
Section 2 is **lagging** (how we did). Section 3 is **forward** (what to fix today so
tomorrow's review looks good).

### What this is NOT
- **Not Watch Tower** — that's the live 45-second floor monitor. This is a
  read-once, start-of-day retrospective + short outlook. Don't duplicate it.
- **Not a BI explorer** — arbitrary date ranges and period-over-period comparison are
  deferred to a future **Trends** surface (§10). Sparklines give trend context here.
- **Not task-% tracking** — `PoProgressPage`'s "done tasks / total" is demoted to a
  drill-down; it only matters *where* a flagged order is stuck.

## 2. Audience, Access & Money Gating

- **Meeting login:** `analyst@millstory.in` (renamed from `analytics@millstory.in`).
- **New role `analyst`** — assigned to the meeting account and to select users (e.g.
  the operations manager). Money-blind.
- **Page access:** `analyst`, `plant_manager`, `ops_manager`.
- **Money (₹) gating — `plant_manager` ONLY on this dashboard.** Units-led; ₹ is never
  rendered for `analyst`/`ops_manager`. Enforced **server-side** — the endpoint omits
  all value fields unless the caller `hasRole('plant_manager')`, so ₹ never reaches the
  projected screen (driven by `analyst@`). Uses its own gate
  `DAILY_REVIEW_VALUE_ROLES = ['plant_manager']`; the legacy
  `VALUE_ROLES = ['plant_manager','ops_manager']` on the FG value report is **left
  untouched** (the broad money-visibility sweep is a separate future effort). See
  memory `mflow_rupee_visibility_gating`.

### Why units-led (mixed-basket rule)
Across a mixed SKU basket, **₹ is the only truly summable common denominator** — and
it's gated to the PM. So the honest cross-product headline is a **rate/percentage**
(comparable across any basket). Absolute quantities appear only where they're
single-product (a per-product/per-line kg bar) or single-station (batch-code piece
count). Never a summed cross-product unit count as a headline.

## 3. Cross-Cutting Rules (apply everywhere)

1. **Cumulative-from-PO-open.** Anything measured *against an order* (fill, shipped,
   on-time) counts **cumulatively from the PO's open date**. A calendar window only
   bounds the **cohort of orders** (by dispatch date) — never the *counting window*
   for progress against them. (A PO opened last week, part-shipped last week, due this
   week must show those earlier shipments.)
2. **Window semantics by metric type:**
   - *Recent activity* (throughput) → **rolling window ending at view-time** (last
     24 h), never a calendar-day (empty in the morning).
   - *Reliability* (on-time) → **rolling last 7 days** cohort by dispatch date.
   - *Progress* (fill) → **cumulative**, no window.
3. **Units of measure:** flour stages in **kg**; batch-coding in **pieces/units**
   (labels + pouches); cross-product headlines as **%**. ₹ only for `plant_manager`.

## 4. Section 1 — Production Progress (primary)

### 4a. Throughput strip — rolling last 24 h
Tiles for each pipeline milestone, headline value + secondary count + **Δ vs previous
24 h** (▲/▼ %, green up / red down):

| Milled (kg) | Sieved (kg) | **Batch-coded (units)** | Packed (kg) | Dispatched (kg) |
|---|---|---|---|---|
| N runs · across orders | N runs · across orders | labels + pouches | N packing tasks | N shipments |

- **kg for flour stages; units for batch-coded** (labels + pouches summed — it's a
  per-piece station, the one intentional non-kg tile). Label the unit explicitly.
- **Δ caveat:** for throughput, *down isn't automatically bad* (may reflect less
  demand). Colour is a velocity pulse, not a verdict — switch to neutral grey if it
  ever misleads.
- "across orders" note reflects attribution: **mill/sieve runs are batches serving
  multiple POs**; packing/coding are per-PO/per-line.

### 4b. Sales-order carousel
A time-ordered strip of orders **by dispatch date: past 7 days → today → next 7 days**.

- **Past** entries (closed/expired) show *outcomes* — for reviewing what happened.
- **Today/future** entries show *production fill* toward dispatch.
- **"All open SOs"** (default) = product aggregate across all open orders (not in the
  timeline — open orders only, since closed/expired have no remaining production).
- **Navigation:** ◄ ► buttons **and** keyboard ← →, moving focus one order at a time
  and scrolling it into view. Today's order is visually highlighted.
- **SO short-code scheme (display layer):** *customer initials + month-letter +
  dispatch-day* — e.g. **MOG14** = Moksh · July (G) · 14th. Derived for display from
  `PoDraft` (which has a long/opaque `poNumber`); not stored.

### 4c. Fill bars (the core visual)
Per **product** (in "All") or per **line** (in an SO view). A stacked progress bar
toward the order's target, in **kg**:

- **Stage order left→right: Milled → Sieved → Packed** (matches the physical line;
  packed is the leading edge pushing toward the target on the right).
- **Nested semantics:** milled ⊇ sieved ⊇ packed. The visible segments are the *gaps
  between stages* (disjoint "furthest-stage" buckets): milled-not-sieved,
  sieved-not-packed, packed; remainder = not-yet-milled.
- **Shading (Option B — privilege "done"):** packed = **solid** (green), sieved =
  **medium** (amber), milled = **faint** (blue). So the eye reads *solid = shippable*;
  a fully-milled-but-unpacked order shows a faint-blue full bar with **no** green —
  clearly "nothing done." The bar can't look complete unless it *is*.
- **Target marker** = fixed line at the **right edge**; the solid-green (packed) fill
  only touches it at **100% packed**.
- **Worked example** (3,600 kg order; 2,000 milled / 1,500 sieved / 800 packed →
  faint 14% · amber 19% · green 22% · empty 44%; label "800 / 3,600 kg packed · 22%").
- **Sort:** worst-first (least packed on top).
- **Drill-down:** click a product → its per-SO breakdown (and an SO view shows that
  order's line items). Task-completion % is a further drill only when an order is
  flagged behind.

## 5. Section 2 — Delivery Outcome · last 7 days (lagging scorecard)

Purely backward-looking — *did promised orders ship on time?* No forward/"at-risk"
content (that was a category error; it lives in §6).

- **On-time donut** — % of order-**lines** due in the **rolling last 7 days** that were
  **fully shipped by their dispatch date** (binary per line; cumulative shipments count
  — §3.1). Count-weighted with a **Count/kg toggle**. Plus a **7-day sparkline**.
- **"What lagged" list** — the specific missed lines: SO code · customer · product ·
  due date · **reason** (late / short / expired) · gap. Shows N of M · "+ more".
- The by-product "where we slipped" aggregate view was **cut** (confusing; the line
  list is what the room wants).
- This is the **lightest** section — a glanceable scorecard, not a full-height zone.

## 6. Section 3 — Risks & Stockouts (forward)

### 6a. Input runway — stockout forecast (the new engine)
**Runway bars**: days-to-breach per input, coloured by lead time. **Tabbed by material
type** (long list): **All** (default; cross-category, soonest-first) · **Raw grain** ·
**Repack** · **Additives** · **Packing**. Tabs carry a **count** and a **red dot** when
that category holds a red item. Tabs map to `RawMaterial.category`
(`grain`/`additive`/`other`) + `PackingMaterial`.

**Time-phased MRP-lite (no fixed horizon):**
- Predict against **all open, non-expired POs** (`status ∈ {review,created}`,
  `poExpiryDate > now`). Expiry naturally bounds the horizon — no re-tuning when
  Blinkit moves to twice-monthly POs. 7/14-day framing is only a default display zoom.
- **Requirements explosion** per open line (`remainingUnits = ordered − packed`;
  `finishedKg = remainingUnits × packSizeGrams/1000`; draw dated at
  `dispatchTargetDate`):
  - Grain: `finishedKg / yieldPct`, split by `grainRecipe[]` / `blendRecipe[grain]`.
  - Repack/additive: `finishedKg × fraction` (no yield).
  - Intermediate: recurse.
  - Packing: `remainingUnits × MaterialBom.lines[].qty`.
- **Running balance & breach:** `onHand = Σ ledger.delta`; `floor = redThreshold ?? 0`;
  breach = first draw-date where balance < floor (else "never").
- **Lead-time colouring:** `daysToBreach = breachDate − today`; **RED** if
  `≤ leadTimeDays` (can't reorder in time), **AMBER** if `> leadTimeDays`, **GREEN** if
  never. Sorted soonest-first.
- **Committed-demand primary; trailing run-rate is a drill-down canary** (if actual
  burn ≫ committed draw → stock consumed without being booked; also a data-quality
  tell — see §9).
- **v1 simplifications (documented, not hidden):** draw bucketed at dispatch date
  (optimistic; true consumption is earlier); on-hand only, in-transit `MaterialPO`
  ignored (conservative); breach floor = `redThreshold`.

### 6b. Exception lists (count-badged)
- **Not ready — due soon** — imminent lines (incl. today/tomorrow) not started or
  short-packed. *(Absorbs what was a separate "Due Next" zone; today/tomorrow
  readiness is covered by the carousel's fill bars + this list.)*
- **Overdue backlog** — past dispatch date, still unshipped.
- **Produced, not dispatched** — packed, ageing in FG.
- **Shortfall / expiring** — short-packed awaiting remainder; POs about to lapse.

## 7. API

**`GET /api/daily-review?date=YYYY-MM-DD`** (default today, IST) — one endpoint, all
three sections.

- **Access gate:** `hasRole(analyst|plant_manager|ops_manager)`.
- **Money gate:** value fields present only if `hasRole('plant_manager')`
  (`DAILY_REVIEW_VALUE_ROLES = ['plant_manager']`).
- Reuse `startOfIstDay` (`services/fgValueReport.ts`); add `startOfIstWeek` and a
  rolling `sinceHoursIst(24)` / `sinceDaysIst(7)` helper.
- Sketch:
```
{
  date,
  production: {
    throughput24h: [ { stage, kg|units, count, unit, deltaPct } ],   // milled/sieved/coded/packed/dispatched
    orders: [ { soCode, customer, dispatchDate, bucket:past|today|future, status,
                lines:[ { product, targetKg, milledKg, sievedKg, packedKg } ] } ],
    allOpenByProduct: [ { product, targetKg, milledKg, sievedKg, packedKg, openSoCount } ]
  },
  outcome7d: { onTimeRate, onTimeRateKg, lines:{onTime,total}, sparkline7d[],
               lagged:[ { soCode, customer, product, dueDate, reason, gapKg } ] },
  risks: {
    stockouts:[ { inputId, name, category, onHand, breachDate, daysToBreach,
                  leadTimeDays, color, triggerPo } ],   // color = red|amber|green
    notReadySoon[], overdueBacklog[], producedNotDispatched[], shortfallExpiring[]
  }
  // *Value fields present only for plant_manager
}
```
- Service `services/dailyReview.ts`; route `routes/dailyReview.ts`.

## 8. Frontend & UI

**Stack (already in the repo — reuse, add nothing):** React 19 · Tailwind v4 ·
Radix + `tailwind-merge` (shadcn/ui pattern) · **Recharts** · lucide-react · React
Router 7.

| Element | Build with |
|---|---|
| Cards / section shells | shadcn/ui `Card` |
| Runway tabs, Count/kg toggle | shadcn/ui `Tabs`, `ToggleGroup` |
| Status chips, count badges | shadcn/ui `Badge` |
| SO carousel + arrows, tooltips | `ScrollArea` + `Button` + `Tooltip`; lucide chevrons; keyboard ← → |
| On-time **donut**, **sparkline**, throughput/day **bars** | **Recharts** |
| Stage-fill bars, runway bars | **hand-rolled Tailwind divs** (proportional/stacked — Recharts is overkill) |
| Icons, ▲▼ deltas | lucide-react |

- **Page:** `frontend/src/dailyreview/DailyReviewPage.tsx`; nav + route gated to
  `analyst`/`plant_manager`/`ops_manager`. Client does **no** money filtering — renders
  whatever the payload contains.
- **Theming:** semantic CSS-variable **design tokens** (Tailwind v4 `@theme`) —
  `--stage-milled/sieved/packed`, `--status-red/amber/green`, `--accent` (wheat),
  surface/track/marker. **Light default; dark is a user toggle** (a "projector mode"
  for bright rooms) — theme swap is just a token-set change. Persist choice per user.

## 9. Risks & Dependencies

- **Prediction accuracy = stock-deduction accuracy.** The stockout engine is only as
  good as on-hand ledgers + BOM correctness; known past gaps (milling not deducting
  grain — `mflow_grain_mapping_consumption`) mean early numbers may read "wrong" until
  deductions are clean. The run-rate-vs-committed canary is the built-in tell.
- **`packSizeGrams` per line** must be resolvable for kg conversion — confirm source
  (job vs `ClientSkuMapping`) in the plan.
- **`MaterialBom` coverage** — SKUs without a BOM won't project packing-material draw;
  surface uncovered SKUs rather than silently dropping them.
- **Batch-coded throughput source** — confirm where coded-label/coded-pouch counts
  live (batch-code task completions vs a ledger) in the plan.

## 10. Persistence

- **MVP = runtime.** Nearly everything is a projection of already-persisted,
  timestamped data (jobs, tasks, ledgers, challans, POs). Past closed/expired order
  outcomes read from **`PoCloseout`** (already frozen). No new storage.
- **Phase 2 = nightly per-SO-line snapshot** (target + milled/sieved/packed/dispatched,
  written by a Cloud Scheduler sweep). Needed only for (a) true day-by-day trajectories
  and (b) correctness against target edits / expiry / hard-deletes, and as the Trends
  substrate. Not required for MVP.

## 11. Out of Scope / Deferred

- Period-over-period comparison & arbitrary ranges → **Trends** surface.
- Nightly snapshot (phase 2); replenishment *planning* (order qty/vendors); finished-
  goods stockout; in-transit supply netting; production-lead offset.
- By-product "where we slipped" view (cut); separate "Due Next" zone (merged into §6b).
- Broad app-wide ₹-visibility sweep (tightening `ops_manager`).

## 12. Data-Model Reference (verified 2026-07-12)

| Concern | File · field |
| --- | --- |
| Roles | `services/roles.ts` `ROLES`+`ROLE_PRIORITY`; `models/User.ts` `roles[]`; `frontend/src/auth/AuthContext.tsx` `Role` |
| Role check | `middleware/auth.ts` `hasRole(res, role)` |
| Existing money gate (untouched) | `routes/finishedGoods.ts` `VALUE_ROLES` |
| Lead times | `models/RawMaterial.ts` `leadTimeDays`; `models/PackingMaterial.ts` `leadTimeDays` |
| Stock floors | `RawMaterial`/`PackingMaterial` `parLevel`,`amberThreshold`,`redThreshold`; `ProductConfig.minStockKg` |
| Grain/repack/additive on-hand | `models/RawMaterialLedger.ts` Σ`delta` (category `grain`/`other`/`additive`); lots `models/GrainLot.ts` |
| Packing on-hand | `models/MaterialLedger.ts` Σ`delta`; `models/PackingMaterial.ts` `unit` |
| Recipe (grain draw) | `models/ProductConfig.ts` `yieldPct`,`grainRecipe[]`,`blendRecipe[{kind,ref,fraction}]` |
| Packing draw | `models/MaterialBom.ts` `lines[{materialId,qty}]` per `productSku` |
| Open POs / expiry | `models/PoDraft.ts` `status`(`review`/`created`=open),`dispatchTargetDate`,`poExpiryDate`, per-line `qty`, `poNumber` |
| Dispatch / fulfilment | `models/Challan.ts` `lines[{jobId,dispatchedUnits,dispatchedWeightKg}]`,`dispatchedAt` |
| Production progress | `models/ProductionJob.ts` `targetUnits`,`packedUnits`,`shortfallUnits`,`dispatchState`; `models/Task.ts` `completedAt`,`volume`,`unitBasis` |
| Closed-order outcomes | `models/PoCloseout.ts` `orderedUnits`,`dispatchedUnits`,`dispatchGap`,`closeReason` |
| IST helper | `services/fgValueReport.ts` `startOfIstDay` (add `startOfIstWeek`, rolling helpers) |

## 13. Setup / Migration

1. Add `analyst` to `ROLES`, `ROLE_PRIORITY`, `User` enum, frontend `Role`.
2. **Prod (run separately, org-scoped):** rename `analytics@millstory.in` →
   `analyst@millstory.in`; assign `analyst` to it and the operations manager. Scope by
   `orgId` (prod `mflow` DB holds `millstory-bangalore` live + `millstory-demo`).
3. Nav entry + route gated to `analyst`/`plant_manager`/`ops_manager`.
