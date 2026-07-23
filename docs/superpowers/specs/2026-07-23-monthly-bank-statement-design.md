# Monthly Bank Statement → Statement — Design

**Date:** 2026-07-23
**Status:** Approved (brainstorm complete), awaiting implementation plan
**Sub-project:** 2 of 3 in the Accounting initiative (SP1 Operating Expense Capture shipped + live; SP3 Client-wise Profitability later)

## Context: the Accounting initiative

MFlow runs an **operational** money layer — an `AccountEntry` AR/AP ledger, a
Cash Flow projection with a manual `settings.cashOnHand` anchor, SP1's unified
**Expenses** feature (paid/owed money-out, recurring templates, tagged
`expenseCategories` chart, `accountant` role behind `hasMoneyAccess`), and a
`GET /expenses/monthly-totals` money-out actuals view. It is **not a book of
record** and stays that way. The CA keeps the statutory books; MFlow gives the
daily operational money picture that feeds them.

SP2 adds the **monthly truth**: at month-end, upload each bank account's
statement, AI-parse it into transaction lines, tag each line to a category, and
produce the accurate money-in/out statement + real closing balance to hand the
CA — plus a **thin handshake** back to the daily system.

### Design philosophy (carried from SP1, agreed)

- **Operational layer, not a general ledger.** No double-entry, no
  chart-of-accounts, no journals. Tagged bank lines are a categorized record,
  not journal postings.
- **Parallel systems, thin handshake.** The bank statement is the accurate
  monthly truth; MFlow is the approximate live truth. They shake hands once a
  month on the one number MFlow can't otherwise know (closing balance → cash on
  hand) and one **approximate** sanity comparison. **No line-by-line
  reconciliation** to MFlow's own entries — posting-date mismatch makes exact
  matching a trap. This is a hard constraint.
- **Reuse the existing machinery.** The AI parse + tamper-proof
  resolve→commit flow already exists for GRN bulk-upload; the category chart,
  System Admin editors, `hasMoneyAccess` gate, `cashOnHand` anchor, and PDFKit
  primitives already exist. SP2 mirrors them rather than inventing parallel
  infrastructure.

## Decisions locked in brainstorming

1. **Input method:** upload PDF/CSV → **AI-parse** into lines → tag each →
   commit. Mirrors the GRN bulk-upload pattern (Option A).
2. **Deliverable:** two downloadable exports — a **category summary** *and* a
   **full tagged-transaction ledger** — each as **PDF and CSV**.
3. **Money-in categories:** a **separate** `settings.incomeCategories[]` chart
   (NOT folded into `usableFor`, which stays money-out only).
4. **Tagging memory:** **counterparty-keyed** — Claude extracts a normalized
   counterparty per line; MFlow remembers `counterparty → category` and
   pre-applies it on the next upload.
5. **Bank accounts:** **multiple**, and `settings.cashOnHand` re-zeroes to the
   **sum** of all accounts' closing balances for the month. A statement is keyed
   `(org, month, account)`.
6. **Sanity line:** **full** — compare MFlow net (settled receivables − paid
   money-out) against bank net (in − out, excluding transfers), with an
   approximate-match badge.
7. **Bundled SP1 polish:** replace the Expense form's free-form client
   name/GSTIN with a **client dropdown** (from `GET /clientTerms`) that
   auto-fills GSTIN, plus a manual escape hatch.

## Scope

**In:**
- Upload + AI-parse (PDF/CSV) → review/tag → tamper-proof commit, per bank
  account per month.
- `settings.incomeCategories[]` chart + System Admin editor; `isTransfer` flag
  on income **and** expense categories; transfers excluded from net.
- Counterparty-keyed remembered mappings, auto-applied + AI-suggested on parse.
- Month view: per-account opening/closing, per-category in/out totals, net, and
  the MFlow-vs-bank sanity line.
- Handshake: one-click re-zero of `settings.cashOnHand` to the summed closing
  balances for the month.
- Four exports: summary (PDF, CSV) + ledger (PDF, CSV).
- Client dropdown on the Expense form (SP1 polish).

**Out (YAGNI / deferred):**
- Any line-to-`AccountEntry` reconciliation (the sanity line is aggregate-only).
- GST input-credit / taxable-value breakdown (the CA claims input credit from
  real invoices).
