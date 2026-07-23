# Monthly Bank Statement → Statement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** At month-end, upload each bank account's statement (PDF/CSV), AI-parse it into transaction lines, tag each to a category (pre-tagged via counterparty memory), and produce the accurate money-in/out statement + real closing balance — with downloadable exports and a thin handshake (cash-on-hand re-zero + sanity line) to the daily system.

**Architecture:** Mirror the existing GRN bulk-upload machinery: a tamper-proof `resolve` (parse once → cache) → `commit` (write from cache) flow. New `BankStatement` (embedded lines) + `CounterpartyMapping` + `BankStatementParseCache` models. A new `settings.incomeCategories[]` chart plus an additive `isTransfer` flag on both category charts (transfers excluded from net). Reuse `hasMoneyAccess`, the `cashOnHand` anchor, PDFKit primitives, and the `as`/`makeOrg` vitest harness.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), `@anthropic-ai/sdk` (`claude-opus-4-8`), PDFKit, React 19 + Vite + Tailwind v4 (frontend), Firebase Auth custom claims + Storage, vitest + supertest route-contract tests.

## Global Constraints

- `orgId` always from `res.locals.orgId`; `uploadedBy`/`createdBy` from `res.locals.uid` — never from `req.body`.
- Explicit field allowlists on every `create`/`update` — no `...req.body` spreads.
- Amounts/dates on commit come from the parse **cache**, never the request body (tamper-proof, mirroring GRN commit).
- `totalsByCategory` recomputed server-side on commit — never trusted from the body.
- Atomic status-conditioned `findOneAndUpdate` on commit (unique on `(orgId, month, accountLabel)`).
- Opaque error codes to the client (`statement_*_failed`); details logged server-side only.
- Money (₹) surface visible only to `hasMoneyAccess` (plant_manager OR accountant). Config writes (`incomeCategories`, `expenseCategories.isTransfer`) are `plant_manager`-only.
- `BankStatement.isTest = settings.mode === 'pilot'` (same as `Expense`). `CounterpartyMapping` never pilot-tagged.
- Backend gate: `cd backend && npx vitest run src/test-bank-statements.ts` + `npx tsc --noEmit`. Frontend gate: `cd frontend && npm run build` (NOT `tsc --noEmit`).
- Firebase Admin v14 modular imports only. Beta: destructive migrations OK, but always scope by `orgId`.
- Feature stays **undeployed** at plan completion — Tahsin verifies in-browser, then deploys.

## File Structure

**Backend — create:**
- `backend/src/models/BankStatement.ts` — statement doc + embedded `lines[]`.
- `backend/src/models/CounterpartyMapping.ts` — remembered `counterparty → category`.
- `backend/src/models/BankStatementParseCache.ts` — tamper-proof parse cache (mirrors `GrnParseCache`).
- `backend/src/services/bankStatementParse.ts` — pure `normalizeParsedStatement` + `parseBankStatement`.
- `backend/src/services/bankStatementAggregate.ts` — month totals, net, sanity line.
- `backend/src/services/bankStatementExport.ts` — summary/ledger PDF + CSV.
- `backend/src/routes/bank-statements.ts` — resolve/commit/list/get/retag/handshake/export.
- `backend/src/seed-income-categories.ts` — one-off per-org income-chart seed.
- `backend/src/test-bank-statements.ts` — route-contract + pure-unit tests.

**Backend — modify:**
- `backend/src/models/Organization.ts` — add `settings.incomeCategories[]`; add `isTransfer` to `expenseCategories`.
- `backend/src/routes/admin.ts` — `incomeCategories` write + `expenseCategories.isTransfer` write.
- `backend/src/app.ts` — mount `/api/bank-statements`.

**Frontend — create:**
- `frontend/src/accounts/BankStatementsPage.tsx` — upload → review/tag → commit → month view → handshake → export.
- `frontend/src/accounts/bankStatementApi.ts` — typed client for the routes.

**Frontend — modify:**
- `frontend/src/App.tsx` — route `/bank-statements`.
- `frontend/src/nav/navItems.ts` — "Bank Statements" entry (plant_manager, accountant).
- `frontend/src/admin/SystemAdminPage.tsx` — income-category editor + `isTransfer` on expense rows.
- `frontend/src/accounts/ExpensesPage.tsx` — client dropdown (SP1 polish).

---

## Task 1: Data model — `settings.incomeCategories` + `isTransfer` flag

**Files:**
- Modify: `backend/src/models/Organization.ts` (add `incomeCategories`, `expenseCategories.isTransfer`)
- Test: `backend/src/test-bank-statements.ts` (new)

**Interfaces:**
- Produces: `settings.incomeCategories: { key, label, active, isTransfer }[]`; `expenseCategories[].isTransfer: boolean`.

- [ ] **Step 1:** Read `backend/src/models/Organization.ts` around the `settings` block (`expenseCategories` is near line 74). Confirm the sub-schema shape.

- [ ] **Step 2: Write the failing test.** Create `backend/src/test-bank-statements.ts`:

```ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import Organization from './models/Organization'
import { as, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const acc = () => as({ uid: 'acc', roles: ['accountant'], orgId, displayName: 'Accountant' })
const miller = () => as({ uid: 'm', roles: ['miller'], orgId, displayName: 'Mel' })

beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('Organization accepts incomeCategories + expense isTransfer', async () => {
  await Organization.updateOne({ slug: orgId }, {
    $set: {
      'settings.incomeCategories': [{ key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false }],
      'settings.expenseCategories': [{ key: 'xfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
    },
  })
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.incomeCategories[0].key).toBe('client_receipts')
  expect(org.settings.expenseCategories[0].isTransfer).toBe(true)
})
```

- [ ] **Step 3: Run it to verify it fails.** `cd backend && npx vitest run src/test-bank-statements.ts`. Expected: FAIL — `incomeCategories`/`isTransfer` stripped by schema (assertions fail / undefined).

- [ ] **Step 4: Implement.** In `Organization.ts`, add `isTransfer: { type: Boolean, default: false }` to the `expenseCategories` array item sub-schema, and add alongside it:

```ts
incomeCategories: {
  type: [{
    key: String,
    label: String,
    active: { type: Boolean, default: true },
    isTransfer: { type: Boolean, default: false },  // inter-account transfers — excluded from net
  }],
  default: [],
},
```

- [ ] **Step 5: Run it to verify it passes.** `npx vitest run src/test-bank-statements.ts` → PASS. Then `npx tsc --noEmit` → clean.

- [ ] **Step 6: Commit.**
```bash
git add backend/src/models/Organization.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): income category chart + isTransfer flag on categories"
```

---

## Task 2: AI parse service (`bankStatementParse.ts`)

**Files:**
- Create: `backend/src/services/bankStatementParse.ts`
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Produces:
  - `interface ParsedStatementLine { date: string|null; description: string; counterparty: string|null; direction: 'in'|'out'; amount: number; suggestedCategory: string|null }`
  - `interface ParsedStatement { month: string|null; accountLabel: string|null; openingBalance: number|null; closingBalance: number|null; lines: ParsedStatementLine[] }`
  - `normalizeParsedStatement(raw: any): ParsedStatement` (pure)
  - `parseBankStatement(base64: string, mediaType: string): Promise<ParsedStatement>`

- [ ] **Step 1: Write the failing test** (append to `test-bank-statements.ts`):

```ts
import { normalizeParsedStatement } from './services/bankStatementParse'

test('normalizeParsedStatement shapes and cleans raw Claude output', () => {
  const out = normalizeParsedStatement({
    month: ' 2026-07 ', accountLabel: 'HDFC Current',
    openingBalance: '1000', closingBalance: 2500,
    lines: [
      { date: '2026-07-05', description: 'NEFT ACME', counterparty: ' Acme Foods ', direction: 'in', amount: '420000', suggestedCategory: 'Client receipts' },
      { date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'DEBIT', amount: 45000 }, // bad direction
      { description: 'no amount', direction: 'out' },                                                            // dropped
      { date: '2026-07-09', description: 'x', direction: 'out', amount: -22000 },                                // abs()
    ],
  })
  expect(out.month).toBe('2026-07')
  expect(out.openingBalance).toBe(1000)
  expect(out.lines).toHaveLength(3)
  expect(out.lines[0].counterparty).toBe('Acme Foods')
  expect(out.lines[1].direction).toBe('out') // DEBIT → out
  expect(out.lines[2].amount).toBe(22000)    // abs
})
```

