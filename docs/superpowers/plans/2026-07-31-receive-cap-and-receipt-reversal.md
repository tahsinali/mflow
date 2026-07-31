# Receive Cap + Receipt Reversal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop PO goods-receipt from silently double-logging quantity and minting phantom lots on re-submit/re-open, and give the receiver (+ managers) an in-app way to reverse/correct a receipt instead of a developer editing Mongo.

**Architecture:** Two remedies on the five `POST /:kind/po/:id/receive` endpoints. (1) A **guard**: an idempotency token makes a repeated receive a no-op, and a **soft-confirm over-receipt** check 409s when cumulative `qtyReceived` would exceed `qtyOrdered` unless the caller passes `confirmOverReceipt:true`. (2) A **reversal**: each receive event is made self-describing (token + per-line qty + minted lot ids stored on the `receipts[]` subdoc), enabling a new `POST /:kind/po/:id/receipts/:receiptId/reverse` endpoint that unwinds the lots/ledger, decrements the line, and marks the receipt reversed — gated to pre-release (lots still quarantined / stock still on-hand). **"Edit" is delivered as reverse-then-re-receive**, reusing the existing receive path (mirrors the pack-tally DELETE+re-log correction pattern).

**Tech Stack:** Express 5 + TypeScript + Mongoose. Vitest + supertest (L2 route-contract tests, firebase-auth mocked). React 19 + Vite + Tailwind v4 frontend.

## Global Constraints

- `orgId` from `res.locals.orgId` only; `createdBy`/`receivedBy`/`reversedBy` from `res.locals.uid` only — never from `req.body`.
- Explicit field allowlists on all `Model.create()` — no `...req.body` spreads.
- Role checks: reversal reuses **the same role gate the kind's `/receive` route already uses** (`INV_ROLES` for raw/intermediate/packing/whitelabel; `inv(res)` for consumable) — this is "receiver + managers".
- Opaque error codes to client; details logged server-side only.
- Backend: `npx tsc --noEmit` green before every commit. Frontend: `npm run build` (not `tsc --noEmit`).
- Beta data is disposable (no migration/backfill needed): new `receipts[]` fields are absent on old rows — reversal simply refuses receipts with no recorded `lines` (`receipt_not_reversible`).
- Over-receipt policy is **soft-confirm** (not a hard cap): the additive `applyReceipt` stays; the guard wraps it.
- Edit = reverse + re-receive (no in-place PATCH edit endpoint).
- **Receive status gate stays STRICT — do NOT widen it or `rawInwarding.ts`'s `RECEIVABLE` to include `'received'`** (decided 2026-07-31). A fully-`received` material PO is terminal for receiving (there is no re-open path); a new receive against it 409s `*_po_not_receivable`. Rationale: the real double-log (Sonu) was a **double-submit on a still-`partially_received` PO**, fixed by the token no-op with no gate change; widening the shared `RECEIVABLE` reopened the double-log via the unguarded `POST /raw-materials/inwarding` route. Over-receipt confirm covers the `partially_received → over` case. **The token no-op MUST run before the status gate** so a legit retry of the receive that just completed a PO no-ops instead of 409-ing.

### Test harness (REAL — use this, not the illustrative stubs in early task snippets)

Route-contract tests use the repo's existing L2 harness, **not** any invented `asRole`/`seedRawPo`/`test-helpers/` module:
- `import { as, anon, makeMaterialPo, makeRawMaterial } from './test/http'` — `as({ roles:['inventory_manager'], orgId:'org-a', uid:'u1' }).post(url).send(body)` drives the real app through the `firebase-admin/auth` mock (in `setup.ts`); `anon()` for 401s.
- `import { connectDB } from './db'` and `beforeAll(async () => { await connectDB() })`. Clean the collections you touch in `beforeEach` (e.g. `await MaterialPO.deleteMany({})`, `GrainLot.deleteMany({})`, ledgers) — tests hit a real dev Mongo.
- Seed a PO with `makeMaterialPo(orgId, { kind, status, lines })` where a line is `{ materialId: (await makeRawMaterial(orgId))._id, qtyOrdered, qtyReceived }`. There is no `seedRawPo`/`asRole` — the early task snippets that use those names are pseudocode; translate them to `as(...)` + `makeMaterialPo(...)`.
- Assert against reloaded docs via the models (`await MaterialPO.findById(id).lean()`), like `test-po-routes-contract.ts`.

### Real router mount paths (the `kind` → URL map — the early snippets' `/api/raw`, `/api/intermediate`, `/api/whitelabel` are WRONG)

| kind | mount | receive URL |
|------|-------|-------------|
| raw | `/api/raw-materials` | `POST /api/raw-materials/po/:id/receive` |
| packing | `/api/materials` | `POST /api/materials/po/:id/receive` |
| consumable | `/api/consumables` | `POST /api/consumables/po/:id/receive` |
| intermediate | `/api/intermediate-materials` | `POST /api/intermediate-materials/po/:id/receive` |
| whitelabel | `/api/white-label` | `POST /api/white-label/po/:id/receive` |

Reverse endpoints hang off the same mounts: e.g. `POST /api/raw-materials/po/:id/receipts/:receiptId/reverse`. Frontend `api` calls must use these real prefixes (the FE `kind` label maps: raw→`raw-materials`, intermediate→`intermediate-materials`, whitelabel→`white-label`; packing→`materials`, consumable→`consumables`).

---

## File Structure

- `backend/src/services/materials.ts` — **modify**: add pure `receiptOverRuns()` helper next to `applyReceipt`.
- `backend/src/models/MaterialPO.ts` — **modify**: enrich `receipts[]` subdoc (token, per-line qty, minted lot ids, reversed stamp).
- `backend/src/models/RawMaterialLedger.ts`, `MaterialLedger.ts`, `ConsumableLedger.ts` — **modify**: add `'receipt_reversal'` to the `reason` enum.
- `backend/src/services/receiptGuard.ts` — **create**: `alreadyApplied()` (token lookup) + `overReceiptLines()` (wraps `receiptOverRuns`), shared by all 5 routes.
- `backend/src/services/receiptReversal.ts` — **create**: `reverseReceipt()` — per-kind unwind (raw/intermediate delete quarantined lots; packing/consumable compensating negative ledger; whitelabel FG reversal).
- `backend/src/routes/rawMaterials.ts`, `intermediateMaterials.ts`, `materials.ts`, `consumables.ts`, `whiteLabelPo.ts` — **modify**: guard the `/receive` handler; add `POST /po/:id/receipts/:receiptId/reverse`.
- `backend/src/services/rawInwarding.ts` — **modify**: `recordInwarding` already returns `{_id, lotId, status}`; no change (routes collect the returned `_id`s).
- `backend/src/test-receipt-guard.ts`, `test-receipt-reversal.ts` — **create**: route-contract tests.
- Frontend receive form + PO receipts history — **modify**: send `receiptToken`, handle `over_receipt_confirm_required`, render Reverse/Edit actions.

