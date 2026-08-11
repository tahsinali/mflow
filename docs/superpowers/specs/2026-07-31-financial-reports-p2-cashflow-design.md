# Financial Reports P2 — Cash Flow Statement (Operating CF + Free CF) — Design

**Date:** 2026-07-31
**Owner:** Tahsin Ali
**Status:** Approved design → ready for implementation plan
**Predecessor:** P1 (MIS + Income Statement) — LIVE (`mflow-api-00248-jbn`, main `74269a7`). Spec: `2026-07-30-financial-reports-design.md`.

> **Phase-A amendment (2026-08-11) — US-GAAP alignment.** Two changes to the decisions below, per Tahsin's "US-GAAP complete, no silent drops" requirement:
> 1. **Interest paid → Operating** (was Financing). US GAAP (ASC 230) mandates interest paid in operating; only IFRS permits financing. So OCF is now *after* interest, and `FCF = OCF − capex` is the clean post-interest number. (`interest_paid` seed: `activity:'operating'`.) `loan_repayment` (principal) and `owner_drawings` stay financing.
> 2. **This is Phase A of two.** The direct-method statement here is US-GAAP in *classification and structure*, and IFRS-complete. Strict US-GAAP completeness also requires a **net-income → operating-cash reconciliation** (ASC 230-10-45-30). That is deferred to **Phase B**, because MFlow has no net income today (the accrual engine stops at EBITDA) and no fixed-asset/depreciation register — depreciation is the reconciliation's largest add-back. Phase B = simple fixed-asset register (total machine value → straight-line depreciation) + below-EBITDA P&L → net income → the reconciliation. The page carries an honest label saying so.

## 1. Goal

Give the plant manager (and accountant) two cash reports for MillStory, built from actual bank data:

1. **Operating Cash Flow (OCF)** — cash the operation generated in the month.
2. **Free Cash Flow (FCF)** — `OCF − capex`.

These are the "cash engine" half of the original financial-reports design (the accrual MIS/Income Statement engine shipped in P1). They answer "how much cash did the business actually throw off," which the accrual MIS cannot.

## 2. Core principle — cash-basis, bank-authoritative, direct method

- **Source of truth: committed bank statements only.** MFlow already ingests monthly per-account `BankStatement`s (`lines[]` with `date`, `direction` `in`/`out`, `amount`, `categoryKey`, `isTransfer`, plus per-account `openingBalance`/`closingBalance`). The cash statement is computed **entirely** from committed statements — it never reads the accrual side (challans, ledgers). This is the deliberate separation from P1: accrual reports from ops data, cash reports from the bank.
- **Direct method:** cash receipts − cash payments, classified by activity, not derived from accrual profit ± working capital. (The indirect EBITDA→OCF bridge is a separate follow-on.)
- **Company-level only.** Cash isn't channel-tagged, so there is no channel dimension (unlike the MIS).
- **All accounts pooled** for the month; **inter-account transfers excluded** (`isTransfer`).

## 3. The new dimension — `activity` classification

MFlow has no Operating/Investing/Financing classification today. Bank lines are categorized (`incomeCategories` for `in`, `expenseCategories` for `out`) and transfers are flagged (`isTransfer`), but nothing tags a line's cash-flow activity. P2 introduces it.

**Add `activity: 'operating' | 'investing' | 'financing'`** (default `'operating'`) to **both** the `incomeCategories` and `expenseCategories` sub-schemas in `Organization.settings`. This is orthogonal to `costType`:

- **`costType`** (`direct`/`overhead`/`excluded`) drives the **accrual MIS** — what lands in EBITDA.
- **`activity`** drives the **cash statement** — Operating/Investing/Financing.

Both live on the category definition and are admin-configurable in System Admin (same pattern as `costType`/`isTransfer`).

### Classification (seeded defaults)

| Activity | Inflows (income categories) | Outflows (expense categories) |
|---|---|---|
| **Operating** | `client_receipts`, `other_income`, `interest` (interest received) | opex: `travel`, `fuel`, `supplies`, `food`, `maintenance`, `lab_tests`, `misc` (+ any rent/salary/utility cats), **`tax_payment`** |
| **Investing** | `asset_sale` *(new)* | **`capex`** *(new)* ← the FCF subtraction |
| **Financing** | `capital_loan_in`, `owner_capital_in` *(new)* | `loan_repayment`, `interest_paid`, `owner_drawings` *(all new)* |
| **Excluded** | `inter_account_transfer` (`isTransfer`) | any `isTransfer` |