- [ ] **Step 2: Run it to verify it fails.** `npx vitest run src/test-bank-statements.ts` → FAIL (`Cannot find module './services/bankStatementParse'`).

- [ ] **Step 3: Implement the service.** Create `backend/src/services/bankStatementParse.ts`:

```ts
import Anthropic from '@anthropic-ai/sdk'

export interface ParsedStatementLine {
  date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number; suggestedCategory: string | null
}
export interface ParsedStatement {
  month: string | null; accountLabel: string | null
  openingBalance: number | null; closingBalance: number | null
  lines: ParsedStatementLine[]
}

const str = (v: any): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const num = (v: any): number | null => { const n = Number(v); return Number.isFinite(n) ? n : null }
// Map a raw direction/credit-debit token to our 'in'|'out'. Credit = money in.
const dir = (v: any): 'in' | 'out' | null => {
  const s = String(v ?? '').toLowerCase()
  if (s === 'in' || s === 'credit' || s === 'cr') return 'in'
  if (s === 'out' || s === 'debit' || s === 'dr') return 'out'
  return null
}

// Pure: shape + clean whatever Claude returned. Extracted so it's testable without a network call.
export function normalizeParsedStatement(raw: any): ParsedStatement {
  const monthRaw = str(raw?.month)
  const month = monthRaw && /^\d{4}-\d{2}$/.test(monthRaw) ? monthRaw : null
  const lines: ParsedStatementLine[] = (raw?.lines ?? [])
    .map((l: any) => {
      const direction = dir(l?.direction)
      const amount = num(l?.amount)
      if (!direction || amount === null) return null
      return {
        date: str(l?.date), description: str(l?.description) ?? '',
        counterparty: str(l?.counterparty), direction,
        amount: Math.abs(Math.round(amount * 100) / 100),
        suggestedCategory: str(l?.suggestedCategory),
      }
    })
    .filter((l: ParsedStatementLine | null): l is ParsedStatementLine => l !== null)
  return { month, accountLabel: str(raw?.accountLabel), openingBalance: num(raw?.openingBalance), closingBalance: num(raw?.closingBalance), lines }
}

const INSTRUCTION = `Extract this bank statement. Return ONLY a JSON object, no prose:
{"month": "YYYY-MM"|null,               // the statement period
 "accountLabel": string|null,           // bank + account type if shown, e.g. "HDFC Current"
 "openingBalance": number|null,
 "closingBalance": number|null,
 "lines": [{"date": "YYYY-MM-DD"|null,
            "description": string,        // raw narration
            "counterparty": string|null,  // normalized payer/payee name, e.g. "ACME FOODS", "Landlord"
            "direction": "in"|"out",       // credit=in, debit=out
            "amount": number,              // positive rupees
            "suggestedCategory": string|null}]}  // your best-guess category label
Amounts are positive. Ignore running-balance columns for the amount. If a field is absent, use null.`

// Parse a bank statement (PDF or CSV) by handing it straight to Claude.
export async function parseBankStatement(base64: string, mediaType: string): Promise<ParsedStatement> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')
  const client = new Anthropic({ apiKey })
  const content: any[] = mediaType === 'application/pdf'
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }, { type: 'text', text: INSTRUCTION }]
    : [{ type: 'text', text: `CSV bank statement:\n\n${Buffer.from(base64, 'base64').toString('utf8')}\n\n${INSTRUCTION}` }]
  const resp = await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 8192, messages: [{ role: 'user', content }] })
  const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  return normalizeParsedStatement(JSON.parse(json))
}
```

- [ ] **Step 4: Run it to verify it passes.** `npx vitest run src/test-bank-statements.ts` → PASS. `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit.**
```bash
git add backend/src/services/bankStatementParse.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): AI parse service (normalize + parseBankStatement)"
```

---

## Task 3: Models `BankStatement`, `CounterpartyMapping`, `BankStatementParseCache`

**Files:**
- Create: `backend/src/models/BankStatement.ts`, `CounterpartyMapping.ts`, `BankStatementParseCache.ts`
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Produces: models `BankStatement` (collection `bankstatements`), `CounterpartyMapping`, `BankStatementParseCache`. Line subdoc fields: `date, description, counterparty, direction, amount, categoryKey, categoryLabel, isTransfer, source`.

- [ ] **Step 1: Write the failing test** (append):

```ts
import BankStatement from './models/BankStatement'
import CounterpartyMapping from './models/CounterpartyMapping'

test('BankStatement persists embedded lines + unique on (org,month,account)', async () => {
  await BankStatement.create({
    orgId, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 2000,
    status: 'committed', uploadedBy: 'pm',
    lines: [{ date: new Date('2026-07-05'), description: 'x', direction: 'in', amount: 420000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false, source: 'parsed' }],
  })
  await expect(BankStatement.create({ orgId, month: '2026-07', accountLabel: 'HDFC', uploadedBy: 'pm' }))
    .rejects.toThrow() // duplicate key
  await CounterpartyMapping.updateOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' },
    { $set: { categoryKey: 'client_receipts', categoryLabel: 'Client receipts', updatedBy: 'pm' } }, { upsert: true })
  const m = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' }).lean() as any
  expect(m.categoryKey).toBe('client_receipts')
})
```

- [ ] **Step 2: Run it to verify it fails.** → FAIL (`Cannot find module './models/BankStatement'`).

- [ ] **Step 3: Implement the three models.**

`backend/src/models/BankStatement.ts`:
```ts
import { Schema, model } from 'mongoose'

const LineSchema = new Schema({
  date: Date, description: { type: String, default: '' }, counterparty: { type: String, default: null },
  direction: { type: String, enum: ['in', 'out'], required: true }, amount: { type: Number, required: true },
  categoryKey: { type: String, default: null }, categoryLabel: { type: String, default: null },
  isTransfer: { type: Boolean, default: false },
  source: { type: String, enum: ['parsed', 'manual'], default: 'parsed' },
}, { _id: false })

const BankStatementSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  month: { type: String, required: true },        // 'YYYY-MM'
  accountLabel: { type: String, required: true },
  openingBalance: { type: Number, default: 0 }, closingBalance: { type: Number, default: 0 },
  status: { type: String, enum: ['draft', 'committed'], default: 'draft' },
  fileUrl: { type: String, default: null }, fileHash: { type: String, default: null },
  lines: { type: [LineSchema], default: [] },
  totalsByCategory: { type: Schema.Types.Mixed, default: {} },  // { in: {catKey: amt}, out: {catKey: amt} }
  uploadedBy: { type: String, required: true },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

BankStatementSchema.index({ orgId: 1, month: 1, accountLabel: 1 }, { unique: true })
export default model('BankStatement', BankStatementSchema)
```

`backend/src/models/CounterpartyMapping.ts`:
```ts
import { Schema, model } from 'mongoose'

// Remembered counterparty → category, so next month's upload lands pre-tagged. Reference data (never purged).
const CounterpartyMappingSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  counterpartyKey: { type: String, required: true },           // normalized: lowercased, trimmed
  direction: { type: String, enum: ['in', 'out'], required: true },
  categoryKey: { type: String, required: true }, categoryLabel: { type: String, default: '' },
  updatedBy: { type: String, default: '' },
}, { timestamps: true })

CounterpartyMappingSchema.index({ orgId: 1, counterpartyKey: 1, direction: 1 }, { unique: true })
export default model('CounterpartyMapping', CounterpartyMappingSchema)
```

`backend/src/models/BankStatementParseCache.ts`:
```ts
import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  date: { type: String, default: null }, description: { type: String, default: '' },
  counterparty: { type: String, default: null }, direction: String, amount: Number,
  suggestedCategory: { type: String, default: null },
}, { _id: false })

