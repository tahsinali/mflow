# Daily Review Dashboard — Design Spec

- **Date:** 2026-07-12
- **Status:** Draft (awaiting review)
- **Author:** Tahsin + Claude (brainstorm)

## 1. Purpose

A single-page **daily group standup** dashboard for the plant manager and their
reports. It is *read together, once each morning*, projected on a shared screen,
top-to-bottom, as the meeting agenda. It answers three questions:

1. **How did yesterday go?** — did we deliver what was *due*?
2. **Are we ready for what's due next?** — for lines due today & tomorrow, are they
   packed / in production / not started?
3. **How is this week tracking?** — are we on pace to meet the week's commitments?
4. **What will stop us?** — stockouts, at-risk POs, backlog.

Q1 and Q3 are **lagging** (retrospective); Q2 and Q4 are **leading** (the reason the
meeting exists — act today so tomorrow's review looks good).

### What this is NOT

- **Not Watch Tower.** Watch Tower is the live, 45-second-refresh floor monitor
  (constraints, stale tasks). This is the opposite cadence: read once, at start
  of day, a retrospective + short outlook. Keep the boundary sharp; do not
  duplicate Watch Tower content.
- **Not a BI explorer.** The original ask (daily/weekly/monthly/this-month/
  last-month/custom + arbitrary period-over-period comparison) is a *browse*
  tool. This is a *fixed report*, same shape every morning. Arbitrary ranges and
  period-over-period comparison are **explicitly deferred** to a later "Trends"
  surface (see §10). This dashboard gets a 7-day sparkline for context instead.
- **Not task-completion tracking.** Today's `PoProgressPage` task-% ("done tasks
  / total tasks") answers "how busy is the floor," not "did we deliver." Task-%
  is **demoted to a drill-down** — it only matters *where* in the 28-task flow a
  PO is stuck, once that PO is already flagged as behind.

## 2. Audience, Access & Money Gating

- **Meeting login:** `analyst@millstory.in` (renamed from `analytics@millstory.in`).
- **New role `analyst`.** Assigned to the meeting account and to select users
  (e.g. the operations manager). Non-privileged w.r.t. money.
- **Page access:** roles `analyst`, `plant_manager`, `ops_manager`.
- **Money (₹) gating — plant_manager ONLY on this dashboard.** The dashboard is
  **units-led**; ₹ is *never* rendered for `analyst`/`ops_manager`. Enforced
  **server-side**: the endpoint omits all value fields from the payload unless the
  caller `hasRole('plant_manager')`. ₹ never reaches the browser for non-managers,
  so the projected meeting screen (driven by `analyst@`) shows no ₹.
  - Note: `ops_manager` currently sees ₹ on the *existing* FG value report
    (`VALUE_ROLES = ['plant_manager','ops_manager']` in
    `backend/src/routes/finishedGoods.ts`). We **do not change** that here — the
    broad money-visibility sweep is a separate future effort. This dashboard uses
    its **own** gate constant `DAILY_REVIEW_VALUE_ROLES = ['plant_manager']`.

### Why units-led (the mixed-basket problem)

Across a mixed basket of SKUs, **₹ is the only truly summable common denominator**
— and it's gated to the plant manager. kg is misleading (kg of different products
aren't comparable in value); summed "units" are also misleading (a 500g pouch and
a 1kg jar both count as "1 unit"). Therefore the honest units-led headline is a
**rate (percentage)**, which *is* comparable across any basket. Absolute volumes
appear as secondary context and in per-product breakdowns, never as the single
top-line.

## 3. The North-Star Metric: On-Time Fulfillment Rate

**Definition (locked):**

- **Grain = PO line.** One SKU on one PO = one promise. A 4-line PO with 3 lines
  shipped contributes 75%, not pass/fail. (Clients accept partial POs, so per-line
  is the honest measure; per-order would discard delivered value.)
- **Anchor = `dispatchTargetDate`** (the promised ship date), *not* when goods
  happened to ship. The question is "did what was *due* go out?"
- **On-time rule (binary):** a line is fulfilled-on-time if
  `cumulative dispatchedUnits ≥ ordered qty` **by end of its target IST day.** A
  half-shipped promise is a broken promise; partial fill-% is shown in the detail
  row but does not earn partial credit in the rate.
- **Weighting:** headline weighted by **line count** (each promise equal). A
  **kg-weighted toggle** is available (big orders move the needle more). The
  ₹-weighted version is the plant-manager-only twin of the same number.

**Formulas:**

