# Milling Plan: History + Yield tabs, column rework, variance alerting

Plan-only doc (no separate design spec — scoped via chat brainstorm 2026-08-14). Implements against
`/plan` (`PlanBoard.tsx`, `routes/plan.ts`, `services/millingDemand.ts`).

## 1. Plan tab — column rework

Current: `Variety | Status | To mill | Milled | Stock | Today's target`
New: `Variety | Status | Demand | Stock | To Mill Total | Today's Target | Milled`

- `Demand` = `c.demandKg` — already computed in `millingDemand.ts`, just not rendered as a column today.
- `Stock` = `c.poolKg`, unchanged.
- `To Mill Total` = `c.proposedKg`, relabeled from "To mill" (distinguishes it from "Today's Target").
- `Today's Target` = existing editable input, unchanged position semantics (still the commit action).
- `Milled` = `c.producedKg`, moves to last position (progress readout after the target it's measured against).
- Applies to both desktop table (`PlanRow`) and mobile card (`CampaignCard`) in `PlanBoard.tsx`. `StockRowView` (mill-to-stock rows) gets the same relabel where applicable.
- No backend change needed — `demandKg` already exists on `Campaign`/`MillableVariety`, just wire it into the row/card render.

## 2. Daily snapshot (new)

New model `MillingDailySnapshot`: `{ orgId, day, variety, demandKg, poolKg }`, unique index `{orgId, day, variety}`.

New cron (mirrors existing digest crons, e.g. `coverageDigest`/`complianceDigest` pattern), runs once at end of IST day (~23:55):
- For each org, for each variety in that day's `millable` universe (same set `computeMillingPlan` already resolves), capture current `demandKg` + `poolKg` and upsert into `MillingDailySnapshot`.
- This is the only way Demand/Stock become available for a past day — `computeStock`/`computeMillingPlan` are live-only. **Snapshots only exist from ship date forward**; days before this ships will show blank Demand/Stock in History (Target/Actual still work for those days since `ProductionPlan` and `SubLot` are already day-keyed).

Same cron run (or a follow-on step) also does the **variance check** (§4).

## 3. History tab (new)

New sub-nav on `/plan`: `Plan | History | Yield`. New backend endpoint `GET /plan/history?range=yesterday|today|7d|30d|custom&from=&to=`.

Range resolution mirrors `resolveRange` pattern already used in `demandDashboard.ts` — reuse if the shape fits, don't reinvent.

**Single day selected** (today, yesterday, or a custom single date):
- Columns: `Variety | Status | Demand | Stock | Target | Actual Milled | Δ%`
- `Demand`/`Stock`: from `MillingDailySnapshot` for that day — EXCEPT if the selected day is *today*, fall back to live `computeMillingPlan` (today's snapshot doesn't exist yet, EOD hasn't run).
- `Target`: `ProductionPlan.findOne({orgId, day}).lines[].targetKg`.
- `Actual Milled`: `SubLot` sum for `{orgId, variety, plannedForDay: day, reversedAt: {$exists:false}}` (same query `progressForLines` in `routes/plan.ts` already does).
- `Status`: derive urgency the same way the live board does, or omit if not meaningful for a closed day — confirm with Tahsin during build if this reads oddly for history (open detail, not blocking).

**Range selected** (Last 7 days / Last 30 days / custom multi-day):
- Columns: `Variety | Status | Target | Actual Milled | Δ%` — Demand, Stock, and To Mill Total are all dropped (state values don't sum/average meaningfully across days; "To Mill Total" is a live/forward-looking number that has no meaning once a day is closed, so it never appears in History regardless of range).
- `Target`/`Actual Milled`: summed per variety across all days in range.

**Δ% + color coding** (both single-day and range):
- `Δ% = (Actual − Target) / Target * 100`, guard `Target === 0`.
- Red text/badge when Actual < Target (shortfall), green when Actual > Target (excess), neutral/gray when within the alert threshold band (§4's threshold, so the visual flag lines up with what actually emails someone).
- `Target`, `Actual Milled`, `Δ%` columns sortable (client-side sort on the already-fetched rows, no new backend param needed).

## 4. Variance alerting (new)

Org setting: `Organization.settings.millingVarianceThresholdPct` (default 10), editable via an Admin page field (find the existing settings form — likely near `weeklyOffDays`/`millingHorizonDays`, follow whatever pattern those use).

In the EOD cron (§2), after Target/Actual are known for the day per variety:
- Flag condition: `abs(actual - target) / target >= thresholdPct/100 AND abs(actual - target) >= 100` (kg floor, fixed — not admin-configurable unless later requested).
- Emit via the existing `emitFlag`/`flagEmail.ts` bridge (new `SystemFlag` type, e.g. `milling_variance`) routed to `plant_manager` + `ops_manager` roles, following the same pattern as other CRITICAL flags in `flagEmail.ts`.
- Email body: variety, target kg, actual kg, Δ%, shortfall vs excess framing.
- Skip targets of 0 (nothing committed that day = nothing to alarm on).

## 5. Yield tab (new)

New backend endpoint `GET /plan/yield?range=...` (same range params as History). Aggregates `SubLot` by `variety` (grain) over the range: `grainUsedKg`, `kg` (flour), `chokerKg` — no new data capture, all three fields already exist per-run.

Per-grain row: `Grain | Grain In | Flour Out | Choker Out | Yield% | Byproduct% | Runs | Avg kg/run` + bps trend arrows on Yield%/Byproduct%.
Aggregate row: same columns summed/recomputed across all grains.

- `Yield% = Σflour / Σgrain` (ratio of totals, NOT mean of daily/per-run ratios — avoids skew from low-volume runs).
- `Byproduct% = Σchoker / Σgrain`.
- `Runs` = count of `SubLot` docs (excluding reversed) for that grain in range.
- `Avg kg/run` = `Σgrain / Runs` (batch size in grain-input terms — flag to Tahsin during build in case flour-output-per-run reads more naturally; trivial to swap).
- **Trend (bps)**: compute the same Yield%/Byproduct% for the immediately preceding period of equal length (e.g. selected range = this week → compare to last week), show `+/- N bps` next to each. If the prior period has zero grain input, show no trend rather than a divide-by-zero artifact.
- Default range: Last 7 days (single-day yield% is noisy for a trend read — flag to Tahsin, cheap to change).
- All numeric columns sortable.

## 6. Production-run correction UI (new — discovered gap, not originally scoped)

Backend correction capability already exists and is fully built (`POST /production/runs/:id/correct` →
`correctProductionRun` in `services/production.ts:191`, role-gated to `RECORD_ROLES = miller, siever,
plant_manager, ops_manager, supervisor`) but has **no frontend entry point** — `ProductionRun.tsx` is
create-only, no list of past entries, no edit/correct action anywhere. This means today a bad entry is
unfixable in the app. Since History/Yield are only as trustworthy as the ability to fix bad entries
feeding them, this ships as part of this same build:

- On `ProductionRun.tsx`, add a list of logged runs with a date picker (not today-only — a bad entry may
  be discovered days later), showing everyone's entries for the selected variety/day (not scoped to the
  logged-in user — any `RECORD_ROLES` member can correct any entry, matching the backend's role-not-user
  gating; lets a supervisor fix a miller's mistake without the original person present).
- Each row gets a "Correct" action opening a form pre-filled with the current `grainUsedKg`/`flourKg`/
  `chokerKg`, submitting to the existing correct endpoint.
- Surface `correction_collision` (409, carries `drawnKg`/`requested`) as a clear message — "packing has
  already drawn {drawnKg}kg from this run — you can only correct flour output to {drawnKg}kg or more,"
  not the raw error code.
- Corrected/reversed rows should visually distinguish from live ones in the list (e.g. struck-through or
  a "corrected → see below" marker) rather than just disappearing, so the list stays an honest audit trail
  rather than looking like silent edits.

## 8. Roles

History + Yield tabs: same read gate as today's Plan tab reads (`PLAN_READ_ROLES` minus... actually same set used for `/plan/demand` — `PLANNER_ROLES = plant_manager, ops_manager, supervisor`). `siever` keeps live-Plan-only access (no History/Yield) per existing `PLAN_READ_ROLES` split. Production-run correction UI uses `RECORD_ROLES` (miller, siever, plant_manager, ops_manager, supervisor), matching the existing backend gate.

## 9. Build order

1. Frontend: production-run correction UI on `ProductionRun.tsx` (date-picker entry list + Correct action, wired to the already-built backend endpoint). Independent of everything else below — ship first since it's the actual bug-fix and doesn't depend on any new backend work.
2. Backend: `MillingDailySnapshot` model + EOD cron (snapshot capture + variance flag/email) + admin threshold setting.
3. Backend: `GET /plan/history`, `GET /plan/yield` endpoints.
4. Frontend: tab shell (`Plan | History | Yield`) on `PlanBoard.tsx` (likely split into 3 components sharing a layout wrapper).
5. Frontend: Plan tab column rework (Demand column added, relabels, Milled repositioned).
6. Frontend: History tab (date filter, single-day vs range column sets, Δ% + color + sort).
7. Frontend: Yield tab (grain-level + aggregate table, bps trend, sort).
8. Verify: targeted backend tests for the new aggregation/variance/correction logic + `npx tsc --noEmit`; `npm run build` on frontend; `verifier-ui` pass for the new tabs + correction flow (plant_manager/ops_manager/siever roles).

## Open minor picks (defaults chosen above, flag during build if wrong)

- History `Status` column semantics for a closed day.
- `Avg kg/run` basis (grain-in vs flour-out).
- Yield tab default range (Last 7 days).