// Short-lived tamper-proof home for a parsed statement between /resolve and /commit. Commit reads
// amounts/dates from HERE, never from the request body.
const BankStatementParseCacheSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },
  month: { type: String, default: null }, accountLabel: { type: String, default: null },
  openingBalance: { type: Number, default: null }, closingBalance: { type: Number, default: null },
  parsedLines: { type: [ParsedLineSchema], default: [] },
  createdAt: { type: Date, default: Date.now },
})

BankStatementParseCacheSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
BankStatementParseCacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 60 * 60 })  // TTL: 2h
export default model('BankStatementParseCache', BankStatementParseCacheSchema)
```

- [ ] **Step 4: Run it to verify it passes.** → PASS. `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit.**
```bash
git add backend/src/models/BankStatement.ts backend/src/models/CounterpartyMapping.ts backend/src/models/BankStatementParseCache.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): BankStatement, CounterpartyMapping, ParseCache models"
```

---

## Task 4: Resolve + commit routes (tamper-proof, counterparty-tagged)

**Files:**
- Create: `backend/src/routes/bank-statements.ts`
- Modify: `backend/src/app.ts` (mount `/api/bank-statements`)
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Consumes: `parseBankStatement`/`normalizeParsedStatement` (Task 2), `pdfHash` from `services/poDedup`, `hasMoneyAccess` from `middleware/auth`, models from Task 3.
- Produces: `POST /api/bank-statements/resolve`, `POST /api/bank-statements/commit`.

**Note on parse mocking in tests:** the route calls `parseBankStatement` (network). Tests inject a fake by passing `dataBase64` that is CSV (mediaType `text/csv`) so no PDF network path is hit — but to avoid real API calls, mock the module with vitest at the top of the test:
```ts
import { vi } from 'vitest'
vi.mock('./services/bankStatementParse', async (orig) => {
  const actual = await orig() as any
  return { ...actual, parseBankStatement: vi.fn(async () => ({
    month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [
      { date: '2026-07-05', description: 'NEFT ACME', counterparty: 'Acme Foods', direction: 'in', amount: 420000, suggestedCategory: 'Client receipts' },
      { date: '2026-07-07', description: 'RENT', counterparty: 'Landlord', direction: 'out', amount: 45000, suggestedCategory: 'Rent' },
    ],
  })) }
})
```

- [ ] **Step 1: Write the failing resolve+commit test** (append; put the `vi.mock` at the top of the file, above imports that use it):

```ts
import BankStatementParseCache from './models/BankStatementParseCache'

const A_CSV = Buffer.from('date,desc,amt\n2026-07-05,NEFT ACME,420000').toString('base64')

test('resolve caches parse + pre-applies mappings; commit writes from cache (tamper-proof)', async () => {
  // A remembered mapping should pre-tag the ACME line on resolve.
  await CounterpartyMapping.updateOne({ orgId, counterpartyKey: 'acme foods', direction: 'in' },
    { $set: { categoryKey: 'client_receipts', categoryLabel: 'Client receipts', updatedBy: 'pm' } }, { upsert: true })

  const r = await acc().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(200)
  expect(r.body.fileHash).toBeTruthy()
  const acme = r.body.lines.find((l: any) => l.counterparty === 'Acme Foods')
  expect(acme.categoryKey).toBe('client_receipts')  // pre-applied from memory

  const cached = await BankStatementParseCache.findOne({ orgId, fileHash: r.body.fileHash }).lean() as any
  expect(cached.parsedLines).toHaveLength(2)

  // Commit: body tries to tamper the amount (99) — must be ignored; cache value (420000) wins.
  const c = await acc().post('/api/bank-statements/commit').send({
    fileHash: r.body.fileHash, month: '2026-07', accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000,
    lines: [{ index: 0, categoryKey: 'client_receipts', amount: 99 }, { index: 1, categoryKey: 'rent' }],
  })
  expect(c.status).toBe(200)
  const stmt = await BankStatement.findOne({ orgId, month: '2026-07', accountLabel: 'HDFC' }).lean() as any
  expect(stmt.status).toBe('committed')
  expect(stmt.lines[0].amount).toBe(420000)               // NOT 99 — cache wins
  expect(stmt.lines[0].categoryKey).toBe('client_receipts')
  expect(stmt.totalsByCategory.in.client_receipts).toBe(420000)
  // New mapping learned for the rent counterparty.
  const learned = await CounterpartyMapping.findOne({ orgId, counterpartyKey: 'landlord', direction: 'out' }).lean() as any
  expect(learned.categoryKey).toBe('rent')
  // Parse cache cleared after commit.
  expect(await BankStatementParseCache.findOne({ orgId, fileHash: r.body.fileHash })).toBeNull()
})

test('miller cannot resolve (403)', async () => {
  const r = await miller().post('/api/bank-statements/resolve').send({ dataBase64: A_CSV, mediaType: 'text/csv' })
  expect(r.status).toBe(403)
})
```

- [ ] **Step 2: Run it to verify it fails.** → FAIL (route not mounted → 404, not 200/403).

- [ ] **Step 3: Implement the route.** Create `backend/src/routes/bank-statements.ts`:

```ts
import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { pdfHash } from '../services/poDedup'
import { parseBankStatement } from '../services/bankStatementParse'
import BankStatement from '../models/BankStatement'
import CounterpartyMapping from '../models/CounterpartyMapping'
import BankStatementParseCache from '../models/BankStatementParseCache'
import Organization from '../models/Organization'

const router = Router()
const cpKey = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase()

// Phase 1: parse once, cache the parse (authoritative for commit), pre-apply remembered mappings.
router.post('/resolve', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  const mediaType = req.body?.mediaType === 'application/pdf' ? 'application/pdf' : 'text/csv'
  const fileUrl = typeof req.body?.fileUrl === 'string' ? req.body.fileUrl : null
  if (!dataBase64) return res.status(400).json({ error: 'no_file' })
  if (fileUrl && !fileUrl.includes(`/bank-statements%2F${orgId}%2F`) && !fileUrl.includes(`/bank-statements/${orgId}/`)) {
    return res.status(400).json({ error: 'bad_file_url' })
  }
  const fileHash = pdfHash(dataBase64)
  try {
    const parsed = await parseBankStatement(dataBase64, mediaType)
    await BankStatementParseCache.updateOne({ orgId, fileHash }, { $set: {
      fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance,
      parsedLines: parsed.lines, createdAt: new Date(),
    } }, { upsert: true })
    // Pre-apply remembered mappings by (counterparty, direction).
    const maps = await CounterpartyMapping.find({ orgId }).lean() as any[]
    const byKey = new Map(maps.map(m => [`${m.counterpartyKey}|${m.direction}`, m]))
    const lines = parsed.lines.map((l, index) => {
      const m = byKey.get(`${cpKey(l.counterparty)}|${l.direction}`)
      return { index, ...l, categoryKey: m?.categoryKey ?? null, categoryLabel: m?.categoryLabel ?? l.suggestedCategory ?? null }
    })
    res.json({ fileHash, fileUrl, month: parsed.month, accountLabel: parsed.accountLabel,
      openingBalance: parsed.openingBalance, closingBalance: parsed.closingBalance, lines })
  } catch (err) {
    console.error('[bank-statement resolve]', err)
    res.status(400).json({ error: 'statement_parse_failed' })
  }
})

// Phase 2: commit reviewed rows. Amounts/dates come from the CACHE (not body) → tamper-proof.
router.post('/commit', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const fileHash = String(req.body?.fileHash ?? '')
  const month = /^\d{4}-\d{2}$/.test(String(req.body?.month)) ? String(req.body.month) : ''
  const accountLabel = String(req.body?.accountLabel ?? '').trim().slice(0, 120)
  if (!fileHash || !month || !accountLabel) return res.status(400).json({ error: 'bad_request' })
  try {
    const cached = await BankStatementParseCache.findOne({ orgId, fileHash }).lean() as any
    if (!cached) return res.status(409).json({ error: 'parse_expired' })
    const org = await Organization.findOne({ slug: orgId }).select('settings').lean() as any
    const isTest = org?.settings?.mode === 'pilot'
    // Category chart for isTransfer lookup (income + expense).
    const cats = new Map<string, { label: string; isTransfer: boolean }>()
    for (const c of (org?.settings?.incomeCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    for (const c of (org?.settings?.expenseCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })

    const tagByIndex = new Map<number, string>()
    for (const t of (Array.isArray(req.body?.lines) ? req.body.lines : [])) {
      if (Number.isInteger(t?.index) && typeof t?.categoryKey === 'string') tagByIndex.set(t.index, t.categoryKey)
    }
    // Build lines from CACHE; only the category comes from the body.
    const lines = (cached.parsedLines as any[]).map((p, index) => {
      const categoryKey = tagByIndex.get(index) ?? null
      const cat = categoryKey ? cats.get(categoryKey) : undefined
      return {
        date: p.date ? new Date(p.date) : null, description: p.description ?? '',
        counterparty: p.counterparty ?? null, direction: p.direction, amount: p.amount,
        categoryKey, categoryLabel: cat?.label ?? null, isTransfer: cat?.isTransfer ?? false, source: 'parsed',
      }
    })
    // Server-recomputed per-category totals.
    const totalsByCategory: any = { in: {}, out: {} }
    for (const l of lines) {
      if (!l.categoryKey) continue
      const side = totalsByCategory[l.direction]
      side[l.categoryKey] = Math.round(((side[l.categoryKey] ?? 0) + l.amount) * 100) / 100
    }
    const opening = Number(cached.openingBalance) || 0, closing = Number(cached.closingBalance) || 0
    const stmt = await BankStatement.findOneAndUpdate(
      { orgId, month, accountLabel },
      { $set: { openingBalance: opening, closingBalance: closing, status: 'committed',
        fileUrl: cached.fileUrl ?? null, fileHash, lines, totalsByCategory, uploadedBy: res.locals.uid, isTest } },
      { upsert: true, new: true },
    )
    // Learn mappings from the confirmed tags.
    for (const l of lines) {
      if (!l.categoryKey || !l.counterparty) continue
      await CounterpartyMapping.updateOne(
        { orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } },
        { upsert: true },
      )
    }
    await BankStatementParseCache.deleteOne({ orgId, fileHash })
    res.json({ ok: true, id: stmt._id })
  } catch (err) {
    console.error('[bank-statement commit]', err)
    res.status(400).json({ error: 'statement_commit_failed' })
  }
})

export default router
```

