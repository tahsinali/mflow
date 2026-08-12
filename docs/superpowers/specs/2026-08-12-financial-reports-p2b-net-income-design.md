# Financial Reports P2-B — Fixed Assets → Net Income → Cash-Flow Reconciliation

**Status:** Design approved (Tahsin, 2026-08-12). Awaiting implementation plan.
**Predecessors:** P1 MIS/Income Statement (LIVE), P2 Phase A Cash Flow Statement — direct method (LIVE).
**Related memory:** `mflow_financial_reports.md`, `mflow_gst_handled_by_ca.md`.
**Prior spec:** `docs/superpowers/specs/2026-07-31-financial-reports-p2-cashflow-design.md` (Phase A). This doc is the deferred **Phase B**.

## Why this exists

Phase A shipped a bank-based, direct-method Cash Flow Statement (Operating CF + Free CF). Two things were explicitly deferred because they depend on data MFlow didn't have:

1. **No net income.** The accrual engine (MIS) stops at EBITDA — there is no depreciation, interest, or tax below it, so MFlow cannot state a profit figure.
2. **No net-income → operating-cash reconciliation** (the indirect-method "bridge"), which by definition starts from net income.

Phase B builds the missing pieces in dependency order:

- **A. Fixed-asset register** — the source of depreciation.
- **B. Depreciation engine** — straight-line, monthly.
- **C. Below-EBITDA P&L** — EBITDA → EBIT → **Profit Before Tax** → (editable) Net Income.
- **D. Reconciliation bridge** — ties PBT/net income to Phase A's operating cash, disclosing a residual.

Each stage is independently useful: the asset register + depreciation has value even if the bridge is never built.

## Scope decisions (locked with Tahsin)

- **Per-asset register**, not a single lump sum. Handles buying/retiring machines and different useful lives.
- **Straight-line, full-month convention.** No mid-month proration. Depreciation runs from the purchase month until the asset is fully written down or disposed.
- **Below-EBITDA lines are company-level (Combined column only).** Depreciation/interest/tax are not channel-tagged; their per-channel cells are blank.
- **Bottom computed line = Profit Before Tax.** Income tax is an **editable** line (default ₹0), because business income tax is an annual figure the CA computes — MFlow will not fabricate a monthly tax rule. Net Income appears only when a real tax figure is entered.
- **Interest source = expenses tagged `interest_paid`** (accrual side), consistent with Phase A putting interest → Operating (US-GAAP).
- **Two shaky bridge inputs are editable, computed-default, audit-trailed:** month-end **inventory value** and **GST timing**. Rationale: MFlow inventory valuation is known-unreliable (phantom-inventory problem); GST is filed monthly by an external CA who forwards the record — Tahsin does not track GST internally (see `mflow_gst_handled_by_ca.md`).
- **The bridge discloses a residual** rather than forcing a rupee-perfect tie. A large residual is a data-quality signal, consistent with the house "flag loudly / never silently absorb" style.
- **Access:** plant_manager + accountant (`hasMoneyAccess`), ₹ gated server-side — same as all Money features.

### Out of scope (explicit)
- Per-asset revaluation, WDV / tax-depreciation methods (straight-line only).
- Multi-year or automated monthly income-tax computation.
- Channel-splitting the below-EBITDA lines (they are company-level).
- A GST-liability sub-ledger (the editable GST-timing line replaces it).

## A. Fixed-asset register

**New model `FixedAsset`** (`backend/src/models/FixedAsset.ts`):

| field | type | notes |
|---|---|---|
| `orgId` | string, indexed | scoping; from `res.locals.orgId` only |
| `name` | string, required | e.g. "Stone mill #2" |
| `cost` | number, required | acquisition ₹ (ex-GST) |
| `purchaseDate` | Date, required | drives depreciation start month (IST) |
| `usefulLifeYears` | number, required | > 0 |
| `salvageValue` | number, default 0 | residual value floor |
| `disposedDate` | Date, nullable | depreciation stops at/after this month |
| `disposalProceeds` | number, optional | for a future asset-sale → Investing inflow (not wired in B/C) |
| `notes` | string, optional | |
| `isTest` | boolean, default **false** | reference/config data — "Purge test data" never touches it (like `MisOverride`, `Vendor`, etc.) |
| `createdBy` | string | from `res.locals.uid` only |

