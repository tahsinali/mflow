# Detailed MIS — Editable Common-Size P&L Implementation Plan

> **For agentic workers:** Implement task-by-task; each task ends with a runnable test + commit. Steps use `- [ ]`.

**Goal:** A new detailed, editable, month-over-month P&L in MFlow mirroring MillStory's spreadsheet — a 3-tier waterfall (COGS → Gross Profit → OpEx → Operating Profit → SG&A → EBITDA), itemized by expense category, per-channel columns that sum into a Combined column, each line as ₹ / % of revenue / Δbps vs a comparison month, with two modes: **Actuals** (edit + persist Manual lines) and **What-if analysis** (ephemeral scenario, live EBITDA impact).

**Architecture:** New `computePnlReport` service assembles each line per revenue-channel from four source kinds — computed (raw via yield, packing via BOM — reused from existing MIS engine), payroll (labour split by worker role into contract / supervisor-QA / management buckets), expense (summed by a new per-category `misLine` tag), manual (persisted `MisOverride`). Every cost not tied to a revenue channel (untagged + company-wide) is **allocated to revenue channels pro-rata by revenue** — there is no internal/zero-revenue column. Combined = row sum across channels. The existing Contribution-Margin MIS is left untouched.

**Tech Stack:** Express 5 + TS + Mongoose (backend); React 19 + Vite + TS + Tailwind v4 (frontend). Tests: repo `test-*.ts` via `npx ts-node`.

**Design reference:** interactive mockup at the P&L artifact (per-channel editable → Combined, Actuals/What-if modes, ₹/%/Δbps). This plan matches it.

## Global Constraints

- **Money gating:** the P&L GET + override PUT MUST gate on `hasMoneyAccess(res)` → `403 { error: 'forbidden' }`. ₹ is plant_manager-only.
- **orgId** from `res.locals.orgId`; **createdBy/uid** from `res.locals.uid`. Never `req.body`.
- **Field allowlists** on all writes — no `...req.body`.
- **IST months** via `istMonthRange(month)` / `'YYYY-MM'`. Never `new Date()` for boundaries.
- **No double-count:** payroll is authoritative for wage/salary lines; computed engine for raw/packing. Overlapping expense categories (`wages`, `overtime`, `raw_materials`, `packing_materials`) map to `excluded`; `salary` → `management_salary` (non-payroll directors).
- **Allocation:** costs with no revenue-channel attribution are spread across revenue channels by revenue share; if total revenue is 0, spread equally.
- **Backend gate:** `npx tsc --noEmit` clean before every commit. **Frontend gate:** `npm run build`.
- **Do not modify** `services/mis.ts` logic or `MisPage.tsx` — CM MIS stays live.

## The P&L line taxonomy (canonical — lands in `pnlLines.ts`)

```
tier  key                label                      source
COGS  raw_material       Raw Materials              computed:raw
COGS  raw_wastage        Raw Material Wastage       manual
COGS  packing            Packaging for FG           computed:packing
COGS  inward_logistics   Logistics (Inward)         expense
COGS  contract_wages     Contract Wages             payroll:contract
COGS  electricity        Electric Bill              expense
COGS  channel_margin     Channel Margin             manual
      gross_profit       Gross Profit  = revenue − Σ COGS
OPEX  supervisor_qa      Supervisor / QA Salary     payroll:supervisor_qa
OPEX  rent_utilities     Rent & Utilities           expense
OPEX  repairs_maint      Repair & Maintenance       expense
OPEX  outward_logistics  Logistics (Outward)        expense
      operating_profit   Operating Profit = gross_profit − Σ OpEx
SGA   brand_building     Brand Building             expense
SGA   marketplace_ads    Marketplace Advertisement  expense
SGA   free_samples       Free Sample Distribution   manual
SGA   perf_marketing     Performance Marketing      manual
SGA   management_salary  Salary (incl. directors)   payroll:management + expense
SGA   consulting         Consulting                 expense
SGA   office_expenses    Office Expenses            expense
SGA   testing_analysis   Testing & Analysis         expense
SGA   sga_others         Others                     expense (catch-all)
      ebitda             EBITDA = operating_profit − Σ SG&A
```