---

## Task 1: Pure over-receipt helper

**Files:**
- Modify: `backend/src/services/materials.ts` (after `applyReceipt`, ~line 94)
- Test: `backend/src/test-materials-receipt.ts` (create)

**Interfaces:**
- Produces: `receiptOverRuns(lines: {qtyOrdered:number; qtyReceived:number}[], received: Record<number, number>): number[]` — returns the indices whose `qtyReceived + received[i]` would exceed `qtyOrdered`. Empty ⇒ within order.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-materials-receipt.ts
import { describe, it, expect } from 'vitest'
import { receiptOverRuns } from './services/materials'

describe('receiptOverRuns', () => {
  it('flags a line that would exceed qtyOrdered', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(receiptOverRuns(lines, { 0: 750 })).toEqual([0])
  })
  it('allows a partial that stays within order', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 0 }]
    expect(receiptOverRuns(lines, { 0: 500 })).toEqual([])
  })
  it('allows receiving exactly up to qtyOrdered', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 250 }]
    expect(receiptOverRuns(lines, { 0: 500 })).toEqual([])
  })
  it('flags only the over-run lines in a multi-line receive', () => {
    const lines = [{ qtyOrdered: 100, qtyReceived: 90 }, { qtyOrdered: 100, qtyReceived: 0 }]
    expect(receiptOverRuns(lines, { 0: 20, 1: 50 })).toEqual([0])
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-materials-receipt.ts`
Expected: FAIL — `receiptOverRuns is not a function`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/materials.ts — add directly after applyReceipt (~line 94)

// Indices whose incoming receipt would push qtyReceived above qtyOrdered. Empty ⇒ the receive stays
// within the order. Used to raise a soft over-receipt confirmation (not a hard cap): a vendor may
// legitimately over-ship, so the route allows it with an explicit confirm flag.
export function receiptOverRuns(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
): number[] {
  const out: number[] = []
  lines.forEach((l, i) => {
    const add = received[i] ?? 0
    if (add > 0 && l.qtyReceived + add > l.qtyOrdered) out.push(i)
  })
  return out
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-materials-receipt.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/materials.ts backend/src/test-materials-receipt.ts
git commit -m "feat(receive): pure receiptOverRuns helper for soft over-receipt guard"
```

---

## Task 2: Enrich receipts[] schema + ledger reason enums

**Files:**
- Modify: `backend/src/models/MaterialPO.ts:43-48` (the `receipts` subdoc)
- Modify: `backend/src/models/RawMaterialLedger.ts:11`, `MaterialLedger.ts:9`, `ConsumableLedger.ts:11`

**Interfaces:**
- Produces: `receipts[]` entries now carry `receiptToken?: string`, `lines?: [{ index, materialId, qty, unitCost }]`, `lotIds?: ObjectId[]`, `reversedAt?: Date`, `reversedBy?: string`. Each subdoc keeps its Mongoose `_id` (used as `receiptId` in the reverse route). Ledger `reason` accepts `'receipt_reversal'`.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-receipt-schema.ts
import { describe, it, expect } from 'vitest'
import MaterialPO from './models/MaterialPO'
import RawMaterialLedger from './models/RawMaterialLedger'

describe('receipt self-describing schema', () => {
  it('accepts token + per-line qty + lotIds + reversed stamp on a receipt entry', () => {
    const doc = new MaterialPO({
      orgId: 'o1', vendorId: '000000000000000000000001', poNumber: 'PO-1', kind: 'raw',
      lines: [{ materialId: '000000000000000000000002', qtyOrdered: 750 }],
      status: 'partially_received', createdBy: 'u1',
      receipts: [{ photoUrl: 'https://x/p.jpg', receiptToken: 'tok-1',
        lines: [{ index: 0, materialId: '000000000000000000000002', qty: 750, unitCost: 42 }],
        lotIds: ['000000000000000000000003'], reversedAt: new Date(), reversedBy: 'u2' }],
    })
    const err = doc.validateSync()
    expect(err).toBeUndefined()
    expect(doc.receipts[0].receiptToken).toBe('tok-1')
    expect(doc.receipts[0].lines[0].qty).toBe(750)
  })
  it('accepts receipt_reversal as a ledger reason', () => {
    const row = new RawMaterialLedger({ orgId: 'o1', rawMaterialId: '000000000000000000000002',
      lotId: 'GRN-1', delta: -750, reason: 'receipt_reversal', createdBy: 'u2' })
    expect(row.validateSync()).toBeUndefined()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-schema.ts`
Expected: FAIL — `receiptToken` cast/strip or `receipt_reversal` not a valid enum value.

- [ ] **Step 3: Write minimal implementation**

Replace the `receipts` block in `backend/src/models/MaterialPO.ts` (currently lines 43-48):

```typescript
  receipts: [{
    photoUrl: { type: String, required: true },
    receivedBy: { type: String },
    receivedByName: { type: String },
    receivedAt: { type: Date },
    // Idempotency + reversal key: a client-generated token per receive event. A repeat receive with an
    // existing token is a no-op; the reverse route addresses a receipt by its subdoc _id.
    receiptToken: { type: String },
    // What this receive event added, so it can be reversed precisely. Absent on pre-feature receipts
    // (which are therefore not reversible). qty/unitCost captured at receipt time.
    lines: [{
      index: { type: Number },
      materialId: { type: mongoose.Schema.Types.ObjectId },
      qty: { type: Number },
      unitCost: { type: Number },
    }],
    // Lots minted by this event: GrainLot ids (raw/intermediate) or FinishedGoodsLot ids (whitelabel).
    // Empty for packing/consumable (those book fungible ledger rows, reversed via compensating deltas).
    lotIds: [{ type: mongoose.Schema.Types.ObjectId }],
    // Reversal stamp (soft — the row is kept for audit; qtyReceived is decremented on the line).
    reversedAt: { type: Date },
    reversedBy: { type: String },
  }],
```

Add `'receipt_reversal'` to each ledger `reason` enum:
- `RawMaterialLedger.ts:11` → `enum: ['receipt', 'consumption', 'write_off', 'stock_in', 'adjustment', 'receipt_reversal']`
- `MaterialLedger.ts:9` → append `, 'receipt_reversal'`
- `ConsumableLedger.ts:11` → `enum: ['receipt', 'adjustment', 'write_off', 'receipt_reversal']`

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-schema.ts && npx tsc --noEmit`
Expected: PASS (2 tests), tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/MaterialPO.ts backend/src/models/RawMaterialLedger.ts backend/src/models/MaterialLedger.ts backend/src/models/ConsumableLedger.ts backend/src/test-receipt-schema.ts
git commit -m "feat(receive): self-describing receipts[] subdoc + receipt_reversal ledger reason"
```

---

## Task 3: Guard service (token no-op + over-receipt gate)

**Files:**
- Create: `backend/src/services/receiptGuard.ts`
- Test: `backend/src/test-receipt-guard-unit.ts` (create)

**Interfaces:**
- Consumes: `receiptOverRuns` (Task 1).
- Produces:
  - `alreadyApplied(po, token: string | undefined): boolean` — true if a non-empty `token` already exists on any `receipts[]` entry of the PO doc (Mongoose doc or lean). Enables idempotent no-op.
  - `overReceiptBlocked(lines, received, confirm: boolean): number[]` — the over-run indices when `confirm` is false; `[]` when `confirm` is true (caller has acknowledged).
  - `parseReceiptToken(body: any): string | undefined` — trims `body.receiptToken`, caps length 80, returns undefined if empty.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-receipt-guard-unit.ts
import { describe, it, expect } from 'vitest'
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from './services/receiptGuard'

describe('receiptGuard', () => {
  it('alreadyApplied: true when the token is present on a receipt entry', () => {
    const po: any = { get: (k: string) => (k === 'receipts' ? [{ receiptToken: 'tok-1' }] : undefined) }
    expect(alreadyApplied(po, 'tok-1')).toBe(true)
    expect(alreadyApplied(po, 'tok-2')).toBe(false)
  })
  it('alreadyApplied: false for an undefined/empty token (no false no-op)', () => {
    const po: any = { get: () => [{ receiptToken: '' }] }
    expect(alreadyApplied(po, undefined)).toBe(false)
    expect(alreadyApplied(po, '')).toBe(false)
  })
  it('overReceiptBlocked: returns over-run indices when not confirmed', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(overReceiptBlocked(lines, { 0: 750 }, false)).toEqual([0])
  })
  it('overReceiptBlocked: empty when confirmed', () => {
    const lines = [{ qtyOrdered: 750, qtyReceived: 750 }]
    expect(overReceiptBlocked(lines, { 0: 750 }, true)).toEqual([])
  })
  it('parseReceiptToken: trims and rejects empty', () => {
    expect(parseReceiptToken({ receiptToken: '  abc ' })).toBe('abc')
    expect(parseReceiptToken({ receiptToken: '   ' })).toBeUndefined()
    expect(parseReceiptToken({})).toBeUndefined()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-guard-unit.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/receiptGuard.ts
import { receiptOverRuns } from './materials'

// A receive is idempotent per client token: if this PO already carries a receipt with the same
// non-empty token, the receive was already applied (double-click / network retry) and must be a no-op.
export function alreadyApplied(po: { get: (k: string) => any }, token: string | undefined): boolean {
  if (!token) return false
  const receipts = (po.get('receipts') as { receiptToken?: string }[] | undefined) ?? []
  return receipts.some(r => r.receiptToken && r.receiptToken === token)
}

// Soft over-receipt gate: the indices that would exceed qtyOrdered, unless the caller has explicitly
// confirmed the over-ship (then none block). Distinct from the token no-op — this catches a genuine
// re-open + re-receive of an already-fulfilled line with a human decision, not a silent double-log.
export function overReceiptBlocked(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
  confirm: boolean,
): number[] {
  if (confirm) return []
  return receiptOverRuns(lines, received)
}

export function parseReceiptToken(body: any): string | undefined {
  const t = typeof body?.receiptToken === 'string' ? body.receiptToken.trim().slice(0, 80) : ''
  return t || undefined
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-guard-unit.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/receiptGuard.ts backend/src/test-receipt-guard-unit.ts
git commit -m "feat(receive): receiptGuard service — token no-op + soft over-receipt gate"
```

---

## Task 4: Wire the guard into the raw receive + record a self-describing receipt

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts:355-394` (the `POST /po/:id/receive` handler)
- Test: `backend/src/test-receipt-guard.ts` (create — route-contract)

**Interfaces:**
- Consumes: `alreadyApplied`, `overReceiptBlocked`, `parseReceiptToken` (Task 3); `recordInwarding` returns `{_id, lotId, status}` (existing).
- Produces: raw `/receive` now (a) no-ops on a repeat `receiptToken`, (b) 409 `over_receipt_confirm_required` (with `{ overLines: number[] }`) unless `confirmOverReceipt:true`, (c) writes one `receipts[]` entry per event carrying `receiptToken`, `lines:[{index,materialId,qty,unitCost}]`, `lotIds`. Response shape unchanged (`{ status }`) plus `overLines` on the 409.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-receipt-guard.ts — uses the REAL harness (src/test/http.ts), not invented helpers
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, makeMaterialPo, makeRawMaterial } from './test/http'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'

const ORG = 'org-a'
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'u1' }
const URL = (id: string) => `/api/raw-materials/po/${id}/receive`

// Seed an approved raw PO with one line ordered `qtyOrdered`, referencing a real RawMaterial.
async function seedRawPo(qtyOrdered = 750) {
  const mat = await makeRawMaterial(ORG)
  return makeMaterialPo(ORG, { kind: 'raw', status: 'approved',
    lines: [{ materialId: mat._id, qtyOrdered, qtyReceived: 0 }] })
}

describe('raw receive guard', () => {
  beforeAll(async () => { await connectDB() })
  beforeEach(async () => {
    await Promise.all([MaterialPO.deleteMany({}), GrainLot.deleteMany({}), RawMaterialLedger.deleteMany({})])
  })

  it('no-ops a repeat receive with the same receiptToken', async () => {
    const po = await seedRawPo(750)
    const body = { receiptPhoto: 'https://x/p.jpg', receiptToken: 'tok-A', received: [{ index: 0, qty: 750 }] }
    await as(inv).post(URL(po.id)).send(body).expect(200)
    await as(inv).post(URL(po.id)).send(body).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(750)           // NOT 1500
    expect(fresh.receipts.filter((r: any) => r.receiptToken === 'tok-A')).toHaveLength(1)
  })

  it('409s over_receipt_confirm_required when a re-receive would exceed the order', async () => {
    const po = await seedRawPo(750)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://x/p.jpg', receiptToken: 'tok-B', received: [{ index: 0, qty: 750 }] }).expect(200)
    const res = await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://x/p.jpg', receiptToken: 'tok-C', received: [{ index: 0, qty: 750 }] }).expect(409)
    expect(res.body.error).toBe('over_receipt_confirm_required')
    expect(res.body.overLines).toEqual([0])
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(750)           // unchanged — the over-receive was blocked
  })

  it('allows the over-receive when confirmOverReceipt is set, and records self-describing receipt', async () => {
    const po = await seedRawPo(750)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://x/p.jpg', receiptToken: 'tok-D', received: [{ index: 0, qty: 750 }] }).expect(200)
    await as(inv).post(URL(po.id))
      .send({ receiptPhoto: 'https://x/p.jpg', receiptToken: 'tok-E', confirmOverReceipt: true, received: [{ index: 0, qty: 100 }] }).expect(200)
    const fresh = await MaterialPO.findById(po._id).lean() as any
    expect(fresh.lines[0].qtyReceived).toBe(850)
    const last = fresh.receipts.find((r: any) => r.receiptToken === 'tok-E')
    expect(last.lines[0].qty).toBe(100)
    expect(last.lotIds).toHaveLength(1)
  })
})
```

> **Harness note:** `po.id` is the string id from `makeMaterialPo` (Mongoose virtual); use `po._id` for `findById`. `makeMaterialPo`/`makeRawMaterial`/`as` all come from `./test/http` — do not invent a `test-helpers/` module. `connectDB()` + `beforeEach` cleanup follow `test-po-routes-contract.ts`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-guard.ts`
Expected: FAIL — second receive double-logs to 1500 / no `over_receipt_confirm_required`.

- [ ] **Step 3: Write minimal implementation**

Rewrite the body of `POST /po/:id/receive` in `rawMaterials.ts` (lines 357-388). Key changes marked:

```typescript
    const orgId = res.locals.orgId
    const po = await MaterialPO.findOne({ _id: req.params.id, orgId, kind: 'raw' })
    if (!po || !['approved', 'sent', 'partially_received'].includes(po.get('status')))
      return res.status(409).json({ error: 'raw_po_not_receivable' })

    // (a) Idempotency: a repeat receive with a token we've already applied is a no-op.
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })

    const photos = parseReceiptPhotos(req.body)
    if (photos.length === 0) return res.status(400).json({ error: 'receipt_photo_required' })
    const lines = po.get('lines') as any[]
    const valid = (Array.isArray(req.body?.received) ? req.body.received : [])
      .map((r: any) => ({ index: Number(r.index), qty: Math.max(0, Number(r.qty) || 0),
        cost: r.cost != null && Number.isFinite(Number(r.cost)) && Number(r.cost) >= 0 ? Number(r.cost) : undefined }))
      .filter((r: { index: number; qty: number }) => r.qty > 0 && lines[r.index])
    if (valid.length === 0) return res.status(400).json({ error: 'invalid_value' })

    // (b) Soft over-receipt gate: 409 unless the caller confirmed the over-ship.
    const received: Record<number, number> = {}
    for (const r of valid) received[r.index] = (received[r.index] ?? 0) + r.qty
    const overLines = overReceiptBlocked(
      lines.map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })

    // Inward each line; collect the minted lot ids so the receipt is self-describing/reversible.
    const receiptLines: { index: number; materialId: any; qty: number; unitCost?: number }[] = []
    const lotIds: any[] = []
    for (const r of valid) {
      const inw = await recordInwarding({ orgId, createdBy: res.locals.uid,
        rawMaterialId: String(lines[r.index].materialId), qtyReceived: r.qty, unitCost: r.cost,
        qc: { result: 'hold' }, poId: String(po._id), lineIndex: r.index })
      lotIds.push(inw._id)
      receiptLines.push({ index: r.index, materialId: lines[r.index].materialId, qty: r.qty, unitCost: r.cost })
    }
    const fresh = await MaterialPO.findOne({ _id: po._id, orgId })
    if (fresh) {
      const fl = fresh.get('lines') as any[]
      for (const r of valid) if (r.cost != null && fl[r.index]) fl[r.index].unitCost = r.cost
      // One self-describing receipt entry per event: the first photo carries the token/lines/lotIds,
      // extra photos are attached to the same event as additional photo rows.
      const entries = receiptPhotoEntries(res, photos) as any[]
      entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines, lotIds }
      ;(fresh.get('receipts') as any[]).push(...entries)
      fresh.set(receiptStamp(res))
      await fresh.save()
      void notifyPoEvent(orgId, String(fresh._id), 'received')
      if (fresh.get('status') === 'received') void markPayableDueForPo(orgId, fresh).catch(() => {})
    }
    res.json({ status: fresh ? fresh.get('status') : undefined })
```

Add imports at the top of `rawMaterials.ts`:
```typescript
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-guard.ts && npx tsc --noEmit`
Expected: PASS (3 tests), tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/rawMaterials.ts backend/src/test-receipt-guard.ts
git commit -m "feat(receive): guard raw receive — token no-op, soft over-receipt confirm, self-describing receipt"
```

---

## Task 5: Reversal service — raw/intermediate branch

**Files:**
- Create: `backend/src/services/receiptReversal.ts`
- Test: `backend/src/test-receipt-reversal.ts` (create — route-contract, exercised through Task 6's endpoint; unit-level assertions on the service via a seeded PO+lots)

**Interfaces:**
- Produces: `reverseReceipt(opts: { orgId: string; poId: string; receiptId: string; by: string }): Promise<{ status: string }>`. Throws `Error` with `.message` one of: `receipt_not_found`, `receipt_already_reversed`, `receipt_not_reversible`, `po_not_found`. On success: marks the receipt `reversedAt/reversedBy`, decrements each line's `qtyReceived` by the receipt's recorded per-line qty (floored at 0), recomputes PO status, and per-kind unwinds the minted stock.
- Raw/intermediate unwind: every lot in `receipt.lotIds` must still be `status:'quarantined'` (pre-release, no ledger row written yet) — else `receipt_not_reversible`. Reversible lots are deleted.

- [ ] **Step 1: Write the failing test**

```typescript
// backend/src/test-receipt-reversal.ts (raw/intermediate portion)
import { describe, it, expect } from 'vitest'
import { reverseReceipt } from './services/receiptReversal'
import MaterialPO from './models/MaterialPO'
import GrainLot from './models/GrainLot'
import { seedRawPoWithReceipt } from './test-helpers/receiptFactories' // seeds PO + one quarantined lot + self-describing receipt

describe('reverseReceipt — raw/intermediate', () => {
  it('deletes the quarantined lot, decrements the line, marks the receipt reversed', async () => {
    const { poId, receiptId, lotId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    const out = await reverseReceipt({ orgId: 'o1', poId, receiptId, by: 'u2' })
    expect(out.status).toBe('partially_received')            // back below order → not 'received'
    expect(await GrainLot.findById(lotId)).toBeNull()        // phantom lot gone
    const po = await MaterialPO.findById(poId)
    expect(po!.get('lines')[0].qtyReceived).toBe(0)
    const r = (po!.get('receipts') as any[]).find(x => String(x._id) === receiptId)
    expect(r.reversedAt).toBeTruthy(); expect(r.reversedBy).toBe('u2')
  })

  it('refuses when the lot is already released (open) — pre-release policy', async () => {
    const { poId, receiptId, lotId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await GrainLot.findByIdAndUpdate(lotId, { status: 'open' })
    await expect(reverseReceipt({ orgId: 'o1', poId, receiptId, by: 'u2' }))
      .rejects.toThrow('receipt_not_reversible')
  })

  it('refuses a double reversal', async () => {
    const { poId, receiptId } = await seedRawPoWithReceipt({ qtyOrdered: 750, qty: 750 })
    await reverseReceipt({ orgId: 'o1', poId, receiptId, by: 'u2' })
    await expect(reverseReceipt({ orgId: 'o1', poId, receiptId, by: 'u2' }))
      .rejects.toThrow('receipt_already_reversed')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/services/receiptReversal.ts
import MaterialPO from '../models/MaterialPO'
import GrainLot from '../models/GrainLot'
import MaterialLedger from '../models/MaterialLedger'
import ConsumableLedger from '../models/ConsumableLedger'
import { computeOnHand } from './materials'

// Statuses that mean a raw/intermediate lot is still safe to un-receive: only a quarantined lot has
// written no ledger row and been drawn by nobody. Anything released/consumed is off-limits (pre-release
// policy) — reversing it would corrupt on-hand and traceability.
const RAW_REVERSIBLE = ['quarantined']

export interface ReverseResult { status: string }

// Reverse one goods-receipt event: unwind the stock it booked, decrement the PO lines it advanced, and
// stamp the receipt reversed (kept for audit). Kind-aware. Throws opaque messages for the route to map.
export async function reverseReceipt(opts: {
  orgId: string; poId: string; receiptId: string; by: string
}): Promise<ReverseResult> {
  const po = await MaterialPO.findOne({ _id: opts.poId, orgId: opts.orgId })
  if (!po) throw new Error('po_not_found')
  const kind = String(po.get('kind') || 'packing')
  const receipts = po.get('receipts') as any[]
  const receipt = receipts.find(r => String(r._id) === opts.receiptId)
  if (!receipt) throw new Error('receipt_not_found')
  if (receipt.reversedAt) throw new Error('receipt_already_reversed')
  const recLines = (receipt.lines as any[] | undefined) ?? []
  if (recLines.length === 0) throw new Error('receipt_not_reversible')   // pre-feature receipt, not self-describing

  if (kind === 'raw' || kind === 'intermediate') {
    const lotIds = (receipt.lotIds as any[] | undefined) ?? []
    const lots = await GrainLot.find({ _id: { $in: lotIds }, orgId: opts.orgId })
    // Every minted lot must still be quarantined (none released/drawn) or the whole reversal is refused.
    if (lots.length !== lotIds.length || lots.some(l => !RAW_REVERSIBLE.includes(String(l.get('status')))))
      throw new Error('receipt_not_reversible')
    await GrainLot.deleteMany({ _id: { $in: lotIds }, orgId: opts.orgId, status: 'quarantined' })
  } else if (kind === 'packing' || kind === 'consumable') {
    // Fungible stock: can't reverse more than is currently on-hand for each material.
    const Ledger: any = kind === 'packing' ? MaterialLedger : ConsumableLedger
    const idField = kind === 'packing' ? 'materialId' : 'consumableId'
    const matIds = recLines.map(l => String(l.materialId))
    const deltas = await Ledger.find({ orgId: opts.orgId, [idField]: { $in: matIds } }).select(`${idField} delta`).lean()
    const onHand = computeOnHand(deltas.map((d: any) => ({ materialId: String(d[idField]), delta: d.delta })))
    if (recLines.some(l => (onHand[String(l.materialId)] ?? 0) < l.qty)) throw new Error('receipt_not_reversible')
    await Ledger.insertMany(recLines.map(l => ({
      orgId: opts.orgId, [idField]: l.materialId, delta: -l.qty, reason: 'receipt_reversal',
      poId: po._id, createdBy: opts.by,
    })))
  } else {
    // whitelabel — filled in by Task 10.
    throw new Error('receipt_not_reversible')
  }

  // Decrement the lines this receipt advanced (floor at 0), recompute status, stamp the receipt.
  const lines = po.get('lines') as any[]
  for (const rl of recLines) {
    const l = lines[rl.index]
    if (l) l.qtyReceived = Math.max(0, (l.qtyReceived ?? 0) - rl.qty)
  }
  const anyReceived = lines.some(l => (l.qtyReceived ?? 0) > 0)
  const allDone = lines.every(l => (l.qtyReceived ?? 0) >= l.qtyOrdered)
  po.set('status', allDone ? 'received' : anyReceived ? 'partially_received' : 'approved')
  receipt.reversedAt = new Date()
  receipt.reversedBy = opts.by
  po.markModified('receipts')
  await po.save()
  return { status: po.get('status') }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS (raw/intermediate cases), tsc clean. (packing/consumable/whitelabel branches are covered by Tasks 8-10.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/receiptReversal.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): reverseReceipt service — raw/intermediate pre-release unwind"
```

---

## Task 6: Raw reverse endpoint

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts` (add route after the receive handler, ~line 394)
- Test: `backend/src/test-receipt-reversal.ts` (add the HTTP-contract cases)

**Interfaces:**
- Consumes: `reverseReceipt` (Task 5).
- Produces: `POST /api/raw-materials/po/:id/receipts/:receiptId/reverse` — role-gated by `INV_ROLES` (same as receive = receiver + managers). Maps thrown messages: `receipt_not_found`/`po_not_found` → 404; `receipt_already_reversed`/`receipt_not_reversible` → 409; success → `{ status }`.

- [ ] **Step 1: Write the failing test**

```typescript
// append to backend/src/test-receipt-reversal.ts
import request from 'supertest'
import { app } from './app'
import { asRole, seedRawPoWithReceipt as seedHttp } from './test-helpers/receiptFactories'

describe('POST raw reverse endpoint', () => {
  it('reverses via HTTP and 403s a non-inventory role', async () => {
    const { poId, receiptId } = await seedHttp({ qtyOrdered: 750, qty: 750 })
    await asRole('packer').post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(403)
    const res = await asRole('inventory_manager').post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('partially_received')
  })
  it('409s when the lot is already released', async () => {
    const { poId, receiptId, lotId } = await seedHttp({ qtyOrdered: 750, qty: 750 })
    const GrainLot = (await import('./models/GrainLot')).default
    await GrainLot.findByIdAndUpdate(lotId, { status: 'open' })
    const res = await asRole('inventory_manager').post(`/api/raw-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(409)
    expect(res.body.error).toBe('receipt_not_reversible')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts -t "reverse endpoint"`
Expected: FAIL — route 404 (not yet defined).

- [ ] **Step 3: Write minimal implementation**

```typescript
// backend/src/routes/rawMaterials.ts — add after the /po/:id/receive handler
import { reverseReceipt } from '../services/receiptReversal'

const REVERSE_CODE: Record<string, number> = {
  receipt_not_found: 404, po_not_found: 404, receipt_already_reversed: 409, receipt_not_reversible: 409,
}

router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const out = await reverseReceipt({ orgId: res.locals.orgId, poId: req.params.id,
      receiptId: req.params.receiptId, by: res.locals.uid })
    res.json(out)
  } catch (err: any) {
    const code = REVERSE_CODE[err?.message]
    if (code) return res.status(code).json({ error: err.message })
    console.error('[raw receipt reverse]', err)
    res.status(400).json({ error: 'raw_receipt_reverse_failed' })
  }
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/rawMaterials.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): POST raw receipt reverse endpoint (receiver + managers, pre-release)"
```

---

## Task 7: Intermediate — guard + reverse (reuses the raw path)

**Files:**
- Modify: `backend/src/routes/intermediateMaterials.ts:113-152` (receive) and add the reverse route.
- Test: `backend/src/test-receipt-reversal.ts` (add an intermediate case).

**Interfaces:**
- Consumes: `alreadyApplied`/`overReceiptBlocked`/`parseReceiptToken`, `reverseReceipt` (kind branch already handles `intermediate` identically to raw — both mint quarantined GrainLots via `recordInwarding`).

- [ ] **Step 1: Write the failing test**

```typescript
// append to backend/src/test-receipt-reversal.ts
describe('intermediate receive guard + reverse', () => {
  it('no-ops repeat token and reverses a quarantined intermediate receipt', async () => {
    const { poId, receiptId } = await seedIntermediatePoWithReceipt({ qtyOrdered: 500, qty: 500 })
    const res = await asRole('inventory_manager').post(`/api/intermediate-materials/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('partially_received')
  })
})
```
> Add `seedIntermediatePoWithReceipt` to the factory module — identical to the raw seeder but `kind:'intermediate'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts -t intermediate`
Expected: FAIL — reverse route 404.

- [ ] **Step 3: Write minimal implementation**

Apply the **same guard edit as Task 4** to the intermediate receive handler (`intermediateMaterials.ts:116-146`): add the `parseReceiptToken`/`alreadyApplied` no-op after the receivable check, the `overReceiptBlocked` 409, and collect `lotIds`/`receiptLines` from each `recordInwarding` call into a self-describing first receipt entry. Add the reverse route (identical to Task 6 but `kind:'intermediate'` in the `MaterialPO.findOne` is not needed — `reverseReceipt` loads the PO itself; just change the error prefix):

```typescript
// intermediateMaterials.ts imports
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'

const REVERSE_CODE: Record<string, number> = {
  receipt_not_found: 404, po_not_found: 404, receipt_already_reversed: 409, receipt_not_reversible: 409,
}

router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!INV_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    res.json(await reverseReceipt({ orgId: res.locals.orgId, poId: req.params.id,
      receiptId: req.params.receiptId, by: res.locals.uid }))
  } catch (err: any) {
    const code = REVERSE_CODE[err?.message]
    if (code) return res.status(code).json({ error: err.message })
    console.error('[intermediate receipt reverse]', err)
    res.status(400).json({ error: 'intermediate_receipt_reverse_failed' })
  }
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/intermediateMaterials.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): guard + reverse for intermediate PO receive"
```

---

## Task 8: Packing — guard + reverse (compensating ledger)

**Files:**
- Modify: `backend/src/routes/materials.ts:601-641` (receive) + add reverse route.
- Test: `backend/src/test-receipt-reversal.ts` (packing case).

**Interfaces:**
- The packing receive already computes `received` and inserts `MaterialLedger` rows. `reverseReceipt`'s `packing` branch (Task 5) inserts compensating negatives, gated on on-hand ≥ received qty.

- [ ] **Step 1: Write the failing test**

```typescript
// append to backend/src/test-receipt-reversal.ts
describe('packing receive guard + reverse', () => {
  it('reverses via compensating ledger and refuses when stock already consumed', async () => {
    const { poId, receiptId, materialId } = await seedPackingPoWithReceipt({ qtyOrdered: 1000, qty: 1000 })
    // consume most of it so on-hand < received
    const MaterialLedger = (await import('./models/MaterialLedger')).default
    await MaterialLedger.create({ orgId: 'o1', materialId, delta: -900, reason: 'consumption', createdBy: 'u1' })
    const res = await asRole('inventory_manager').post(`/api/materials/po/${poId}/receipts/${receiptId}/reverse`).expect(409)
    expect(res.body.error).toBe('receipt_not_reversible')
  })
  it('reverses cleanly when stock is untouched', async () => {
    const { poId, receiptId } = await seedPackingPoWithReceipt({ qtyOrdered: 1000, qty: 1000 })
    const res = await asRole('inventory_manager').post(`/api/materials/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('partially_received')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts -t packing`
Expected: FAIL — reverse route 404.

- [ ] **Step 3: Write minimal implementation**

Guard edit on `materials.ts:604-636`: after the receivable check add the token no-op; build `received` (it already does at 610-616); add the `overReceiptBlocked` 409 before `applyReceipt`; after building `rows`, capture per-line `receiptLines` (`{index, materialId, qty, unitCost}`) and attach `receiptToken`+`lines` to the first receipt entry (packing has **no** `lotIds` — leave it unset). Add the reverse route (same shape as Task 7, error prefix `materials_receipt_reverse_failed`). Imports:

```typescript
import { alreadyApplied, overReceiptBlocked, parseReceiptToken } from '../services/receiptGuard'
import { reverseReceipt } from '../services/receiptReversal'
```

Guard insert (after line 607, the receivable 409):
```typescript
    const token = parseReceiptToken(req.body)
    if (alreadyApplied(po, token)) return res.json({ status: po.get('status') })
```
Over-receipt insert (after `received` is built, before `applyReceipt` at line 618):
```typescript
    const overLines = overReceiptBlocked(
      (po.get('lines') as any[]).map(l => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived })),
      received, req.body?.confirmOverReceipt === true)
    if (overLines.length) return res.status(409).json({ error: 'over_receipt_confirm_required', overLines })
```
Self-describing receipt (replace the plain `receiptPhotoEntries` push at line 630):
```typescript
    const receiptLines = (po.get('lines') as any[])
      .map((l, i) => ({ index: i, materialId: l.materialId, qty: received[i] ?? 0, unitCost: costByIdx[i] }))
      .filter(rl => rl.qty > 0)
    const entries = receiptPhotoEntries(res, photos) as any[]
    entries[0] = { ...entries[0], receiptToken: token, lines: receiptLines }
    ;(po.get('receipts') as any[]).push(...entries)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/materials.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): guard + reverse for packing PO receive (compensating ledger)"
```

---

## Task 9: Consumable — guard + reverse

**Files:**
- Modify: `backend/src/routes/consumables.ts:265-300` (receive) + add reverse route.
- Test: `backend/src/test-receipt-reversal.ts` (consumable case).

**Interfaces:**
- `reverseReceipt`'s `consumable` branch (Task 5) inserts compensating `ConsumableLedger` negatives, gated on on-hand.

- [ ] **Step 1: Write the failing test**

```typescript
// append to backend/src/test-receipt-reversal.ts
describe('consumable receive guard + reverse', () => {
  it('reverses cleanly when untouched', async () => {
    const { poId, receiptId } = await seedConsumablePoWithReceipt({ qtyOrdered: 200, qty: 200 })
    const res = await asRole('inventory_manager').post(`/api/consumables/po/${poId}/receipts/${receiptId}/reverse`).expect(200)
    expect(res.body.status).toBe('partially_received')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts -t consumable`
Expected: FAIL — route 404.

- [ ] **Step 3: Write minimal implementation**

Apply the **same guard edit shape as Task 8** to `consumables.ts:268-295` (token no-op after the receivable 409 at line 271; `overReceiptBlocked` 409 before `applyReceipt` at 282; self-describing first receipt entry with `receiptLines` built from `received`/`costByIdx`, no `lotIds`). Note the consumable route gates with `inv(res)` not `INV_ROLES` — use `inv(res)` on the reverse route too. Add the reverse route (error prefix `consumable_receipt_reverse_failed`). Imports as in Task 8.

Reverse route role gate line:
```typescript
router.post('/po/:id/receipts/:receiptId/reverse', requireAuth, async (req, res) => {
  if (!inv(res)) return res.status(403).json({ error: 'forbidden' })
  // ...body identical to Task 7's, error prefix 'consumable_receipt_reverse_failed'
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/consumables.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): guard + reverse for consumable PO receive"
```

---

## Task 10: White-label — guard + reverse (FG unwind)

**Files:**
- Modify: `backend/src/routes/whiteLabelPo.ts:112-159` (receive) + add reverse route.
- Modify: `backend/src/services/receiptReversal.ts` (fill in the `whitelabel` branch).
- Read first: `backend/src/services/finishedGoods.ts` — find `recordWhiteLabelReceipt` and how it books an FG lot, so the reversal can void/deduct it. Mirror `closeLot`/`reverseTallyMaterials` style.
- Test: `backend/src/test-receipt-reversal.ts` (whitelabel case).

**Interfaces:**
- `recordWhiteLabelReceipt` returns the FG lot it created (verify its return shape when reading `finishedGoods.ts`; if it does not return an id today, extend it to return `{ lotId }` and collect it into `receipt.lotIds`).
- `reverseReceipt` `whitelabel` branch: every FG lot in `receipt.lotIds` must be fully on-hand (not dispatched/consumed) → else `receipt_not_reversible`; then void/zero the FG lot.

- [ ] **Step 1: Write the failing test**

```typescript
// append to backend/src/test-receipt-reversal.ts
describe('white-label receive guard + reverse', () => {
  it('reverses an undispatched FG receipt and refuses once dispatched', async () => {
    const { poId, receiptId, fgLotId } = await seedWhitelabelPoWithReceipt({ qtyOrdered: 100, qty: 100 })
    const res1 = await asRole('inventory_manager').post(`/api/white-label/po/${poId}/receipts/${receiptId}/reverse`)
    expect([200]).toContain(res1.status)
    // second scenario: mark the FG lot dispatched, expect 409 — see factory for the exact FG model
  })
})
```
> The exact FG assertions depend on the FG lot model discovered when reading `finishedGoods.ts`. Write the "reverses cleanly" case first; add the "refuses once dispatched" case after you know the FG on-hand representation.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts -t white-label`
Expected: FAIL — route 404 / whitelabel branch throws `receipt_not_reversible`.

- [ ] **Step 3: Write minimal implementation**

Guard edit on `whiteLabelPo.ts:115-151` (token no-op after receivable 409 at 118; `overReceiptBlocked` 409 after `valid`/before `applyReceipt` at 141; collect `recordWhiteLabelReceipt` return ids into `lotIds` and build a self-describing first receipt entry). Fill the `whitelabel` branch in `receiptReversal.ts` using the FG model discovered in the read step (void the FG lot / insert a compensating FG movement, gated on full on-hand). Add the reverse route (error prefix `whitelabel_receipt_reverse_failed`, `INV_ROLES` gate).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-receipt-reversal.ts && npx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/whiteLabelPo.ts backend/src/services/receiptReversal.ts backend/src/services/finishedGoods.ts backend/src/test-receipt-reversal.ts
git commit -m "feat(receive): guard + reverse for white-label PO receive (FG unwind)"
```

---

## Task 11: Frontend — receive form sends a token + handles the over-receipt confirm

**Files:**
- Discover first: `cd frontend && grep -rn "po/.*receive\|/receive" src` to find the receive form component(s) (likely one shared receive modal used by every PO kind, or per-kind pages). Read it before editing.
- Modify: the receive form component + its API client call.

**Interfaces:**
- Each receive POST body gains `receiptToken` (a `crypto.randomUUID()` generated **once when the form opens**, so a double-submit reuses it → server no-op) and, on retry after an over-receipt warning, `confirmOverReceipt: true`.
- On a `409 { error: 'over_receipt_confirm_required', overLines }`, show a confirm dialog naming the over-received line(s); on confirm, resubmit the same payload with `confirmOverReceipt: true`.

- [ ] **Step 1: Write the failing test** — this is UI behavior; verify via the `verifier-ui` skill rather than a unit test (per `mflow_no_browser_testing` memory). Write the manual expectation into the verify task (Task 13). For a fast guard, add a component-level test only if the receive form already has one; otherwise proceed to implementation and rely on Task 13.

- [ ] **Step 2: Implement — generate the token once**

```tsx
// in the receive form component, at the top of the component body
const receiptToken = useMemo(() => crypto.randomUUID(), [])   // stable for the life of this open form
```
Include `receiptToken` in the submit payload. On the submit handler, branch on the 409:

```tsx
async function submitReceive(confirmOverReceipt = false) {
  const body = { receiptPhotos, received, receiptToken, ...(confirmOverReceipt ? { confirmOverReceipt: true } : {}) }
  const r = await api.post(`/${kind}/po/${poId}/receive`, body)
  if (r.status === 409 && r.data?.error === 'over_receipt_confirm_required') {
    const lines = r.data.overLines as number[]
    if (window.confirm(`This receives more than ordered on line(s) ${lines.map(i => i + 1).join(', ')}. Record the over-shipment anyway?`)) {
      return submitReceive(true)
    }
    return
  }
  // ...existing success handling
}
```
> Match the repo's actual API client + toast/confirm conventions (grep a sibling form for `window.confirm` vs a modal component; reuse whatever exists).

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: green (`tsc -b && vite build`).

- [ ] **Step 4: Commit**

```bash
git add frontend/src
git commit -m "feat(receive): receive form sends idempotency token + over-receipt confirm flow"
```

---

## Task 12: Frontend — receipts history with Reverse/Edit

**Files:**
- Discover first: find where a PO's `receipts[]` are displayed (grep `receipts` in `frontend/src`). If receipts aren't shown yet, add a small history list on the PO detail/receive view.
- Modify: that component + API client.

**Interfaces:**
- For each non-reversed receipt entry (`!reversedAt`), a manager/receiver sees **Reverse** and **Edit** actions. Reverse → `POST /${kind}/po/${poId}/receipts/${receiptId}/reverse`. Edit → reverse, then reopen the receive form pre-filled with that receipt's `lines` (fresh `receiptToken`).
- A `409 receipt_not_reversible` surfaces a toast: "This receipt can't be reversed — the goods have already been released or consumed."
- Reversed entries render struck-through/labelled "Reversed by … " and carry no actions.

- [ ] **Step 1: Implement the actions**

```tsx
async function reverseReceipt(receiptId: string) {
  const r = await api.post(`/${kind}/po/${poId}/receipts/${receiptId}/reverse`)
  if (r.status === 409 && r.data?.error === 'receipt_not_reversible') {
    toast.error("This receipt can't be reversed — the goods have already been released or consumed.")
    return
  }
  if (r.status === 200) { toast.success('Receipt reversed'); await refreshPo() }
}

function editReceipt(receipt: Receipt) {
  // reverse first, then reopen the receive form seeded from receipt.lines (new token on open)
  reverseReceipt(receipt._id).then(() => openReceiveForm({ prefill: receipt.lines }))
}
```
Gate the buttons behind the same role check the page already uses to show the Receive button (managers/inventory). Only render for `!receipt.reversedAt`.

- [ ] **Step 2: Build**

Run: `cd frontend && npm run build`
Expected: green.

- [ ] **Step 3: Commit**

```bash
git add frontend/src
git commit -m "feat(receive): PO receipts history with Reverse/Edit (reverse+re-receive)"
```

---

## Task 13: Verify end-to-end

**Files:** none (verification only).

- [ ] **Step 1: Full backend suite + typecheck**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Expected: all green (baseline had 4 pre-existing failures per session notes — confirm no NEW failures beyond those, and the new `test-receipt-*` suites pass).

- [ ] **Step 2: Frontend build**

Run: `cd frontend && npm run build`
Expected: green.

- [ ] **Step 3: Browser smoke via verifier-ui**

Invoke the `verifier-ui` skill. As `inventory_manager`: (a) receive a raw PO twice with a forced re-submit → assert qty logged once, one lot on the QC queue; (b) receive up to order, then re-receive → assert the over-receipt confirm dialog appears; (c) reverse the receipt → assert the quarantined lot disappears and the PO line qty drops; (d) release a lot via QC, then attempt reverse → assert the "can't be reversed" toast.

- [ ] **Step 4: Commit any fixes, then stop for review**

Do not merge/deploy. Report results and hand back to Tahsin (integrate + deploy happen from the primary `~/code/mflow` checkout after merge, per CLAUDE.md).

---

## Self-Review

**Spec coverage:**
- Guard — idempotency token → Tasks 3, 4 (+7-10 rollout). ✓
- Guard — soft over-receipt confirm → Tasks 1, 3, 4 (+7-10). ✓
- Self-describing receipts (enabler) → Task 2. ✓
- Reversal (pre-release gate) → Tasks 5, 6 (+7-10). ✓
- Edit = reverse + re-receive → Task 12. ✓
- All 5 kinds → raw (4,6), intermediate (7), packing (8), consumable (9), whitelabel (10). ✓
- Permissions receiver + managers → reuse each route's existing gate (`INV_ROLES` / `inv`). ✓
- Frontend → Tasks 11, 12. ✓
- Verify → Task 13. ✓

**Type consistency:** `reverseReceipt({orgId, poId, receiptId, by})` used identically in Tasks 6-10. `receiptOverRuns`/`overReceiptBlocked`/`alreadyApplied`/`parseReceiptToken` signatures fixed in Tasks 1, 3 and consumed unchanged. `receipts[]` fields (`receiptToken`, `lines`, `lotIds`, `reversedAt`, `reversedBy`) defined in Task 2 and referenced everywhere after.

**Open items the implementer must resolve during the tasks (flagged, not placeheld):**
1. Test-factory module — reuse the repo's existing L2 helpers; copy setup from an existing `test-*.ts` (Task 4 note).
2. White-label FG model + whether `recordWhiteLabelReceipt` returns a lot id — resolved by the read step in Task 10.
3. Exact frontend component paths + API-client/toast conventions — resolved by the grep/discover steps in Tasks 11-12.

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-07-31-receive-cap-and-receipt-reversal.md`. Two execution options:

1. **Subagent-Driven (recommended)** — fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** — execute tasks in this session with checkpoints for review.

Which approach?