```
Cohort(period)   = PO lines whose dispatchTargetDate ∈ period (IST days)
onTime(line)     = ( Σ dispatchedUnits for line's job(s), across challans whose
                     Challan.dispatchedAt ≤ endOfIstDay(line.dispatchTargetDate) )
                   ≥ line.qty
rate(period)     = count(lines in Cohort where onTime) / count(Cohort)      [count-weighted]
rate_kg(period)  = Σ kg(onTime lines) / Σ kg(Cohort lines)                  [kg-weighted]
kg(line)         = line.qty × packSizeGrams / 1000
```

- **Yesterday** cohort = the single prior IST day.
- **Week-to-date** cohort = `[startOfIstWeek(Mon) .. today]`.
- Line → job → challan mapping: `PoDraft.createdJobIds` → `ProductionJob`
  (`sourceAllocations` maps units back to member POs) → `Challan.lines[]`
  (`jobId`, `dispatchedUnits`, and challan-level `dispatchedAt`).

## 4. Layout — Four Zones (top-to-bottom = agenda)

### Zone 1 — Yesterday (lag)
- **Donut/gauge:** on-time fulfillment rate % (the one legitimate pie — 2 slices,
  room-readable). count-weighted, with kg toggle.
- **7-day sparkline** of the rate beside the donut (context; replaces the deferred
  period-over-period comparison).
- **Horizontal bars, one per product**, on-time % (or shipped-vs-ordered), **sorted
  worst-first** — the mixed basket shown honestly.