**Per-channel cell base** = `computedPart(channel) + payrollPart(channel) + Σ expenses(misLine===key, allocated to channel)`. **Saved override** (per orgId+month+line+channel) REPLACES the base. Manual lines have base 0. **Combined** = Σ channels. **pct** = combined / combinedRevenue. **bps** = (pct − comparePct)×100.

**Role → payroll bucket** (most-senior wins): `management` = plant_manager, ops_manager, accountant, analyst; `supervisor_qa` = supervisor, quality_manager; `contract` = everyone else enrolled.

**Valid `misLine` values** = the `expense`-source line keys + `management_salary` + `excluded`: `inward_logistics, electricity, rent_utilities, repairs_maint, outward_logistics, brand_building, marketplace_ads, management_salary, consulting, office_expenses, testing_analysis, sga_others, excluded`.

**Default `misLine` seeding** (existing millstory-bangalore categories): raw_materials→excluded, packing_materials→excluded, wages→excluded, overtime→excluded, salary→management_salary, electricity→electricity, generator_diesel→electricity, inward_logistics→inward_logistics, outward_logistics→outward_logistics, advertisement_promotions→marketplace_ads, factory_maintenance_repairs→repairs_maint, small_tools→repairs_maint, building_repairs→repairs_maint, brand_building_costs→brand_building, testing_analysis→testing_analysis, office_supplies_stationary→office_expenses, rent→rent_utilities, services→consulting, inter_account_transfer→excluded, capex→excluded, customer_refund→sga_others, travel→sga_others, fuel→sga_others, misc→sga_others, consumables→sga_others, staff_welfare→sga_others, travel_lodging→sga_others, subscriptions→sga_others.

## API shape (`GET /reports/pnl?month=&compare=`)

```ts
interface PnlChannel { key: string; name: string }            // key = clientGstin
interface PnlLineOut {
  key: string; label: string; tier: 'cogs'|'opex'|'sga'; kind: 'line'|'subtotal';
  manual: boolean; cells: Record<string, number>; combined: number; pct: number; bps: number;
}
interface PnlReport {
  month: string; compareMonth: string;
  channels: PnlChannel[];
  revenue: { cells: Record<string, number>; combined: number };
  lines: PnlLineOut[];                                          // ordered, incl subtotal rows
  savedOverrides: Record<string, Record<string, number>>;      // lineKey -> channelKey -> ₹
  labourSource: 'actual'|'estimate';
}
```

`PUT /reports/pnl/overrides` body `{ month, overrides: { [lineKey]: { [channelKey]: number } } }` — allowlist lineKeys to the taxonomy, channelKeys to string, values to finite numbers ≥ 0; upsert one `MisOverride` per (orgId, month).

## Tasks

### Task 1 — `misLine` on expense categories (schema + admin + seed)
- **Files:** `models/Organization.ts:92`, `routes/admin.ts:157-171`, `frontend/src/admin/SystemAdminPage.tsx:526`, `migrate-expense-categories.ts`.
- Add `misLine: { type: String, default: 'excluded' }` to the expenseCategories sub-schema.
- admin.ts: validate `misLine ∈ MIS_LINE_KEYS` (import from pnlLines) else default `'excluded'`; include in the allowlisted `cats.push`.
- SystemAdminPage: add a `misLine` `<select>` next to the costType select (options = the valid keys, human labels).
- migrate script: set default `misLine` per the seeding table above, idempotent, preserve existing.
- **Test:** extend `test-mis-report.ts` or new assertion — a category round-trips `misLine`; unknown value coerced to `excluded`. `npx tsc --noEmit`.
- **Commit:** `feat(pnl): misLine tag on expense categories`

### Task 2 — `pnlLines.ts` taxonomy
- **Create** `services/pnlLines.ts`: `PnlTier`, `PnlLineDef`, `PNL_LINES` (verbatim table), `MIS_LINE_KEYS`, `ROLE_BUCKET` map + `bucketForRoles(roles: string[])`.
- **Test:** `test-pnl.ts` — PNL_LINES has the 21 expected line keys in order; `bucketForRoles(['packer','supervisor'])` → `supervisor_qa` (senior wins); `bucketForRoles(['miller'])` → `contract`.
- **Commit:** `feat(pnl): P&L line taxonomy + role buckets`