- [ ] **Step 4: Mount the router.** In `backend/src/app.ts`, mirror the existing route mounts:
```ts
import bankStatementsRouter from './routes/bank-statements'
// ...alongside the other app.use('/api/...') lines:
app.use('/api/bank-statements', bankStatementsRouter)
```

- [ ] **Step 5: Run it to verify it passes.** `npx vitest run src/test-bank-statements.ts` → PASS (resolve, commit tamper-proof, 403). `npx tsc --noEmit` → clean.

- [ ] **Step 6: Commit.**
```bash
git add backend/src/routes/bank-statements.ts backend/src/app.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): resolve+commit routes (tamper-proof, counterparty memory)"
```

---

## Task 5: Month aggregate + sanity line + handshake + list/get/retag

**Files:**
- Create: `backend/src/services/bankStatementAggregate.ts`
- Modify: `backend/src/routes/bank-statements.ts` (add `GET /`, `GET /:id`, `PATCH /:id/lines`, `POST /handshake`)
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Consumes: `BankStatement`, `AccountEntry`, `Organization`.
- Produces:
  - `computeMonthAggregate(orgId, month): Promise<{ accounts, byCategory, bankNet, mflowNet, delta, match, closingSum }>`
  - `GET /api/bank-statements?month=`, `GET /api/bank-statements/:id`, `PATCH /api/bank-statements/:id/lines`, `POST /api/bank-statements/handshake?month=`.

**Sanity math (cash basis via `settledAt`):** `bankNet = Σ(in, !isTransfer) − Σ(out, !isTransfer)` across committed accounts. `mflowNet = Σ(settled receivables settledAt∈month) − Σ(settled payables settledAt∈month)`. `match = |delta| ≤ max(0.05·|bankNet|, 1000)`.

- [ ] **Step 1: Write the failing test** (append):

```ts
import AccountEntry from './models/AccountEntry'

async function commitStmt(account: string, opening: number, closing: number, lines: any[]) {
  await BankStatement.create({ orgId, month: '2026-07', accountLabel: account, openingBalance: opening,
    closingBalance: closing, status: 'committed', uploadedBy: 'pm', lines,
    totalsByCategory: { in: {}, out: {} } })
}

test('month aggregate: transfers excluded from net; handshake sums closings', async () => {
  await commitStmt('HDFC', 1000, 466000, [
    { direction: 'in', amount: 420000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts', isTransfer: false },
    { direction: 'out', amount: 45000, categoryKey: 'rent', categoryLabel: 'Rent', isTransfer: false },
    { direction: 'out', amount: 100000, categoryKey: 'xfer', categoryLabel: 'Transfer', isTransfer: true }, // excluded
  ])
  await commitStmt('ICICI', 0, 100000, [
    { direction: 'in', amount: 100000, categoryKey: 'xfer', categoryLabel: 'Transfer', isTransfer: true },  // excluded
  ])
  // MFlow money-in: a settled receivable in July.
  await AccountEntry.create({ orgId, type: 'receivable', source: { kind: 'challan', id: new mongoose.Types.ObjectId() },
    amount: 420000, status: 'settled', settledAt: new Date('2026-07-10') })
  await AccountEntry.create({ orgId, type: 'payable', source: { kind: 'expense', id: new mongoose.Types.ObjectId() },
    amount: 45000, status: 'settled', settledAt: new Date('2026-07-08') })

  const g = await acc().get('/api/bank-statements?month=2026-07')
  expect(g.status).toBe(200)
  expect(g.body.bankNet).toBe(375000)   // 420000 - 45000 (transfers dropped)
  expect(g.body.mflowNet).toBe(375000)  // 420000 - 45000
  expect(g.body.match).toBe(true)
  expect(g.body.closingSum).toBe(566000) // 466000 + 100000

  const h = await acc().post('/api/bank-statements/handshake?month=2026-07')
  expect(h.status).toBe(200)
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.cashOnHand).toBe(566000)
})
```

- [ ] **Step 2: Run it to verify it fails.** → FAIL (`GET /` returns 404 or missing fields).

- [ ] **Step 3: Implement the aggregate service.** Create `backend/src/services/bankStatementAggregate.ts`:

```ts
import BankStatement from '../models/BankStatement'
import AccountEntry from '../models/AccountEntry'

const r2 = (n: number) => Math.round(n * 100) / 100

export async function computeMonthAggregate(orgId: string, month: string) {
  const stmts = await BankStatement.find({ orgId, month, status: 'committed' }).lean() as any[]
  let inSum = 0, outSum = 0, closingSum = 0
  const byCategory: { in: Record<string, { label: string; amount: number }>; out: Record<string, { label: string; amount: number }> } = { in: {}, out: {} }
  const accounts = stmts.map(s => ({ accountLabel: s.accountLabel, openingBalance: s.openingBalance, closingBalance: s.closingBalance }))
  for (const s of stmts) {
    closingSum += Number(s.closingBalance) || 0
    for (const l of (s.lines ?? [])) {
      if (l.isTransfer) continue                     // transfers excluded from net + category rollup
      const amt = Number(l.amount) || 0
      if (l.direction === 'in') inSum += amt; else outSum += amt
      if (l.categoryKey) {
        const side = byCategory[l.direction as 'in' | 'out']
        const cur = side[l.categoryKey] ?? { label: l.categoryLabel ?? l.categoryKey, amount: 0 }
        cur.amount = r2(cur.amount + amt); side[l.categoryKey] = cur
      }
    }
  }
  const bankNet = r2(inSum - outSum)

  // MFlow net (cash basis): settled receivables − settled payables, settledAt within the month.
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)
  const settled = await AccountEntry.find({ orgId, status: 'settled', settledAt: { $gte: start, $lt: end } })
    .select('type amount').lean() as any[]
  let arIn = 0, apOut = 0
  for (const e of settled) { if (e.type === 'receivable') arIn += Number(e.amount) || 0; else apOut += Number(e.amount) || 0 }
  const mflowNet = r2(arIn - apOut)
  const delta = r2(bankNet - mflowNet)
  const match = Math.abs(delta) <= Math.max(0.05 * Math.abs(bankNet), 1000)
  return { month, accounts, byCategory, inSum: r2(inSum), outSum: r2(outSum), bankNet, mflowNet, delta, match, closingSum: r2(closingSum) }
}
```

