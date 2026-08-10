# Milling Planner — Design Spec

**Date:** 2026-08-10
**Status:** Approved design → ready for build plan
**Branch:** `feat/plan-driven-milling`

## Context

The Milling Planner (`/plan`, "Milling Planner") today is a manual board: the manager types `[variety, targetKg]` for the day with no connection to demand. Progress is derived live from `SubLot`, but the *target* is a guess.

This spec makes the plan **demand-driven and live**: it proposes how much of each variety to mill, computed from open sales orders and netted against flour already produced, accurate at any moment the manager looks at it. It optimizes for the mill's real constraint — **minimizing machine changeovers** — by proposing compact per-variety *campaigns* rather than a level daily spread, bounded by a short milling horizon so we don't mill too far ahead.

The manager reviews/edits the proposals, shares the result to the miller each morning (screenshot / WhatsApp text), and the miller records actual production on **Milling Production** (`/production/run`), which burns the plan down live.

## Scope — three pieces, all v1

1. **Milling Planner** (`/plan`) — NEW live demand-driven board (this spec's focus).
2. **Share to miller** — NEW action on the board: emits a clean, screenshot-ready summary **and** copyable WhatsApp text.
3. **Milling Production** (`/production/run`) — EXISTS; one change: add the `miller` role to who may record (currently siever + managers → **miller + siever + managers**).

**Not building:** machine/mill assignment or scheduling; throughput/"mill-days" estimates; a separate miller live screen (the miller's live view *is* the Milling Planner — a training step, not code).

## The demand engine (reuse-heavy)

Reuse the coverage-forecast spine (`services/stockoutForecastDb.ts` + `services/stockoutForecast.ts`), which already: queries open POs (`PoDraft`, `status ∈ {review, created}`, future `dispatchTargetDate`), nets each line by packed units (`remainingUnits = qty − packedUnits`, incl. makeup children), explodes SKU→recipe, and fans **blends** into component milled flours.

Two deltas turn "grain to buy" into "flour to mill per variety per day":

1. **Key by variety, drop the yield gross-up.** Milling target = `remainingUnits × packSizeGrams/1000 × fraction` (the intermediate flour quantity), **not** grossed up by `1/yieldPct`. Bucket by `dispatchTargetDate`.
2. **Bound by the milling horizon.** Only orders with `dispatchTargetDate ≤ today + N` (default **N=5**, configurable in System Admin; **clamped ≥ downstream milling lead** so orders never enter the window already past their last-millable day).

Then **net against supply**: take the standing per-variety flour pool (`services/stock.ts` `computeStock` → physical `qcPassedOnHand`), allocate it to in-horizon orders **earliest-due-first** (ATP), and the uncovered remainder is the variety's **campaign** = kg still to mill. Front-loaded: the proposed target is the *full* remaining campaign (finish it, free the machine).

**Last-millable day** for an order = `dispatchTargetDate − downstream lead` (sieve+pack+dispatch offsets from `settings`), counted in **working days** (skip `weeklyOffDays` + `holidays`). A variety's **urgency** = the earliest last-millable day among its in-horizon orders.

## Screen — Milling Planner

Live board; recomputes on load and polls while open (same cadence as Milling Production's pool poll). Freshness stamp ("As of HH:MM · updating live").

**Per-variety campaign**, ranked by urgency:
- Urgency chip + last-millable timing: **Slipping** (past last-millable, red) · **Run now** (today/tomorrow, amber) · **On track** (green) · **Queue** (neutral).
- `To mill` (live remaining), `Milled today`, `In pool (qc-passed)`, `Campaign total`; burn-down bar.
- **Editable target** (defaults to the proposed campaign kg). The manager's committed number is what the floor sees and what the burn-down tracks; it survives live recompute.
- **One-tap skip → 0** ("not milling today"); fires the below-floor warning if the variety is urgent.
- Drill-down: the orders driving the campaign (client, PO, due, flour kg; blend components labelled).

**Guardrail warnings** (triggered by the manager's entry; warn, never block):
- **Above horizon:** target > proposed·1.5 and surplus ≥ 150 kg → "~X kg would sit unsold and age."
- **Below floor:** target < must-mill floor → "[order] misses its dispatch date." (Floor = kg whose last-millable day is today.)
- **Fat-finger:** target ≥ 4× the variety's recent daily average and ≥ 1000 kg → "N× your recent average — did you mean X?"

**Drift flag** (triggered by the *world* changing, not by typing; accent-colored, informational): when live demand moves from the committed target — e.g. a new order lands mid-day — show "Demand rose to X kg since you set Y … Z kg short" with a one-tap **Update → X**.

**At-risk banner** (top): orders already past their last-millable day — can't be saved by a target; shows the gap + actions (short-close / expedite / call client). Derived from the coverage `po_uncoverable` signal, minus capacity math.

**Workload trend** (top strip): today's total to-mill vs yesterday and vs the 7-day average.

**Lifecycle:** a campaign whose **live** remaining ≤ 0 leaves the active list for a collapsed **"Done today"** strip (count + kg); it climbs back to active if demand drifts up. Day-scoped counters (Done strip, trend) reset at the IST day boundary; campaigns carry their reduced remaining forward — nothing re-mills.

**Views:** **table** on desktop (dense, scannable), **cards** on mobile (what the manager screenshots). Auto-select by width; manual toggle on desktop.

## Share to miller

A "Share to miller" action renders a **projection** of the committed plan — `[{ variety, kg, priority }]` for the day — into (a) a screenshot-clean read-only summary and (b) copyable WhatsApp text (ordered list, urgent flagged). **Build the projection as one reusable function/endpoint** — never assemble the text inline from UI state — so the same slice can later feed the miller's live view with no rewrite.

## Data model & endpoints

- Keep `ProductionPlan` (`{orgId, day, lines:[{variety, targetKg}]}`) as the store for the manager's **committed** targets (overrides). Progress stays derived from `SubLot`.
- Extend `GET /plan` to also return, per in-horizon variety: `proposedKg`, `producedKg`, `remainingKg`, `poolKg`, `lastMillableDay`, `urgency`, `floorKg`, `driftFrom`, and the driving orders; plus `atRisk[]` and the workload trend. New service (e.g. `services/millingDemand.ts`) composes the reused pieces above; the route stays thin.
- `PUT /plan` unchanged in shape (allowlisted `{variety, targetKg}` committed overrides).
- Milling Production: add `miller` to `RECORD_ROLES` in `routes/production.ts` and to the nav entry roles.

## Reuse map

- `services/stockoutForecastDb.ts` — open-PO query + packed-unit netting.
- `services/stockoutForecast.ts` — recipe explosion, blend fan-out, ATP allocation (adapt: key by variety, no yield gross-up, emit per-day).
- `services/stock.ts` `computeStock` — per-variety `qcPassedOnHand` pool.
- `routes/plan.ts` `progressForLines` — per-day produced-per-variety.
- `settings` (System Admin) — lead offsets, `weeklyOffDays`, `holidays`; add configurable horizon `N`.

## Verification

- Backend unit tests (vitest) for `millingDemand`: variety keying + no yield gross-up; horizon bound + lead clamp; ATP netting against pool; blend fan-out into components; last-millable working-day math; floor/above/fat-finger thresholds; drift detection.
- Route-contract test for extended `GET /plan` shape.
- `verifier-ui` smoke: manager edits a target (warnings fire), one-tap skip, drift update, Done-strip transition; miller + siever can record on Milling Production and it burns the plan down.
- `npx tsc --noEmit` (backend) and `npm run build` (frontend) green.

## Out of scope / future

- Live in-app miller screen (= the Milling Planner, reached by training — no new build).
- Machine/mill assignment, per-mill throughput, changeover sequencing (Gantt).
- Grain-availability check on a campaign (does on-hand grain feed the proposed mill?).