- **Misses list:** lines due yesterday not fully shipped, each carrying its **stuck
  stage/owner** (from the job's current task/stage) so it becomes a follow-up, plus
  fill-% and shortfall.

### Zone 2 — Due Next: readiness for today & tomorrow (get-ahead view)
The most actionable forward panel: for every line **due to dispatch today and
tomorrow**, are we *ready*? This is where the room decides what to push today so
tomorrow ships. **Readiness classification** per line, straight from the job's state
(no time-to-complete forecast needed for v1):

- **Ready to ship** — `packedUnits ≥ targetUnits` (packed, awaiting dispatch) → green
- **In production** — job `in_progress`/`qc_hold`, not yet fully packed → amber
- **Not started** — job `pending`, no tasks advanced → red (highest risk)
- **Short-packed** — job done but `packedUnits < targetUnits` (shortfall, needs
  remainder) → red
- **Already shipped** — dispatched early → done/green

**Visual:** one **stacked readiness bar per day** (Today, Tomorrow) —
Ready │ In production │ Not started │ Short — plus a **drill list** per PO/line
sorted worst-first (Not started → In production → Ready). Horizon default = **today +
tomorrow**; the next 1–2 days peek below.

**No double-count with Zone 4:** Due Next is the *complete* readiness picture for the
imminent horizon (including the reassuring greens); Zone 4's at-risk list is the
*exception* set for the *later* open book (due later this week, already clearly
behind). Near-horizon lines live here; later-horizon risks live there.

### Zone 3 — This Week (outlook)
- **Week-to-date fulfillment rate** (same formula, Mon→today).
- **Stacked pace bar:** the week's committed volume split into
  `shipped │ remaining │ at-risk`, against **days left** — the "will we make it"
  read.
- **Per-day vertical bars** for the rest of the week: due volume by day, so the room
  sees where the crunch lands.

### Zone 4 — Risks & Stockouts (lead — the action zone)
- **Input stockout forecast (new engine, §5):** **runway bars** — horizontal
  days-to-breach per input, colored by lead time (red/amber/green), **sorted
  soonest-first**. One line per at-risk input: *"Sharbati wheat — short for orders
  due Thu (breaches in 4d, lead time 6d)."*
- **POs at risk of missing dispatch date** — due *later this week* (beyond
  tomorrow) yet already clearly behind. (Today/tomorrow readiness is Zone 2.)
- **Overdue backlog** — lines already past `dispatchTargetDate`, still unshipped
  (the chronic-miss list a "due yesterday" cohort would hide).
- **Produced-not-dispatched** — packed, stuck in FG, ageing.
- **Shortfall / expiring** — short-packed lines awaiting remainder; POs about to
  lapse (`poExpiryDate` near).

Action items (risks/backlog/produced-not-dispatched) are **count-badged lists** you
read and route — not charts.

## 5. Stockout Engine — Time-Phased MRP-Lite

**Principle: no fixed horizon.** Predict against **all open, non-expired POs**.
Lay their input draw on a date axis, run a **running balance** per input, and report
the **first date the balance crosses the safety floor** — the *breach date*. Expiry
naturally bounds the horizon (open POs rarely extend beyond a couple weeks because
they expire), so nothing needs re-tuning when Blinkit Gourmet moves to twice-monthly
POs. The 7/14-day framing is only a **default display zoom**, never a calc cutoff.

**Committed-demand is the primary signal**; trailing run-rate is a **drill-down
canary** (if actual burn ≫ committed draw, stock is being consumed without being
booked — also a data-quality flag; see §9).

### Requirements explosion

For each open PO line (`status ∈ {review, created}`, `poExpiryDate > now`):

```
remainingUnits = max(0, line.qty − alreadyPacked(line))     // only unproduced units draw inputs
finishedKg     = remainingUnits × packSizeGrams / 1000
drawDate       = line.dispatchTargetDate                    // v1 simplification (see below)
```

Per-input draw from the finished SKU's recipe:

- **Grain** (milled / blend `kind:'grain'`): `grainKg = finishedKg / yieldPct`,
  split across `grainRecipe[]` / `blendRecipe[kind:'grain']` by `fraction`.
- **Repack / additive** (`blendRecipe[kind:'repack'|'additive']`):
  `materialKg = finishedKg × fraction` (no yield applied).
- **Intermediate** (`kind:'intermediate'`): recurse into that product's recipe.
- **Packing materials:** from `MaterialBom` for the SKU —
  `qtyDraw = remainingUnits × MaterialBom.lines[].qty` per material.

### Running balance & breach

```
onHand(input)    = Σ ledger.delta         // RawMaterialLedger (grain/repack/additive)
                                           // or MaterialLedger (packing materials)
floor(input)     = redThreshold ?? 0       // safety floor; breach = crossing this, not literal zero
timeline(input)  = draws sorted by drawDate
balance(t)       = onHand − Σ draw(≤ t)
breachDate       = first drawDate where balance < floor   (or null = never breaches)
```

### Lead-time coloring (urgency)

Every material carries `leadTimeDays` (`RawMaterial.leadTimeDays`,
`PackingMaterial.leadTimeDays`). Urgency = can we still reorder in time?

```
daysToBreach = breachDate − today
RED    : breachDate ≠ null AND daysToBreach ≤ leadTimeDays   // too late to reorder — will stall
AMBER  : breachDate ≠ null AND daysToBreach >  leadTimeDays   // still time to act
GREEN  : breachDate = null                                    // never breaches across all open POs
```

### v1 simplifications (documented, not hidden)

- Draw is bucketed at `dispatchTargetDate`. True consumption is earlier (at
  production time). This is *optimistic*; a production-lead offset is a future
  refinement.
- On-hand only; **in-transit replenishment** (open `MaterialPO` / grain receipts)
  is ignored — *conservative* (shows worse than reality). Netting incoming supply
  is a future refinement.
- Breach floor = `redThreshold` (fallback 0). Amber/par thresholds can refine the
  band later.

## 6. API

**`GET /api/daily-review?date=YYYY-MM-DD`** (default: today, IST). Single endpoint
returns all three zones.

- **Access gate:** `hasRole(analyst) || hasRole(plant_manager) || hasRole(ops_manager)`.
- **Money gate:** value fields (`*Value`, ₹) included **only if**
  `hasRole('plant_manager')` (`DAILY_REVIEW_VALUE_ROLES = ['plant_manager']`).
  Non-managers get a payload with those keys omitted entirely.
- Reuse `startOfIstDay` from `backend/src/services/fgValueReport.ts`; add a
  `startOfIstWeek` helper (Mon boundary) alongside it.
- Response shape (sketch):

```
{
  date,
  yesterday: { rate, rateKg, sparkline7d[], perProduct[], misses[] },
  dueNext:   { horizon, byDay:[ { date, ready, inProduction, notStarted,
                                  short, alreadyShipped, lines[] } ] },
  week:      { rateToDate, pace:{ shipped, remaining, atRisk, daysLeft }, byDay[] },
  risks: {
    stockouts[]:            { inputId, name, category, onHand, breachDate,
                              daysToBreach, leadTimeDays, color, triggerPo },
    posAtRisk[], overdueBacklog[], producedNotDispatched[], shortfall[], expiring[]
    // posAtRisk = later-horizon (beyond tomorrow) lines already behind;
    // today/tomorrow readiness lives in dueNext, not here
  }
  // *Value fields present only for plant_manager
}
```

Backend service: `backend/src/services/dailyReview.ts` (composition of the metric,
week, and stockout-projection functions). Route: `backend/src/routes/dailyReview.ts`.

## 7. Frontend

- New page `frontend/src/dailyreview/DailyReviewPage.tsx`, route + nav entry gated
  to `analyst` / `plant_manager` / `ops_manager`.
- **Charts:** bars for comparisons, one donut for the headline rate, runway bars for
  stockout, sparkline for trend. **No multi-slice pies** (unreadable on a projector;
  sorted horizontal bars convey the same and put the worst offender on top). Reuse
  the app's existing charting approach if one exists; otherwise pick a lightweight
  lib in the plan phase.
- Client does **no** money filtering — it simply renders whatever fields the payload
  contains (₹ absent for non-managers).

## 8. Data-Model Reference (verified 2026-07-12)

| Concern | File · field |
| --- | --- |
| Roles enum | `backend/src/services/roles.ts` `ROLES` + `ROLE_PRIORITY`; `models/User.ts` `roles:[String]` enum; `frontend/src/auth/AuthContext.tsx` `Role` |
| Role check | `backend/src/middleware/auth.ts` `hasRole(res, role)` |
| Existing money gate | `backend/src/routes/finishedGoods.ts` `VALUE_ROLES` (untouched) |
| Lead times | `models/RawMaterial.ts` `leadTimeDays`; `models/PackingMaterial.ts` `leadTimeDays` |
| Stock thresholds | `RawMaterial`/`PackingMaterial` `parLevel`, `amberThreshold`, `redThreshold`; `ProductConfig.minStockKg` |
| Grain/repack/additive on-hand | `models/RawMaterialLedger.ts` Σ`delta` (category `grain`/`other`/`additive` on `RawMaterial`); lots in `models/GrainLot.ts` |
| Packing on-hand | `models/MaterialLedger.ts` Σ`delta`; `models/PackingMaterial.ts` `unit` (default `pieces`) |
| Recipe (grain draw) | `models/ProductConfig.ts` `yieldPct`, `grainRecipe[]`, `blendRecipe[{kind,ref,fraction}]` |
| Packing draw | `models/MaterialBom.ts` `lines[{materialId, qty}]` per `productSku` |
| Open POs / expiry | `models/PoDraft.ts` `status`(`review`/`created` = open), `dispatchTargetDate`, `poExpiryDate`, per-line `qty` |
| Dispatch / fulfillment | `models/Challan.ts` `lines[{jobId, dispatchedUnits}]`, `dispatchedAt` |
| IST helper | `backend/src/services/fgValueReport.ts` `startOfIstDay` (add `startOfIstWeek`) |

## 9. Risks & Dependencies

- **Prediction accuracy = stock-deduction accuracy.** The stockout engine is only
  as good as on-hand ledgers and BOM correctness. Known past gaps (milling not
  deducting grain — see `mflow_grain_mapping_consumption`) mean the first week's
  numbers may read "wrong" until deductions are clean. The dashboard *exposes*
  these gaps rather than hiding them — the run-rate-vs-committed-draw canary is the
  built-in tell.
- **`packSizeGrams` / SKU pack size** must be resolvable per line for kg
  conversion — confirm the source (job vs ClientSkuMapping) during the plan.
- **MaterialBom coverage** — SKUs missing a BOM won't project packing-material draw;
  the plan should surface uncovered SKUs rather than silently drop them.

## 10. Out of Scope / Deferred

- Period-over-period comparison and arbitrary date ranges (daily/weekly/monthly/
  this-vs-last) → future **Trends** surface.
- Replenishment *planning* (order quantities, vendors, PO generation) → separate
  procurement tool. This dashboard only *alerts*.
- Finished-goods stockout (make-to-stock) — out of scope; inputs only.
- In-transit supply netting, production-lead offset (see §5 simplifications).
- Broad app-wide money-visibility sweep (tightening `ops_manager` ₹ access) →
  separate effort.

## 11. Setup / Migration Steps

1. Add `analyst` to `ROLES`, `ROLE_PRIORITY`, `User` enum, and frontend `Role` type.
2. **Prod (run separately, org-scoped):** rename account
   `analytics@millstory.in` → `analyst@millstory.in`; assign `analyst` role to it
   and to the operations manager's account. Scope by `orgId` (prod `mflow` DB holds
   two orgs — `millstory-bangalore` live, `millstory-demo`).
3. Add nav entry + route gated to `analyst`/`plant_manager`/`ops_manager`.