- General ledger / double-entry / chart-of-accounts.
- Auto-import, bank-feed integration, or scheduled parsing — the operator
  uploads manually.
- A dedicated bank-account registry model — an account is a free-typed label,
  auto-suggested (datalist) from prior statements' labels.
- Client-wise profitability *reports* (SP3).

## Data model

### New model: `BankStatement` (`models/BankStatement.ts`)

One document per `(orgId, month, account)`, unique. Lines are **embedded** (a
few hundred/month per account — bounded, well under 16 MB — mirroring GRN's
`parsedLines`).

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | from `res.locals.orgId` |
| `month` | String `'YYYY-MM'` | statement period |
| `accountLabel` | String | free-typed bank-account label (e.g. "HDFC Current") |
| `openingBalance` | Number | from the statement |
| `closingBalance` | Number | from the statement — feeds the handshake |
| `status` | enum `['draft','committed']`, default `'draft'` | committed = counts toward totals/handshake |
| `fileUrl` | String, nullable | uploaded statement in Firebase Storage |
| `fileHash` | String | ties the commit to the parsed cache |
| `lines` | `[BankStatementLine]` | embedded, see below |
| `totalsByCategory` | mixed, cached | `{ in: {catKey: amount}, out: {catKey: amount} }` recomputed server-side on commit |
| `uploadedBy` | String | from `res.locals.uid` |
| `isTest` | Boolean | `= settings.mode === 'pilot'` (same derivation as Expense) |
| timestamps | | |

Unique index `(orgId, month, accountLabel)`.

**`BankStatementLine`** (embedded subdocument, `_id: false`):

| Field | Type | Notes |
|---|---|---|
| `date` | Date | transaction date |
| `description` | String | raw bank narration |
| `counterparty` | String, nullable | AI-extracted normalized name (memory key) |
| `direction` | enum `['in','out']` | credit vs debit |
| `amount` | Number | positive ₹ |
| `categoryKey` | String, nullable | tagged category |
| `categoryLabel` | String, nullable | snapshot |
| `isTransfer` | Boolean, default false | derived from the tagged category's `isTransfer`; excluded from net |
| `source` | enum `['parsed','manual']`, default `'parsed'` | provenance |

### New model: `CounterpartyMapping` (`models/CounterpartyMapping.ts`)

The remembered `counterparty → category` memory. Upserted on commit from
confirmed line tags.

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | |
| `counterpartyKey` | String | normalized (lowercased, trimmed) counterparty |
| `direction` | enum `['in','out']` | same counterparty can map differently by direction |
| `categoryKey` | String | remembered category |
| `categoryLabel` | String | snapshot |
| `updatedBy` | String | |
| timestamps | | |

Unique index `(orgId, counterpartyKey, direction)`.

### New model: `BankStatementParseCache` (`models/BankStatementParseCache.ts`)

**Mirrors `GrnParseCache` exactly** — the short-lived, tamper-proof home for a
parsed statement between `resolve` (parse once) and `commit` (write). Commit
reads amounts/dates from **here**, never from the request body, so reviewed
figures can't be tampered with.

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, required | |
| `fileHash` | String, required | |
| `fileUrl` | String, nullable | |
| `month` | String, nullable | AI-detected period (operator can override) |
| `accountLabel` | String, nullable | AI-detected, operator-overridable |
| `openingBalance` / `closingBalance` | Number, nullable | AI-detected |
| `parsedLines` | `[ParsedStatementLine]` | date, description, counterparty, direction, amount |
| `createdAt` | Date | TTL `expireAfterSeconds: 2*60*60` |

Unique index `(orgId, fileHash)`.

### Category chart changes (`Organization.settings`)

- **New** `settings.incomeCategories[]` = `{ key, label, active, isTransfer }`.
  Seed set: **Client receipts**, **Other income**, **Capital / Loan in**,
  **Interest**, **Inter-account transfer** (`isTransfer: true`).
- **Add** `isTransfer: { type: Boolean, default: false }` to the existing
  `settings.expenseCategories` subschema, and seed one **Inter-account transfer**
  expense category (`isTransfer: true`). (Small additive flag; no behavior
  change to SP1 filtering.)
- **No** bank-account registry field or model. The account picker's datalist
  suggestions derive from distinct `accountLabel`s in existing
  `BankStatement`s (empty on the first-ever upload — operator types it).