Timestamps on. No unique compound index needed (multiple assets may share a name).

**Routes** (`backend/src/routes/` — new `fixedAssets.ts`, `hasMoneyAccess`-gated, explicit field allowlists, no `...req.body`):
- `GET /api/fixed-assets` — list for org (+ each asset's computed monthly depreciation & accumulated-to-date for a `?month=` query, so the page can show current book value).
- `POST /api/fixed-assets` — create (allowlist: name, cost, purchaseDate, usefulLifeYears, salvageValue, notes).
- `PATCH /api/fixed-assets/:id` — edit fields / set `disposedDate` + `disposalProceeds`.
- `DELETE /api/fixed-assets/:id` — remove a mistaken entry (soft vs hard: hard delete is fine; these are config rows).

**Frontend** — `frontend/src/reports/FixedAssetsPage.tsx`, Money nav entry `/fixed-assets`. Table of assets with add/edit/dispose; shows cost, purchase date, life, monthly depreciation, accumulated depreciation, current book value.

## B. Depreciation engine

**Pure, unit-tested function** in `backend/src/services/depreciation.ts`:

```
monthlyDepreciation(asset) = (cost − salvageValue) / (usefulLifeYears × 12)
```

For a report month `M` (YYYY-MM, IST), for each asset:
- **Not started** if `purchaseMonth > M` → 0.
- **Disposed** if `disposedDate` set and `disposalMonth < M` → 0 (asset gone before this month). The disposal month itself still depreciates a full month (full-month convention).
- **Fully written down**: accumulated depreciation is capped at `cost − salvageValue`. Once the cap is reached, monthly depreciation is 0.
- `monthsElapsed(M)` = inclusive months from `purchaseMonth` through `min(M, disposalMonth, fullyDepreciatedMonth)`.
- `accumulated(M) = min(monthlyDep × monthsElapsed(M), cost − salvage)`.
- **This month's depreciation** = `accumulated(M) − accumulated(M−1)` (so the final partial month tapers correctly to hit the cap exactly).

Engine returns per-asset and summed org-level: `{ thisMonth, accumulated, bookValue }`. No DB access in the pure function; a thin async wrapper loads `FixedAsset` docs for the org.

**Tests:** new asset (first month), mid-life, final tapered month hitting the cap exactly, fully-depreciated (0), disposed-before-month (0), disposed-this-month (full month), salvage > 0, purchased-this-month.

## C. Below-EBITDA P&L extension

Extend `services/pnl.ts` after `emitSubtotal('ebitda', 'EBITDA')`. These are **combined-only** lines — append via a new `emitCombinedLine(key, label, value, kind)` helper that sets per-channel `cells` empty/zero and `combined = value`, and maintain a running **combined** subtotal (channel subtotals are not carried below EBITDA).

Order emitted:
```
EBITDA                         (existing)
  − Depreciation               depreciation engine, sum for month (B)
  = EBIT                        subtotal
  − Interest                    Σ expenses categoryKey 'interest_paid' for month
  = Profit Before Tax (PBT)     subtotal   ← bottom COMPUTED line
  − Income tax                  editable (default 0)
  = Net Income                  subtotal   ← populated only when tax entered
```

**Editable inputs storage.** Introduce a dedicated per-(orgId, month) model `MonthlyFinancials` (`backend/src/models/MonthlyFinancials.ts`) holding the hand-entered monthly figures that are NOT channel cells: `incomeTax`, `inventoryValue`, `gstTiming`. One doc per org-month, upsert keyed on `{orgId, month}`, `isTest:false`, `updatedBy` from `res.locals.uid`. (Chosen over stuffing these into `MisOverride`, whose semantics are channel-keyed cell overrides; keeping them separate avoids overloading that map.) Route `PATCH /api/reports/monthly-financials` (or fold into the pnl overrides route) with an explicit field allowlist.

The `PnlLineOut` type gains no new shape — below-EBITDA rows reuse `tier:'subtotal'`/`kind:'line'`; the frontend already renders `combined` and blank channel cells. Frontend `MisPage` renders the new rows beneath EBITDA with the editable income-tax input in Actuals mode.

## D. Reconciliation bridge

**New pure function** `computeReconciliation(inputs)` in `services/cashFlowReconciliation.ts` (mirrors the `computeCashFlow` pure/async split):

```
Profit Before Tax                         (from C; the reliable computed base)
  + Depreciation                          add back — non-cash (B)
  − Δ Receivables                         AccountEntry: Σ receivables issued in M − Σ settled in M
  + Δ Payables                            AccountEntry: Σ payables issued in M − Σ settled in M
  − Δ Inventory                           MonthlyFinancials.inventoryValue(M) − (M−1); editable, computed default when a valuation exists
  + GST / other timing                    MonthlyFinancials.gstTiming(M); editable, from CA record, else 0
  = Operating cash (indirect)
  vs Operating cash (direct)              from Phase A computeCashFlowStatement(orgId, M).ocf
  = Residual                              direct − indirect; disclosed, not absorbed
```

- **ΔReceivables / ΔPayables** computed from the `AccountEntry` ledger by `issuedAt`-in-month vs `settledAt`-in-month aggregations (no month-end snapshot storage needed — the ledger timestamps both events). Cancelled entries excluded.
- **Reconcile from PBT** (not net income): the residual absorbs income-tax-payment timing along with inventory/GST noise and misc, keeping the base a reliable computed number.
- **Interest** is already subtracted into PBT and is inside direct-method OCF (US-GAAP), so it nets — no double count and no explicit bridge line for it.
- **Residual** is shown prominently; large residual = investigate (inventory valuation, untagged bank lines, AR/AP gaps). Consistent with Phase A's untagged-lines flag block.

**Placement:** a second panel on the existing Cash Flow Statement page (`frontend/src/reports/CashFlowStatementPage.tsx`), below the direct-method statement — "Operating cash — indirect (reconciliation)". It reconciles *to* that page's OCF, so it belongs there, not in the MIS.

**Route:** extend `GET /api/reports/cash-flow` response with a `reconciliation` object, or add `GET /api/reports/cash-flow/reconciliation?month=`. Prefer folding into the existing cash-flow response to avoid a second round-trip (the page already fetches it).

## Data flow summary

```
FixedAsset docs ──► depreciation.ts ──► (below-EBITDA) pnl.ts ──► MIS page (PBT / Net Income)
                                   └──► cashFlowReconciliation.ts ─┐
AccountEntry ledger ─(ΔAR/ΔAP)───────────────────────────────────►│──► bridge panel on Cash Flow page
MonthlyFinancials (inventory, gstTiming, incomeTax) ─────────────►│        residual vs Phase A direct OCF
Phase A computeCashFlowStatement (direct OCF) ───────────────────►┘
```

## Testing strategy

- `test-depreciation.ts` — engine cases (see B).
- `test-fixed-assets.ts` — route CRUD, org scoping, allowlist rejection, money-gate.
- `test-cashflow-reconciliation.ts` — pure `computeReconciliation`: known PBT + depreciation + ΔAR/ΔAP + editable inventory/GST → expected indirect OCF and residual; residual-disclosure when inventory omitted.
- Extend `test-pnl` (or add) — below-EBITDA rows present, combined-only, PBT computed, Net Income blank until tax entered.
- Frontend: `npm run build` (tsc -b) green.
- Scale the pre-deploy gate to change size (targeted test files + tsc, per `mflow_test_gate_scope`), verify full-suite failures are only the ~4 known pre-existing ones.

## Sequencing

Build **A → B → C → D**. A+B ship value alone (asset register + book value + depreciation). C adds PBT to the MIS. D adds the bridge to the cash-flow page. Each stage is a natural review/commit checkpoint.