### Task 3 — `labourByRole(orgId, month)`
- **File:** `services/payroll.ts` (add export + `LabourByRole` interface `{ contract; supervisor_qa; management; source }`).
- Closed month → sum `PayrollMonth.lines[].netPayable` by bucket (join userId→User.roles); open → sum active `wageForMonth` monthlyWage by bucket. Users not found → `contract`.
- **Test:** `test-pnl.ts` — with a stub set of wages+roles, buckets sum correctly and `source` reflects closed/open.
- **Commit:** `feat(pnl): labour split by worker role`

### Task 4 — `MisOverride` model
- **Create** `models/MisOverride.ts`: `{ orgId, month, overrides: Map/Mixed (lineKey->channelKey->number), updatedBy }`, unique index `{orgId, month}`. `isTest` default false (config-like, per test-data convention).
- Service helpers `getOverrides(orgId, month)` / `setOverrides(orgId, month, obj, uid)` (allowlisted).
- **Test:** `test-pnl.ts` — upsert then read round-trips; second write replaces.
- **Commit:** `feat(pnl): MisOverride persistence`

### Task 5 — `computePnlReport(orgId, month, compareMonth?)`
- **Create** `services/pnl.ts`. Reuse revenue + computed raw/packing per-channel from the same challan/config/cost machinery as `mis.ts` (extract shared helpers or re-query; do NOT edit mis.ts). Build revenue channels from dispatched challans' clientGstin (drop untagged as a column). Pool untagged-computed + all expense(by misLine) + payroll(by bucket) that are company-wide → allocate to channels by revenue share. Apply saved overrides. Compute subtotals per channel + combined; pct off combined revenue; bps vs the compareMonth report's per-line pct (compute compare with `compareMonth=undefined` to avoid recursion).
- **Test:** `test-pnl.ts` — seeded org+month: combined EBITDA reconciles (revenue − Σ all costs); a company-wide expense splits across 2 channels by revenue; an override replaces a manual line; bps = (pct−comparePct)×100.
- **Commit:** `feat(pnl): computePnlReport assembler`

### Task 6 — routes
- **File:** `routes/reports.ts`: `GET /reports/pnl` (money-gated, `month`+`compare` query, default compare = prior month) and `PUT /reports/pnl/overrides` (money-gated, allowlisted body, uid from locals).
- **Test:** `test-pnl.ts` route-contract — 403 without money access; 200 shape; PUT then GET reflects saved override.
- **Commit:** `feat(pnl): /reports/pnl + overrides routes`

### Task 7 — frontend api + types
- **File:** `frontend/src/reports/api.ts`: `PnlReport`/`PnlLineOut`/`PnlChannel` types, `fetchPnl(month, compare)`, `savePnlOverrides(month, overrides)`.
- **Commit:** `feat(pnl): frontend api`

### Task 8 — `ProfitLossPage.tsx`
- **Create** the grid per the mockup: tier groups + subtotal rows, per-channel editable cells → Combined, ₹/%/Δbps, Actuals/What-if segmented control (Actuals: only manual lines editable, Save/Revert; What-if: all editable, scenario strip w/ live EBITDA-vs-actual bps, Discard), +Add channel (client-side what-if only), month + compare pickers, CSV export. Save posts overrides.
- **Verify:** `npm run build` green; visual smoke.
- **Commit:** `feat(pnl): Profit & Loss page`

### Task 9 — nav + route wiring
- Register route + nav entry (money-gated roles) alongside the existing MIS entry.
- **Verify:** `npm run build`.
- **Commit:** `feat(pnl): route + nav`

### Task 10 — migrate + smoke
- Run `migrate-expense-categories.ts` against prod `mflow` scoped to `millstory-bangalore` (MONGODB_DB=mflow) to seed `misLine`. Smoke `GET /reports/pnl` for a recent month; sanity-check EBITDA reconciles vs the existing MIS EBITDA.
- **Commit:** (data migration; note in message)

## Deferred (v2)
- Per-channel manual entry beyond Combined-level for company-wide lines (v1 pre-splits by revenue, all cells overridable).
- Persisting named what-if scenarios (v1 what-if is ephemeral).
- "Hold margins" revenue-edit mode.