## AI parse service (`services/bankStatementParse.ts`)

Mirrors `services/grnParse.ts`:

- `normalizeParsedStatement(raw): ParsedStatement` — **pure, testable**; shapes +
  cleans whatever Claude returned (drop malformed lines, coerce numbers, default
  nulls).
- `parseBankStatement(base64, mediaType): Promise<ParsedStatement>` — hand the
  PDF (`type:'document'`) or CSV (as text) to `claude-opus-4-8`, prompt for:
  ```
  { "month": "YYYY-MM"|null, "accountLabel": string|null,
    "openingBalance": number|null, "closingBalance": number|null,
    "lines": [{ "date": "YYYY-MM-DD", "description": string,
                "counterparty": string|null,   // normalized payer/payee name
                "direction": "in"|"out", "amount": number,
                "suggestedCategory": string|null }] }  // best-guess category label
  ```
  Amounts positive; `direction` from credit/debit column. Return
  `normalizeParsedStatement(json)`.

On `resolve`, after parsing, the route pre-applies remembered
`CounterpartyMapping`s (by `counterpartyKey` + `direction`) over the AI
suggestions, so most lines land pre-tagged.

## API surface (`routes/bank-statements.ts`, mounted `/api/bank-statements`)

All money-role (`hasMoneyAccess`) unless noted. Security rules honored: `orgId`
from `res.locals.orgId`; `uploadedBy` from `res.locals.uid`; explicit field
allowlists (no `...req.body`); totals recomputed server-side; commit reads
figures from the parse cache; opaque client error codes (`statement_*_failed`);
atomic status-conditioned `findOneAndUpdate` on commit; role check on every
route.

- `POST /resolve` — `{ fileBase64, mediaType }` → upload to Storage, hash,
  `parseBankStatement`, pre-apply mappings, write `BankStatementParseCache`,
  return the parsed + pre-tagged lines for review. (Re-uploading the same file
  hits the cache by `fileHash`.)
- `POST /commit` — `{ fileHash, month, accountLabel, openingBalance,
  closingBalance, lines: [{ index, categoryKey }] }` → read parsed figures from
  cache, apply the operator's category choices, derive `isTransfer` per line
  from the chosen category, recompute `totalsByCategory`, upsert the
  `BankStatement` (status `committed`), upsert `CounterpartyMapping`s from the
  confirmed tags. Atomic on `(orgId, month, accountLabel)`.
- `GET /?month=YYYY-MM` — all committed statements for the month + aggregate:
  per-account opening/closing, per-category in/out totals, **net** (excl.
  transfers), and the **sanity line** (see below).
- `GET /:id` — one statement with its lines (for re-review / correction).
- `PATCH /:id/lines` — retag lines on an already-committed statement (money-role;
  re-derives totals + refreshes mappings).
- `POST /handshake?month=YYYY-MM` — set `settings.cashOnHand =
  Σ(committed closingBalance for the month)`, `cashOnHandAsOf = month-end`.
  Reuses the existing opening-balance write path.
- `GET /export?month=&kind=summary|ledger&format=pdf|csv` — the four exports.

Config (in `routes/admin.ts`, `plant_manager`-only): `incomeCategories` CRUD
(label, active, `isTransfer`) alongside the existing `expenseCategories` editor;
extend the `expenseCategories` write to persist `isTransfer`.

## Sanity line

On the month aggregate:

- **Bank net** = `Σ(line.amount where direction='in' AND !isTransfer)` −
  `Σ(line.amount where direction='out' AND !isTransfer)`, across all committed
  accounts for the month.
- **MFlow net** = `Σ(AccountEntry receivable, status='settled', settledAt∈month)`
  − (SP1 `/expenses/monthly-totals` money-out = paid expenses + settled payables
  in month).
- Display: `MFlow ₹X · Bank ₹Y · Δ ₹Z` with **✓** when `|Δ| ≤ tolerance`
  (default **±5%** of bank net, floor ₹1,000) else **⚠**. Explicitly labeled
  *approximate* — only **recorded** money-in counts, so an unentered cash receipt
  legitimately surfaces as the gap. This is the feature working, not a bug.

## Handshake