- [ ] **Step 4: Add the routes** in `backend/src/routes/bank-statements.ts` (import `computeMonthAggregate`, `AccountEntry` not needed here):

```ts
import { computeMonthAggregate } from '../services/bankStatementAggregate'

// Month view: committed statements + aggregate + sanity line.
router.get('/', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  if (!month) return res.status(400).json({ error: 'bad_month' })
  const agg = await computeMonthAggregate(res.locals.orgId, month)
  res.json(agg)
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  const s = await BankStatement.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean()
  if (!s) return res.status(404).json({ error: 'not_found' })
  res.json({ statement: s })
})

// Retag lines on an already-committed statement (re-derive totals + refresh mappings).
router.patch('/:id/lines', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not_found' })
  try {
    const s = await BankStatement.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!s) return res.status(404).json({ error: 'not_found' })
    const org = await Organization.findOne({ slug: res.locals.orgId }).select('settings').lean() as any
    const cats = new Map<string, { label: string; isTransfer: boolean }>()
    for (const c of (org?.settings?.incomeCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    for (const c of (org?.settings?.expenseCategories ?? [])) cats.set(c.key, { label: c.label, isTransfer: !!c.isTransfer })
    const tagByIndex = new Map<number, string>()
    for (const t of (Array.isArray(req.body?.lines) ? req.body.lines : [])) {
      if (Number.isInteger(t?.index) && typeof t?.categoryKey === 'string') tagByIndex.set(t.index, t.categoryKey)
    }
    const lines = (s.get('lines') as any[]).map((l, index) => {
      if (!tagByIndex.has(index)) return l
      const categoryKey = tagByIndex.get(index)!
      const cat = cats.get(categoryKey)
      return { ...(l.toObject ? l.toObject() : l), categoryKey, categoryLabel: cat?.label ?? null, isTransfer: cat?.isTransfer ?? false }
    })
    const totalsByCategory: any = { in: {}, out: {} }
    for (const l of lines) { if (!l.categoryKey) continue; const side = totalsByCategory[l.direction]; side[l.categoryKey] = Math.round(((side[l.categoryKey] ?? 0) + l.amount) * 100) / 100 }
    s.set('lines', lines); s.set('totalsByCategory', totalsByCategory)
    await s.save()
    for (const l of lines) {
      if (!l.categoryKey || !l.counterparty) continue
      await CounterpartyMapping.updateOne({ orgId: res.locals.orgId, counterpartyKey: cpKey(l.counterparty), direction: l.direction },
        { $set: { categoryKey: l.categoryKey, categoryLabel: l.categoryLabel ?? '', updatedBy: res.locals.uid } }, { upsert: true })
    }
    res.json({ ok: true })
  } catch (err) { console.error('[bank-statement retag]', err); res.status(400).json({ error: 'statement_retag_failed' }) }
})

// Handshake: re-zero cash-on-hand to the summed closing balances for the month.
router.post('/handshake', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  if (!month) return res.status(400).json({ error: 'bad_month' })
  const stmts = await BankStatement.find({ orgId: res.locals.orgId, month, status: 'committed' }).select('closingBalance').lean() as any[]
  if (!stmts.length) return res.status(409).json({ error: 'no_statements' })
  const closingSum = Math.round(stmts.reduce((s, x) => s + (Number(x.closingBalance) || 0), 0) * 100) / 100
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const asOf = new Date(start.getFullYear(), start.getMonth() + 1, 0) // last day of month
  await Organization.findOneAndUpdate({ slug: res.locals.orgId },
    { $set: { 'settings.cashOnHand': closingSum, 'settings.cashOnHandAsOf': asOf } })
  res.json({ ok: true, cashOnHand: closingSum, asOf: asOf.toISOString() })
})
```

- [ ] **Step 5: Run it to verify it passes.** → PASS. `npx tsc --noEmit` → clean.

- [ ] **Step 6: Commit.**
```bash
git add backend/src/services/bankStatementAggregate.ts backend/src/routes/bank-statements.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): month aggregate + sanity line + handshake + retag"
```

---

## Task 6: Exports — summary + ledger, PDF + CSV

**Files:**
- Create: `backend/src/services/bankStatementExport.ts`
- Modify: `backend/src/routes/bank-statements.ts` (add `GET /export`)
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Consumes: `computeMonthAggregate` (Task 5), `BankStatement`, PDFKit + `pdfPrimitives` (`sectionBar`, `tableRow`, `D`, `N`).
- Produces: `buildSummaryCsv(agg): string`, `buildLedgerCsv(statements): string`, `streamSummaryPdf(res, agg)`, `streamLedgerPdf(res, month, statements)`. Route `GET /api/bank-statements/export?month=&kind=summary|ledger&format=pdf|csv`.

Verify `pdfPrimitives` exports before writing PDF code: `grep -n "export" backend/src/services/pdfPrimitives.ts` (expect `sectionBar`, `kv`, `tableRow`, `D`, `N`, `PH`). Use only helpers that exist; fall back to raw `doc.text`/`doc.rect` for any missing one.

- [ ] **Step 1: Write the failing test** (append; CSV is deterministic so assert on it):

```ts
import { buildSummaryCsv, buildLedgerCsv } from './services/bankStatementExport'

test('CSV exports carry category summary + ledger rows', () => {
  const agg = { month: '2026-07',
    accounts: [{ accountLabel: 'HDFC', openingBalance: 1000, closingBalance: 466000 }],
    byCategory: { in: { client_receipts: { label: 'Client receipts', amount: 420000 } }, out: { rent: { label: 'Rent', amount: 45000 } } },
    inSum: 420000, outSum: 45000, bankNet: 375000, mflowNet: 375000, delta: 0, match: true, closingSum: 466000 }
  const sc = buildSummaryCsv(agg as any)
  expect(sc).toContain('Client receipts')
  expect(sc).toContain('420000')
  expect(sc).toContain('Closing balance')

  const lc = buildLedgerCsv([{ accountLabel: 'HDFC', lines: [
    { date: new Date('2026-07-05'), description: 'NEFT ACME', counterparty: 'Acme Foods', direction: 'in', amount: 420000, categoryLabel: 'Client receipts', isTransfer: false },
  ] }] as any)
  expect(lc.split('\n')[0]).toContain('Date,Account,Description')
  expect(lc).toContain('Acme Foods')
})
```

- [ ] **Step 2: Run it to verify it fails.** → FAIL (module missing).

- [ ] **Step 3: Implement the export service.** Create `backend/src/services/bankStatementExport.ts`:

```ts
import PDFDocument from 'pdfkit'
import type { Response } from 'express'
import { sectionBar, D, N } from './pdfPrimitives'

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const csvRow = (cells: unknown[]) => cells.map(csvCell).join(',')

export function buildSummaryCsv(agg: any): string {
  const rows: string[] = [`Bank statement summary,${agg.month}`, '', 'Direction,Category,Amount']
  for (const [key, v] of Object.entries(agg.byCategory.in)) rows.push(csvRow(['IN', (v as any).label, (v as any).amount]))
  for (const [key, v] of Object.entries(agg.byCategory.out)) rows.push(csvRow(['OUT', (v as any).label, (v as any).amount]))
  rows.push('', csvRow(['', 'Total in', agg.inSum]), csvRow(['', 'Total out', agg.outSum]),
    csvRow(['', 'Bank net (excl transfers)', agg.bankNet]), csvRow(['', 'MFlow net', agg.mflowNet]),
    csvRow(['', 'Delta', agg.delta]), csvRow(['', 'Approx match', agg.match ? 'YES' : 'NO']))
  rows.push('', 'Account,Opening,Closing')
  for (const a of agg.accounts) rows.push(csvRow([a.accountLabel, a.openingBalance, a.closingBalance]))
  rows.push(csvRow(['Closing balance (sum)', '', agg.closingSum]))
  return rows.join('\n')
}

export function buildLedgerCsv(statements: any[]): string {
  const rows: string[] = ['Date,Account,Description,Counterparty,Direction,Amount,Category,Transfer']
  for (const s of statements) for (const l of (s.lines ?? [])) {
    const d = l.date ? new Date(l.date).toISOString().slice(0, 10) : ''
    rows.push(csvRow([d, s.accountLabel, l.description, l.counterparty ?? '', l.direction, l.amount, l.categoryLabel ?? '', l.isTransfer ? 'yes' : '']))
  }
  return rows.join('\n')
}

export function streamSummaryPdf(res: Response, agg: any): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="statement-${agg.month}-summary.pdf"`)
  doc.pipe(res)
  const L = doc.page.margins.left, W = doc.page.width - L * 2
  doc.fontSize(16).font('Helvetica-Bold').text(`Bank Statement — ${agg.month}`, L, doc.y)
  doc.moveDown(0.5)
  sectionBar(doc, 'MONEY IN', L, doc.y, W); doc.moveDown(1)
  for (const v of Object.values(agg.byCategory.in)) doc.font('Helvetica').fontSize(9).text(`${D((v as any).label)}   ₹${N((v as any).amount)}`, L, doc.y)
  doc.moveDown(0.5); sectionBar(doc, 'MONEY OUT', L, doc.y, W); doc.moveDown(1)
  for (const v of Object.values(agg.byCategory.out)) doc.font('Helvetica').fontSize(9).text(`${D((v as any).label)}   ₹${N((v as any).amount)}`, L, doc.y)
  doc.moveDown(0.5); sectionBar(doc, 'NET & HANDSHAKE', L, doc.y, W); doc.moveDown(1)
  doc.font('Helvetica').fontSize(9)
  doc.text(`Bank net (excl transfers): ₹${N(agg.bankNet)}`, L)
  doc.text(`MFlow net: ₹${N(agg.mflowNet)}   ·   Δ ₹${N(agg.delta)}   ·   ${agg.match ? 'approx match ✓' : 'mismatch ⚠'}`, L)
  doc.text(`Closing balance (sum of accounts): ₹${N(agg.closingSum)}`, L)
  doc.end()
}

export function streamLedgerPdf(res: Response, month: string, statements: any[]): void {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-ledger.pdf"`)
  doc.pipe(res)
  const L = doc.page.margins.left
  doc.fontSize(16).font('Helvetica-Bold').text(`Bank Statement Ledger — ${month}`, L, doc.y); doc.moveDown(0.5)
  doc.fontSize(8).font('Helvetica')
  for (const s of statements) {
    doc.font('Helvetica-Bold').fontSize(9).text(s.accountLabel, L); doc.font('Helvetica').fontSize(8)
    for (const l of (s.lines ?? [])) {
      const d = l.date ? new Date(l.date).toISOString().slice(0, 10) : '—'
      doc.text(`${d}  ${l.direction === 'in' ? '+' : '−'}₹${N(l.amount)}  ${D(l.categoryLabel)}  ${D(l.counterparty)}  ${D(l.description)}`, L, doc.y, { width: doc.page.width - L * 2 })
    }
    doc.moveDown(0.5)
  }
  doc.end()
}
```

- [ ] **Step 4: Add the export route** in `backend/src/routes/bank-statements.ts`:

```ts
import { buildSummaryCsv, buildLedgerCsv, streamSummaryPdf, streamLedgerPdf } from '../services/bankStatementExport'

router.get('/export', requireAuth, async (req, res) => {
  if (!hasMoneyAccess(res)) return res.status(403).json({ error: 'forbidden' })
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : ''
  const kind = req.query.kind === 'ledger' ? 'ledger' : 'summary'
  const format = req.query.format === 'pdf' ? 'pdf' : 'csv'
  if (!month) return res.status(400).json({ error: 'bad_month' })
  if (kind === 'summary') {
    const agg = await computeMonthAggregate(res.locals.orgId, month)
    if (format === 'pdf') return streamSummaryPdf(res, agg)
    res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-summary.csv"`)
    return res.send(buildSummaryCsv(agg))
  }
  const stmts = await BankStatement.find({ orgId: res.locals.orgId, month, status: 'committed' }).lean()
  if (format === 'pdf') return streamLedgerPdf(res, month, stmts as any[])
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', `attachment; filename="statement-${month}-ledger.csv"`)
  res.send(buildLedgerCsv(stmts as any[]))
})
```

**Route ordering:** define `GET /export` **before** `GET /:id` so `/export` isn't captured as an `:id`. (Same reason `/monthly-totals` precedes `/:id` in `expenses.ts`.)

- [ ] **Step 5: Run it to verify it passes.** → PASS. `npx tsc --noEmit` → clean.

- [ ] **Step 6: Commit.**
```bash
git add backend/src/services/bankStatementExport.ts backend/src/routes/bank-statements.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): summary + ledger exports (PDF + CSV)"
```

---

## Task 7: Income-category config (admin) + `isTransfer` on expense categories + seed

**Files:**
- Modify: `backend/src/routes/admin.ts` (`incomeCategories` write; `expenseCategories.isTransfer` persist; expose in the config GET)
- Create: `backend/src/seed-income-categories.ts`
- Test: `backend/src/test-bank-statements.ts`

**Interfaces:**
- Consumes: `requirePlantManager` (existing in `admin.ts`).
- Produces: `PATCH /api/admin/scheduling-config` accepts `incomeCategories` + `expenseCategories[].isTransfer`; `GET /api/admin/scheduling-config` returns `incomeCategories`.

- [ ] **Step 1: Write the failing test** (append):

```ts
test('admin persists incomeCategories + expense isTransfer; accountant blocked', async () => {
  const ok = await pm().patch('/api/admin/scheduling-config').send({
    incomeCategories: [{ label: 'Client receipts', active: true, isTransfer: false }, { label: 'Inter-account transfer', isTransfer: true }],
    expenseCategories: [{ key: 'rent', label: 'Rent', usableFor: ['expense'], costType: 'overhead', isTransfer: false },
      { key: 'xfer', label: 'Inter-account transfer', usableFor: ['expense'], costType: 'excluded', isTransfer: true }],
  })
  expect(ok.status).toBe(200)
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  expect(org.settings.incomeCategories.find((c: any) => c.key === 'inter_account_transfer').isTransfer).toBe(true)
  expect(org.settings.expenseCategories.find((c: any) => c.key === 'xfer').isTransfer).toBe(true)

  const denied = await acc().patch('/api/admin/scheduling-config').send({ incomeCategories: [] })
  expect(denied.status).toBe(403)
})
```

- [ ] **Step 2: Run it to verify it fails.** → FAIL (`incomeCategories` not persisted; `isTransfer` stripped from expense write).

- [ ] **Step 3: Implement.** In `backend/src/routes/admin.ts`:

  (a) In the `expenseCategories` write block (around line 120), add `isTransfer` to the built category object:
```ts
const isTransfer = c?.isTransfer === true
cats.push({ key, label, active: c?.active !== false, usableFor: usableFor.length ? usableFor : ['expense'], costType, isTransfer })
```

  (b) Add a sibling block for income categories (after the `expenseCategories` block):
```ts
if (body.incomeCategories !== undefined) {
  if (!Array.isArray(body.incomeCategories) || body.incomeCategories.length > 100) return res.status(400).json({ error: 'invalid_categories' })
  const seen = new Set<string>()
  const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  const cats: { key: string; label: string; active: boolean; isTransfer: boolean }[] = []
  for (const c of body.incomeCategories as any[]) {
    const label = String(c?.label ?? '').trim().slice(0, 80)
    if (!label) return res.status(400).json({ error: 'invalid_categories' })
    const key = slug(String(c?.key ?? '')) || slug(label)
    if (!key || seen.has(key)) return res.status(400).json({ error: 'invalid_categories' })
    seen.add(key)
    cats.push({ key, label, active: c?.active !== false, isTransfer: c?.isTransfer === true })
  }
  set['settings.incomeCategories'] = cats
}
```

  (c) In `GET /scheduling-config` (around line 42), add `incomeCategories: (s?.incomeCategories ?? [])` to the returned object.

- [ ] **Step 4: Run it to verify it passes.** → PASS. `npx tsc --noEmit` → clean.

- [ ] **Step 5: Write the seed script.** Create `backend/src/seed-income-categories.ts` (idempotent, per-org, scoped):

```ts
import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