**Interest paid → Financing** (owner's decision): OCF then means "cash the operation threw off *before* financing costs," and `FCF = OCF − capex` is the clean pre-financing number.

### New categories (seeded with BOTH tags set correctly)

- **Income (`in`):** `asset_sale` (activity `investing`), `owner_capital_in` (activity `financing`).
- **Expense (`out`):** `capex`, `loan_repayment`, `interest_paid`, `owner_drawings`, `tax_payment`. Each gets its `activity` per the table AND **`costType: 'excluded'`** so it correctly stays out of EBITDA in the accrual MIS. (`services/mis.ts` already skips `costType: 'excluded'` — so **no `costType` enum change is needed**; `tax_payment` is operating for cash but also `excluded` for the P&L since tax is below EBITDA.)
- Existing opex expense categories: set `activity: 'operating'`; `costType` unchanged.
- Existing income categories: set `activity` per the table.

Existing categories get `activity` backfilled to `operating` by default (schema default) with the specific non-operating ones set per the seeds; the admin can adjust any.

## 4. The statement (monthly, all accounts pooled)

```
  Cash from customers + other operating income (+ interest received)   +
− Operating cash paid (opex + tax_payment)                             −
══════════════════════════════════════════════════════════════════════
= OPERATING CASH FLOW (OCF)
− Capex (investing outflows)                                           −
══════════════════════════════════════════════════════════════════════
= FREE CASH FLOW  (OCF − capex)
+ Asset sales (investing inflows)                                      +
══════════════════════════════════════════════════════════════════════
= Net cash after investing
+ Loans in + owner capital in − loan repayments − interest paid
  − owner drawings                                                     ±
══════════════════════════════════════════════════════════════════════
= NET CHANGE IN CASH
  ── tie-out: must equal Σ(closingBalance − openingBalance) across the
     month's committed accounts. Discrepancy shown if it doesn't.
```

- **FCF = OCF − capex** (gross capex; asset-sale proceeds are a separate investing inflow shown *after* FCF, not netted into it).
- Each section shows its constituent category lines (with amounts) so the PM can drill from a subtotal to what made it up.

## 5. Integrity — tie-out + flag loudly (same spirit as P1)

- **Tie-out:** the three sections must sum to the actual bank-balance movement `Σ(closing − opening)`. The report shows `netChange`, `balanceDelta`, and `discrepancy = netChange − balanceDelta`. A non-zero discrepancy means a line is mis-tagged or a balance is off — surfaced, not hidden.
- **Uncategorized / un-tagged lines** (a line with `categoryKey: null`, or whose category has no `activity`) are **counted as Operating** (so every non-transfer line is included and the tie-out still holds) **but listed in a `flags` array** so they get classified. Never silently absorbed.
- **Missing statements:** if an active bank account has no committed statement for the month, note it (the tie-out only covers accounts with committed statements).

## 6. Engine, route, UI

- **Engine** — `backend/src/services/cashFlowStatement.ts`: a pure aggregator (classify pre-fetched lines → the statement structure, unit-testable with plain inputs) + an async DB wrapper `computeCashFlowStatement(orgId, month)` that fetches committed `BankStatement`s for the month, reads the org's category `activity` map, and calls the pure function. Mirror the P1 `mis.ts` split.
- **Route** — `GET /api/reports/cash-flow?month=YYYY-MM` (default current IST month), gated by `hasMoneyAccess` (plant_manager + accountant), added to the existing `reports` router.
- **UI** — new **"Cash Flow Statement"** page under **Money → Reports**, alongside MIS and Income Statement. Month picker, the three-section waterfall, OCF, FCF, net change, the tie-out (with discrepancy callout), and the flags block. Named "Cash Flow Statement" to distinguish from the existing forward-looking **Cash Flow projection** at `/accounts` (which is unrelated: AR/AP due-date buckets, not bank-based).
- **System Admin** — extend the category editor (`SystemAdminPage`) so `activity` is settable on income + expense categories; extend the admin write validation (`admin.ts`).

## 7. Access, phasing, scope boundaries

- **Access:** plant_manager + accountant (`hasMoneyAccess`), ₹ gated server-side — consistent with P1 and every other Money feature.
- **Scope boundaries (out of P2):**
  - **EBITDA→OCF reconciliation bridge** — separate follow-on (needs both engines live).
  - **Blend ingredient COGS + GRN-accepted-qty revenue override** — separate accrual-refinement track (P1 engine, unrelated to cash).
  - **YTD / multi-month roll-ups** — monthly only for P2.
  - **Channel dimension** — none; cash isn't channel-tagged.
- **Data readiness caveat:** the statement is only as complete as the bank-line tagging. Until the new categories exist and lines are tagged with the right `activity`, un-tagged lines default to Operating (and are flagged). The statement is meaningful from the month bank tagging begins — no historical reconstruction.

## 8. Testing considerations

- Pure aggregator: unit tests on the section math (operating/investing/financing in−out), `FCF = OCF − capex`, `isTransfer` exclusion, the tie-out computation, and the uncategorized→operating+flag path. Golden-month fixture with known lines → known OCF/FCF/net-change.
- DB wrapper: committed-only filter, multi-account pooling, month window (IST), activity lookup from org settings, missing-statement note.
- Access: plant_manager/accountant only, ₹ gated, orgId scoping on every query.
- Follow the repo test-gate convention (scale tests to change size; `tsc --noEmit` backend, `npm run build` frontend).