`settings.cashOnHand` / `cashOnHandAsOf` already anchor the Cash Flow
projection and decrement as SP1 expenses are logged. The handshake overwrites
that anchor to the bank's summed closing balance at month-end — the monthly
"re-zero to truth." One click, money-role only. The operator triggers it once
all accounts for the month are committed (MFlow can't know "all", so it's
operator-initiated; the month view shows which accounts are in).

## Exports (`services/bankStatementExport.ts`)

- **Summary** — per-category in/out totals, per-account opening/closing, net,
  sanity line, month + org header.
- **Ledger** — every committed line: date, account, description, counterparty,
  direction, amount, category, transfer flag.
- **PDF** via the existing **PDFKit** primitives (`services/pdfPrimitives.ts`,
  reused by `poPdf`/`tracePdf`). **CSV** via a plain server-side serializer.
- Served by `GET /export` with correct `Content-Type` +
  `Content-Disposition` (attachment).

## SP1 polish — client dropdown on the Expense form

`ClientTerms` is the client directory (`GET /clientTerms` → `{ clientGstin,
clientName }[]`). Replace the Expense form's free-form `clientName` + `clientGstin`
inputs with a **select** populated from that list; selecting a client auto-fills
GSTIN. Keep a **"+ Enter manually"** option for a client not yet in Client Setup
(preserving today's free-form capability). Backend allowlist unchanged
(`clientName`/`clientGstin` already accepted).

## Access control

- **Everything money-role** (`hasMoneyAccess` = plant_manager OR accountant):
  upload/resolve, commit, view, retag, handshake, export.
- **Config** (`incomeCategories` + `expenseCategories.isTransfer` writes):
  `plant_manager`-only, matching SP1's category-chart gating.
- **Nav:** new **"Bank Statements"** entry in the money section, roles
  plant_manager + accountant.

## Test-data note (`isTest`)

`BankStatement` derives `isTest` from `settings.mode === 'pilot'` (same as
`Expense`) and is **not** job-linked, so it falls outside the
`services/testData.ts` purge scope. Throwaway test statements in a live-mode org
are real and need hand-cleanup. `CounterpartyMapping` is reference/config data —
never pilot-tagged, never purged.

## Testing (route-contract L2 + pure units)

- `normalizeParsedStatement` (pure): drops malformed lines, coerces amounts,
  defaults nulls, maps credit/debit → direction.
- `resolve` pre-applies remembered mappings over AI suggestions.
- `commit` reads figures from the cache, **ignores tampered body amounts**
  (tamper-proof, mirroring the GRN commit test), recomputes totals, upserts
  mappings; idempotent on `(orgId, month, account)`.
- Transfer lines excluded from net (both directions).
- Handshake sums committed closing balances across accounts → writes
  `cashOnHand` + `cashOnHandAsOf`.
- Sanity computation: bank net excl. transfers vs MFlow net (settled AR − SP1
  money-out); badge tolerance.
- Exports: summary + ledger, PDF non-empty + CSV row/column contract.
- Income-category filter + `isTransfer` config write.
- Gating: `accountant` 200 on upload/commit/handshake/export; `miller`/`siever`
  403; income-category + `isTransfer` config 403 for `accountant`, 200 for
  `plant_manager`.
- Client dropdown: Expense POST still accepts a selected client's
  `clientName`/`clientGstin` and a manually-entered one.

Plus `npx tsc --noEmit` (backend) and `npm run build` (frontend).

## Forward compatibility with SP3 (profitability)

- The tagged money-in ledger gives per-client receipt reality (via counterparty
  → client), and the money-out categories already carry `costType` (SP1 hook)
  for direct/overhead/excluded allocation. SP2 captures the categorized monthly
  truth SP3's margin math reconciles against — no backfill needed later.

## Open assumptions

- Statement files are standard Indian bank PDF/CSV exports; Claude handles
  layout variance (same bet as GRN/PO/invoice parsing already in prod).
- Sanity tolerance default ±5% (floor ₹1,000) — tunable later if it's too
  noisy/quiet; not configurable in MVP.
- Account labels are operator-typed and must be **consistent month-to-month**
  for the datalist + per-account continuity to work; the datalist suggests prior
  labels to nudge consistency.
- Feature stays **undeployed** at plan completion — Tahsin verifies in-browser,
  then deploys (one clean rollout).