const INCOME = [
  { key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false },
  { key: 'other_income', label: 'Other income', active: true, isTransfer: false },
  { key: 'capital_loan_in', label: 'Capital / Loan in', active: true, isTransfer: false },
  { key: 'interest', label: 'Interest', active: true, isTransfer: false },
  { key: 'inter_account_transfer', label: 'Inter-account transfer', active: true, isTransfer: true },
]

async function main() {
  const orgId = process.argv[2]
  const force = process.argv.includes('--force')
  if (!orgId) { console.error('usage: ts-node src/seed-income-categories.ts <orgId> [--force]'); process.exit(1) }
  await connectDB()
  const org = await Organization.findOne({ slug: orgId }) as any
  if (!org) { console.error('org not found:', orgId); process.exit(1) }
  const existing = org.settings?.incomeCategories ?? []
  if (existing.length && !force) { console.log(`incomeCategories already set (${existing.length}); use --force to overwrite`); process.exit(0) }
  org.set('settings.incomeCategories', INCOME)
  // Ensure a transfer expense category exists too (for the out-side of inter-account transfers).
  const exp = org.settings?.expenseCategories ?? []
  if (!exp.some((c: any) => c.isTransfer)) {
    org.set('settings.expenseCategories', [...exp, { key: 'inter_account_transfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }])
  }
  await org.save()
  console.log(`Seeded ${INCOME.length} income categories for ${orgId}`)
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 6: Commit.**
```bash
git add backend/src/routes/admin.ts backend/src/seed-income-categories.ts backend/src/test-bank-statements.ts
git commit -m "feat(bank-statement): income-category config + isTransfer write + seed script"
```

---

## Task 8: Frontend plumbing — API client, upload helper, storage rule, nav, route

**Files:**
- Create: `frontend/src/accounts/bankStatementApi.ts`
- Modify: `frontend/src/photos/uploadPhoto.ts` (add `uploadBankStatementFile`)
- Modify: `storage.rules` (add `bank-statements/{orgId}/…` block)
- Modify: `frontend/src/nav/navItems.ts` (Bank Statements entry)
- Modify: `frontend/src/App.tsx` (route `/bank-statements`)
- Create (shell): `frontend/src/accounts/BankStatementsPage.tsx` (minimal, fleshed out in Task 9)

**Interfaces:**
- Produces: `bankStatementApi` fns; `uploadBankStatementFile(file, orgId)`; route `/bank-statements`.

- [ ] **Step 1: API client.** Create `frontend/src/accounts/bankStatementApi.ts`:

```ts
import { apiGet, apiPost, apiPatch } from '../api/client'

export interface ResolvedLine {
  index: number; date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number; suggestedCategory: string | null
  categoryKey: string | null; categoryLabel: string | null
}
export interface ResolveResult {
  fileHash: string; fileUrl: string | null; month: string | null; accountLabel: string | null
  openingBalance: number | null; closingBalance: number | null; lines: ResolvedLine[]
}
export interface MonthAggregate {
  month: string
  accounts: { accountLabel: string; openingBalance: number; closingBalance: number }[]
  byCategory: { in: Record<string, { label: string; amount: number }>; out: Record<string, { label: string; amount: number }> }
  inSum: number; outSum: number; bankNet: number; mflowNet: number; delta: number; match: boolean; closingSum: number
}

export const resolveStatement = (dataBase64: string, mediaType: string, fileUrl?: string | null) =>
  apiPost<ResolveResult>('/bank-statements/resolve', { dataBase64, mediaType, fileUrl })
export const commitStatement = (body: { fileHash: string; month: string; accountLabel: string; openingBalance: number; closingBalance: number; lines: { index: number; categoryKey: string }[] }) =>
  apiPost<{ ok: boolean; id: string }>('/bank-statements/commit', body)
export const fetchMonthAggregate = (month: string) => apiGet<MonthAggregate>(`/bank-statements?month=${month}`)
export const retagStatement = (id: string, lines: { index: number; categoryKey: string }[]) =>
  apiPatch(`/bank-statements/${id}/lines`, { lines })
export const runHandshake = (month: string) => apiPost<{ ok: boolean; cashOnHand: number; asOf: string }>(`/bank-statements/handshake?month=${month}`)
export const exportUrl = (month: string, kind: 'summary' | 'ledger', format: 'pdf' | 'csv') =>
  `/bank-statements/export?month=${month}&kind=${kind}&format=${format}`
```

- [ ] **Step 2: Upload helper.** In `frontend/src/photos/uploadPhoto.ts`, add:
```ts
/** Bank statement file (PDF/CSV) archived under bank-statements/{orgId}/… — returns the download URL. */
export const uploadBankStatementFile = (file: File, orgId: string) => uploadPhoto(file, orgId, 'bank-statements')
```

- [ ] **Step 3: Storage rule.** In `storage.rules`, add a per-prefix block mirroring the existing `grn` block (find `match /grn/{orgId}/` and copy its shape) for `bank-statements`:
```
match /bank-statements/{orgId}/{allPaths=**} {
  allow read, write: if request.auth != null && request.auth.token.orgId == orgId;
}
```
(Match the exact condition style used by the neighboring `grn` block — copy it verbatim, swapping the prefix.)

- [ ] **Step 4: Nav.** In `frontend/src/nav/navItems.ts`, add under the `Dashboards` section next to Cash Flow:
```ts
{ label: 'Bank Statements', path: '/bank-statements', icon: Receipt, roles: ['plant_manager', 'accountant'] },
```
(`Receipt` is already imported; reuse it.)

- [ ] **Step 5: Route + page shell.** Create `frontend/src/accounts/BankStatementsPage.tsx`:
```tsx
export default function BankStatementsPage() {
  return <div className="p-4"><h1 className="text-xl font-semibold">Bank Statements</h1></div>
}
```
In `frontend/src/App.tsx`, add the lazy import + route mirroring the `/expenses` route:
```tsx
const BankStatementsPage = lazy(() => import('./accounts/BankStatementsPage'))
// ...within the routes:
<Route path="/bank-statements" element={<BankStatementsPage />} />
```
(Match the exact route-guard wrapper the sibling `/accounts` and `/expenses` routes use.)

- [ ] **Step 6: Verify build.** `cd frontend && npm run build` → clean.

- [ ] **Step 7: Commit.**
```bash
git add frontend/src/accounts/bankStatementApi.ts frontend/src/photos/uploadPhoto.ts storage.rules frontend/src/nav/navItems.ts frontend/src/App.tsx frontend/src/accounts/BankStatementsPage.tsx
git commit -m "feat(bank-statement): frontend plumbing — api, upload, storage rule, nav, route"
```

---

## Task 9: Bank Statements page — upload → review/tag → commit → month view → handshake → export

**Files:**
- Modify: `frontend/src/accounts/BankStatementsPage.tsx`
- Test: manual/build (frontend verified via `npm run build`; in-browser via the `verifier-ui` skill)

**Interfaces:**
- Consumes: `bankStatementApi` (Task 8), `uploadBankStatementFile`, `useAuth()` for `orgId`, and the category chart. Load categories from `GET /admin/scheduling-config` (returns both `expenseCategories` + `incomeCategories`) — income categories tag `in` lines, expense categories tag `out` lines.

- [ ] **Step 1: Build the page** with three regions. Study a sibling page (`ExpensesPage.tsx` or the GRN upload page `frontend/src/dispatch/GrnUploadPage.tsx`) for the file-read-to-base64 + fetch patterns and styling, then implement:

  **(a) Upload region** — a file input (`.pdf,.csv`); on select, read the file to base64 (`FileReader.readAsDataURL` → strip the `data:...;base64,` prefix), upload via `uploadBankStatementFile(file, orgId)` for the archival URL, then `resolveStatement(base64, file.type || 'text/csv', fileUrl)`. Show a spinner while parsing.

  **(b) Review/tag region** (after resolve) — editable month + accountLabel (prefilled from parse; account input has a `<datalist>` of prior labels — fetch from `fetchMonthAggregate` history or leave free), opening/closing (read-only, from parse). A table of `lines`: date, description, counterparty, direction (+/−), amount, and a **category `<select>`** per line — options filtered by direction (`in` → income categories; `out` → expense categories). Prefill each select from `line.categoryKey`. A "tag all from «counterparty»" quick action. A **Commit** button → `commitStatement({ fileHash, month, accountLabel, openingBalance, closingBalance, lines: rows.map(r => ({ index: r.index, categoryKey: r.categoryKey })) })`.

  **(c) Month view region** — a month picker (default current IST month); `fetchMonthAggregate(month)` renders: per-account opening/closing table, per-category in/out totals, `inSum`/`outSum`, and the **sanity line** — `MFlow ₹{mflowNet} · Bank ₹{bankNet} · Δ ₹{delta}` with a green ✓ / amber ⚠ badge from `match`. A **"Re-zero cash on hand"** button → `runHandshake(month)` (confirm dialog showing `closingSum`), and four **Download** buttons using `exportUrl(...)` (open via an authenticated fetch→blob download, matching how the app downloads the trace/PO PDFs — grep `exportUrl`/`blob` in existing pages for the helper).

- [ ] **Step 2: Guard rails.** Disable Commit until every non-transfer line has a category OR the user explicitly leaves it blank (blank = untagged, allowed but excluded from category totals). Show a small "N untagged" count.

- [ ] **Step 3: Verify build.** `cd frontend && npm run build` → clean.

- [ ] **Step 4: Commit.**
```bash
git add frontend/src/accounts/BankStatementsPage.tsx
git commit -m "feat(bank-statement): upload/review/tag/commit + month view + handshake + export UI"
```

---

## Task 10: System Admin — income-category editor + `isTransfer` on expense rows

**Files:**
- Modify: `frontend/src/admin/SystemAdminPage.tsx`
- Test: build + in-browser

**Interfaces:**
- Consumes: `PATCH /admin/scheduling-config` accepting `incomeCategories` + `expenseCategories[].isTransfer` (Task 7).

- [ ] **Step 1:** Locate the existing `expenseCategories` editor in `SystemAdminPage.tsx` (rows with label/active/`usableFor`/`costType`). Add an **`isTransfer` checkbox** to each expense row; include `isTransfer` in the payload it PATCHes.

- [ ] **Step 2:** Add a **second editor block "Income categories"** mirroring the expense one but with columns label / active / `isTransfer` (no `usableFor`/`costType`). Load initial values from `GET /admin/scheduling-config` `incomeCategories`; PATCH `{ incomeCategories }` on save. Reuse the add-row/remove-row handlers from the expense editor.

- [ ] **Step 3: Verify build.** `cd frontend && npm run build` → clean.

- [ ] **Step 4: Commit.**
```bash
git add frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(bank-statement): System Admin income-category editor + isTransfer control"
```

---

## Task 11: SP1 polish — client dropdown on the Expense form

**Files:**
- Modify: `frontend/src/accounts/ExpensesPage.tsx`
- Test: build + in-browser

**Interfaces:**
- Consumes: `GET /clientTerms` → `{ clients: { clientGstin, clientName }[] }` (confirm the exact response shape by reading `frontend/src/*` where Client Setup is fetched, or `backend/src/routes/clientTerms.ts` `GET /`).

- [ ] **Step 1:** Read `backend/src/routes/clientTerms.ts` `GET /` to confirm the response field names, and find the frontend client-list fetch (grep `clientTerms` under `frontend/src`). Reuse the existing fetch if present.

- [ ] **Step 2:** In the Expense form's client fields, replace the two free-form inputs with:
  - a `<select>` of clients (label = `clientName`, value = `clientGstin`); on change, set both `clientName` + `clientGstin` from the chosen row.
  - a final **"+ Enter manually"** option that reveals the original two free-form inputs (preserving today's capability for a client not yet in Client Setup).
  The submit payload keeps sending `clientName` + `clientGstin` (backend allowlist unchanged).

- [ ] **Step 3: Verify build.** `cd frontend && npm run build` → clean.

- [ ] **Step 4: Commit.**
```bash
git add frontend/src/accounts/ExpensesPage.tsx
git commit -m "feat(expenses): client dropdown auto-fills GSTIN (SP1 polish)"
```

---

## Task 12: Integration self-review + full gate

- [ ] **Step 1:** Run the full backend suite: `cd backend && npx vitest run` — confirm `test-bank-statements.ts` passes and no previously-green test regressed (note any pre-existing failures unrelated to this work).
- [ ] **Step 2:** `cd backend && npx tsc --noEmit` clean; `cd frontend && npm run build` clean.
- [ ] **Step 3:** Adversarial self-review of the diff (superpowers:requesting-code-review): security checklist — `orgId`/`uploadedBy` from `res.locals`; explicit allowlists (no `...req.body`); **commit amounts/dates read from cache not body**; totals recomputed server-side; `hasMoneyAccess` on every route; config writes `plant_manager`-only; opaque error codes; `GET /export` declared before `GET /:id`. Correctness checks: transfers excluded from both net and category rollup; sanity `settledAt` window is `[monthStart, nextMonthStart)`; handshake `asOf` = month-end; unique-index upsert on `(orgId, month, accountLabel)` doesn't cross orgs.
- [ ] **Step 4:** Run `seed-income-categories.ts` note: it is **not** run automatically — the deployer runs `cd backend && MONGODB_DB=mflow npx ts-node src/seed-income-categories.ts millstory-bangalore` against prod after deploy (and demo separately). Record this in the handoff.
- [ ] **Step 5:** Write handoff (`~/.remember/remember.md`) + memory update. **Do NOT deploy** — Tahsin verifies in-browser (`verifier-ui`), then deploys.

## Self-Review (plan vs spec)

- **Coverage:** income chart + `isTransfer` (T1,T7), AI parse (T2), models + tamper-proof cache (T3), resolve/commit + counterparty memory (T4), month aggregate + sanity line + handshake + retag (T5), exports summary+ledger PDF+CSV (T6), admin config + seed (T7), frontend plumbing/page/admin editor (T8–T10), SP1 client dropdown (T11), integration gate (T12). ✓
- **Type consistency:** `ParsedStatement`/`ParsedStatementLine`, `computeMonthAggregate` return shape, `MonthAggregate` (frontend) mirror the backend JSON. `resolveStatement`/`commitStatement`/`runHandshake`/`fetchMonthAggregate` names consistent across T4–T9. `cpKey` normalization identical in resolve, commit, retag. `source.kind` stays `'expense'` (unchanged from SP1). ✓
- **Ordering:** T1 (schema) → T2 (parse) → T3 (models) → T4 (routes) → T5 (aggregate) → T6 (export) are strictly layered; T7 config independent; T8–T11 frontend after backend; T12 gate last. ✓
- **Deferred correctly:** no line-to-AccountEntry reconciliation, no GST breakdown, no auto-import, no account registry model, SP3 reports. ✓
