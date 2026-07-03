# PO Close-out Snapshots (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Guarantee durable, immutable per-PO history by writing a frozen `PoCloseout` snapshot (ordered / dispatched / received / MLOT) whenever a PO closes, and protecting that history from deletion.

**Architecture:** Reuse the existing lifecycle — `PoDraft` (per-run PO record), `maybeCompletePo` (all-dispatched close), `sweepExpiredPos` (expiry close), and the per-PO `Challan` records (durable dispatch + GRN). Add one new collection, `PoCloseout`, written per member PO at close via an idempotent upsert. Open POs are still derived live in later phases; closed POs read from these frozen snapshots.

**Tech Stack:** Express 5 + TypeScript + Mongoose (MongoDB), Vitest (`test-*.ts` files, `mongodb-memory-server` via `src/test/setup.ts`, route-contract harness in `src/test/http.ts`).

## Global Constraints

- Backend TS: `npx tsc --noEmit` must pass before every commit (`strict: true`, `module: commonjs`, `target: ES2020`).
- Firebase Admin v14: modular imports only (not relevant here, but no `import admin from 'firebase-admin'`).
- `orgId` always from `res.locals.orgId`, `createdBy`/uid always from `res.locals.uid` — never from `req.body`.
- Test files are named `src/test-*.ts` (Vitest `include: ['src/**/test-*.ts']`), NOT `*.test.ts`.
- MLOT is computed on a **GST-inclusive** basis throughout (ordered, dispatched, received all inclusive) so the three figures are comparable.
- Money helper of record: `challanDispatchedValue(lines, mode)` from `services/grnReconcile.ts` — reuse it, do not re-derive GST math.

---

## File Structure

- **Create** `backend/src/models/PoCloseout.ts` — the immutable snapshot model.
- **Create** `backend/src/services/poCloseout.ts` — `computeMlot` (pure), `memberPosFromDraft`, `dispatchedForPo`, `writeCloseoutsForRun`, `refreshCloseoutReconForChallan`.
- **Modify** `backend/src/services/poExpiry.ts` — call `writeCloseoutsForRun` from `maybeCompletePo` and `sweepExpiredPos`.
- **Modify** `backend/src/routes/challans.ts` — call `refreshCloseoutReconForChallan` after a GRN reconcile.
- **Modify** `backend/src/routes/po.ts` — hard-block `DELETE /:id` when dispatched challans or a `PoCloseout` exist for the PO.
- **Create tests** `backend/src/test-po-closeout.ts` (model + pure + service), `backend/src/test-po-closeout-hooks.ts` (maybeCompletePo + sweep + GRN refresh), and extend delete coverage in `backend/src/test-po-closeout-delete.ts`.

---

### Task 1: `PoCloseout` model

**Files:**
- Create: `backend/src/models/PoCloseout.ts`
- Test: `backend/src/test-po-closeout.ts`

**Interfaces:**
- Produces: Mongoose model `PoCloseout` with unique index `(orgId, poNumber, clientGstin)` and fields listed below.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-po-closeout.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoCloseout from './models/PoCloseout'

const ORG = 'test-closeout'

test('PoCloseout: create + unique (orgId, poNumber, clientGstin)', async () => {
  await connectDB()
  await PoCloseout.deleteMany({ orgId: ORG })
  const doc = await PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
    closeReason: 'all_dispatched', closedAt: new Date('2026-07-03'),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
    receivedValue: 10500, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [],
  })
  expect(doc.get('mlotTotal')).toBe(0)
  await expect(PoCloseout.create({
    orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'expired',
    closedAt: new Date(), orderedUnits: 1, orderedValue: 1, dispatchedUnits: 0,
    dispatchedValue: 0, dispatchGap: 1, mlotTotal: 1, challanIds: [],
  })).rejects.toThrow()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout.ts`
Expected: FAIL — `Cannot find module './models/PoCloseout'`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/models/PoCloseout.ts
import mongoose from 'mongoose'

// Immutable per-PO close-out snapshot. Written once (upserted) when a PO closes — all_dispatched or
// expired. Frozen historical facts; never recomputed. Money is GST-inclusive. reconGap is null until the
// PO's GRN reconciles (the one allowed post-close fill-in).
const PoCloseoutSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  clientName: String,
  closeReason: { type: String, enum: ['all_dispatched', 'expired'], required: true },
  closedAt: { type: Date, required: true },
  runPoLabel: String,                                              // the consolidated "A + B" it came from
  sourceRunDraftId: { type: mongoose.Schema.Types.ObjectId, ref: 'PoDraft' },
  orderedUnits: { type: Number, default: 0 },
  orderedValue: { type: Number, default: 0 },
  dispatchedUnits: { type: Number, default: 0 },
  dispatchedValue: { type: Number, default: 0 },
  receivedValue: { type: Number, default: null },
  dispatchGap: { type: Number, default: 0 },
  reconGap: { type: Number, default: null },                       // null until GRN reconciled
  mlotTotal: { type: Number, default: 0 },
  challanIds: { type: [mongoose.Schema.Types.ObjectId], ref: 'Challan', default: [] },
}, { timestamps: true })

PoCloseoutSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1 }, { unique: true })

export default mongoose.model('PoCloseout', PoCloseoutSchema)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout.ts`
Expected: PASS (2 assertions).

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/PoCloseout.ts backend/src/test-po-closeout.ts
git commit -m "feat(closeout): PoCloseout snapshot model + unique index"
```

---

### Task 2: `computeMlot` pure helper

**Files:**
- Create: `backend/src/services/poCloseout.ts`
- Test: `backend/src/test-po-closeout.ts` (append)

**Interfaces:**
- Produces: `computeMlot({ orderedValue, dispatchedValue, receivedValue }): { dispatchGap, reconGap, mlotTotal }`. `receivedValue: number | null` — when null, `reconGap` is null and MLOT excludes it. Shortfall-only: gaps clamp at 0 (GRN excess never credits).

- [ ] **Step 1: Write the failing test** (append to `test-po-closeout.ts`)

```ts
import { computeMlot } from './services/poCloseout'

test('computeMlot: dispatch gap on shortfall, recon gap shortfall-only, excess never credits', () => {
  // fully dispatched, no GRN yet
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: null }))
    .toEqual({ dispatchGap: 0, reconGap: null, mlotTotal: 0 })
  // expired with 300 undispatched
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 700, receivedValue: null }))
    .toEqual({ dispatchGap: 300, reconGap: null, mlotTotal: 300 })
  // dispatched 1000, client received 900 → 100 recon gap
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: 900 }))
    .toEqual({ dispatchGap: 0, reconGap: 100, mlotTotal: 100 })
  // GRN excess (received > dispatched) never credits
  expect(computeMlot({ orderedValue: 1000, dispatchedValue: 1000, receivedValue: 1100 }))
    .toEqual({ dispatchGap: 0, reconGap: 0, mlotTotal: 0 })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout.ts`
Expected: FAIL — `computeMlot` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/poCloseout.ts
export interface MlotInput { orderedValue: number; dispatchedValue: number; receivedValue: number | null }
export interface Mlot { dispatchGap: number; reconGap: number | null; mlotTotal: number }

// Shortfall-only: each gap clamps at 0 so GRN excess / over-dispatch never shows as negative MLOT.
export function computeMlot({ orderedValue, dispatchedValue, receivedValue }: MlotInput): Mlot {
  const dispatchGap = Math.max(0, round2(orderedValue - dispatchedValue))
  const reconGap = receivedValue == null ? null : Math.max(0, round2(dispatchedValue - receivedValue))
  return { dispatchGap, reconGap, mlotTotal: round2(dispatchGap + (reconGap ?? 0)) }
}

function round2(n: number): number { return Math.round(n * 100) / 100 }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poCloseout.ts backend/src/test-po-closeout.ts
git commit -m "feat(closeout): computeMlot pure helper (shortfall-only)"
```

---

### Task 3: `writeCloseoutsForRun` service

**Files:**
- Modify: `backend/src/services/poCloseout.ts`
- Test: `backend/src/test-po-closeout.ts` (append)

**Interfaces:**
- Consumes: `computeMlot` (Task 2); `challanDispatchedValue` from `services/grnReconcile.ts`; `PoDraft`, `Challan`, `PoCloseout` models.
- Produces:
  - `memberPosFromDraft(draft): { poNumber, clientGstin, orderedUnits, orderedValue }[]`
  - `dispatchedForPo(orgId, poNumber, clientGstin): Promise<{ units, value, receivedValue: number|null, challanIds: string[] }>`
  - `writeCloseoutsForRun(orgId, draftId, closeReason: 'all_dispatched'|'expired', now?): Promise<void>` — idempotent upsert per member PO.

- [ ] **Step 1: Write the failing test** (append)

```ts
// add near the other imports at the top of test-po-closeout.ts:
import mongoose from 'mongoose'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import { writeCloseoutsForRun } from './services/poCloseout'
// (connectDB and PoCloseout are already imported from Task 1)

test('writeCloseoutsForRun: one snapshot per member PO, frozen values, idempotent', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const draft = await PoDraft.create({
    orgId: ORG, poNumber: 'PO-A + PO-B', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'completed',
    sourcePos: [
      { poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-B', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] },
    ],
  })
  // PO-A fully dispatched (100 units), PO-B nothing dispatched.
  await Challan.create({
    orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter',
    createdBy: 'seed', lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }],
  })
  await writeCloseoutsForRun(ORG, String(draft._id), 'all_dispatched', new Date('2026-07-03'))

  const a = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' }).lean()
  const b = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-B' }).lean()
  expect(a!.orderedValue).toBe(10500)        // 100 * 100 * 1.05
  expect(a!.dispatchedValue).toBe(10500)
  expect(a!.dispatchGap).toBe(0)
  expect(b!.orderedValue).toBe(5250)         // 50 * 100 * 1.05
  expect(b!.dispatchedValue).toBe(0)
  expect(b!.dispatchGap).toBe(5250)          // all of PO-B stranded
  // idempotent: re-run does not duplicate
  await writeCloseoutsForRun(ORG, String(draft._id), 'all_dispatched', new Date('2026-07-03'))
  expect(await PoCloseout.countDocuments({ orgId: ORG })).toBe(2)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout.ts`
Expected: FAIL — `writeCloseoutsForRun` not exported.

- [ ] **Step 3: Write minimal implementation** (append to `services/poCloseout.ts`)

```ts
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import { challanDispatchedValue } from './grnReconcile'

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy']

export interface MemberPo { poNumber: string; clientGstin: string; orderedUnits: number; orderedValue: number }

// Ordered units/value per individual member PO, GST-inclusive, from the run draft's sourcePos.
// Legacy single-PO drafts (no sourcePos) fall back to the draft's own lines.
export function memberPosFromDraft(draft: any): MemberPo[] {
  const gstin = draft.get('clientGstin') as string
  const sourcePos = (draft.get('sourcePos') as any[] | undefined)
  const rows = sourcePos?.length
    ? sourcePos.map(sp => ({ poNumber: sp.poNumber as string, clientGstin: (sp.clientGstin as string) ?? gstin, lines: sp.lines as any[] }))
    : [{ poNumber: draft.get('poNumber') as string, clientGstin: gstin, lines: (draft.get('lines') as any[]) ?? [] }]
  return rows.map(r => {
    let orderedUnits = 0, orderedValue = 0
    for (const l of r.lines ?? []) {
      const qty = Number(l.qty) || 0, price = Number(l.unitPrice) || 0, gst = Number(l.gstRate) || 0
      orderedUnits += qty
      orderedValue += qty * price * (1 + gst / 100)
    }
    return { poNumber: r.poNumber, clientGstin: r.clientGstin, orderedUnits, orderedValue: round2(orderedValue) }
  })
}

// Dispatched units/value + received value for one PO, summed over its dispatched challans.
export async function dispatchedForPo(orgId: string, poNumber: string, clientGstin: string): Promise<{
  units: number; value: number; receivedValue: number | null; challanIds: string[]
}> {
  const challans = await Challan.find({ orgId, clientGstin, poNumbers: poNumber, status: { $in: DISPATCHED_STATUSES } }).lean()
  let units = 0, value = 0, received = 0, anyGrn = false
  const challanIds: string[] = []
  for (const c of challans) {
    challanIds.push(String(c._id))
    const lines = (c.lines as any[]).map(l => ({ clientSku: l.clientSku, batchCode: l.batchCode, dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice ?? 0, gstRate: l.gstRate ?? 0 }))
    units += lines.reduce((s, l) => s + (Number(l.dispatchedUnits) || 0), 0)
    value += challanDispatchedValue(lines, (c.gstMode as 'intra' | 'inter') ?? 'inter')
    const recon = (c as any).grnReconciliation
    if (recon && typeof recon.totalReceivedValue === 'number') { received += recon.totalReceivedValue; anyGrn = true }
  }
  return { units, value: round2(value), receivedValue: anyGrn ? round2(received) : null, challanIds }
}

// Write/upsert one immutable snapshot per member PO of a closed run. Idempotent on (orgId, poNumber, clientGstin).
export async function writeCloseoutsForRun(
  orgId: string, draftId: string, closeReason: 'all_dispatched' | 'expired', now: Date = new Date(),
): Promise<void> {
  const draft = await PoDraft.findOne({ _id: draftId, orgId })
  if (!draft) return
  const members = memberPosFromDraft(draft)
  for (const m of members) {
    const d = await dispatchedForPo(orgId, m.poNumber, m.clientGstin)
    const mlot = computeMlot({ orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue })
    await PoCloseout.updateOne(
      { orgId, poNumber: m.poNumber, clientGstin: m.clientGstin },
      { $set: {
        clientName: draft.get('clientName'), closeReason, closedAt: now,
        runPoLabel: draft.get('poNumber'), sourceRunDraftId: draft._id,
        orderedUnits: m.orderedUnits, orderedValue: m.orderedValue,
        dispatchedUnits: d.units, dispatchedValue: d.value, receivedValue: d.receivedValue,
        dispatchGap: mlot.dispatchGap, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal,
        challanIds: d.challanIds,
      } },
      { upsert: true },
    )
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poCloseout.ts backend/src/test-po-closeout.ts
git commit -m "feat(closeout): writeCloseoutsForRun (per-PO snapshot, GST-inclusive, idempotent)"
```

---

### Task 4: Hook `maybeCompletePo` (all-dispatched close)

**Files:**
- Modify: `backend/src/services/poExpiry.ts:84-93`
- Test: `backend/src/test-po-closeout-hooks.ts`

**Interfaces:**
- Consumes: `writeCloseoutsForRun` (Task 3).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-po-closeout-hooks.ts
import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import { maybeCompletePo } from './services/poExpiry'

const ORG = 'test-closeout-hooks'

test('maybeCompletePo writes a snapshot when the last job dispatches', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), status: 'dispatched', createdBy: 'seed' })
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [job._id],
    sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  await maybeCompletePo(ORG, String(job._id))
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' }).lean()
  expect(snap!.closeReason).toBe('all_dispatched')
  expect(snap!.dispatchGap).toBe(0)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts -t maybeCompletePo`
Expected: FAIL — snapshot is null (hook not wired).

- [ ] **Step 3: Write minimal implementation**

Add the import at the top of `backend/src/services/poExpiry.ts` (after the existing model imports, around line 6):

```ts
import { writeCloseoutsForRun } from './poCloseout'
```

Replace the body of `maybeCompletePo` (lines 84-93) with:

```ts
// When all non-cancelled jobs of a (created) PO are dispatched, flip it to completed + snapshot.
export async function maybeCompletePo(orgId: string, jobId: string): Promise<void> {
  const po = await PoDraft.findOne({ orgId, createdJobIds: jobId, status: 'created' })
  if (!po) return
  const jobs = await ProductionJob.find({ _id: { $in: po.get('createdJobIds') as any[] } }).select('status')
  const active = jobs.filter(j => j.get('status') !== 'cancelled')
  if (active.length > 0 && active.every(j => j.get('status') === 'dispatched')) {
    po.set('status', 'completed')
    await po.save()
    await writeCloseoutsForRun(orgId, String(po._id), 'all_dispatched')
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts -t maybeCompletePo && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poExpiry.ts backend/src/test-po-closeout-hooks.ts
git commit -m "feat(closeout): snapshot on all-dispatched close (maybeCompletePo)"
```

---

### Task 5: Hook `sweepExpiredPos` (expiry close)

**Files:**
- Modify: `backend/src/services/poExpiry.ts:46-51`
- Test: `backend/src/test-po-closeout-hooks.ts` (append)

**Interfaces:**
- Consumes: `writeCloseoutsForRun` (Task 3, already imported in Task 4).

- [ ] **Step 1: Write the failing test** (append)

```ts
import { sweepExpiredPos } from './services/poExpiry'

test('sweepExpiredPos writes an expired snapshot with the stranded remainder as dispatchGap', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-06-01'), status: 'pending', createdBy: 'seed' })
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-X', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [job._id],
    poExpiryDate: new Date('2026-06-15'), sourcePos: [{ poNumber: 'PO-X', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  await sweepExpiredPos(ORG, new Date('2026-06-20'))
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-X' }).lean()
  expect(snap!.closeReason).toBe('expired')
  expect(snap!.dispatchedValue).toBe(0)
  expect(snap!.dispatchGap).toBe(10500)      // nothing dispatched → whole order stranded
  expect((await ProductionJob.findById(job._id))!.get('status')).toBe('expired')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts -t sweepExpiredPos`
Expected: FAIL — snapshot is null.

- [ ] **Step 3: Write minimal implementation**

In `backend/src/services/poExpiry.ts`, replace the PoDraft-update block inside the `sweepExpiredPos` loop (lines 46-50) with a version that snapshots after a successful expiry:

```ts
    const upd = await PoDraft.updateOne(
      { _id: po._id, status: { $in: ['review', 'created'] } },
      { $set: { status: 'expired', expiredAt: now } },
    )
    if (upd.modifiedCount) {
      expiredPoIds.push(String(po._id))
      await writeCloseoutsForRun(po.get('orgId') as string, String(po._id), 'expired', now)
    }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts && npx tsc --noEmit`
Expected: PASS (both hook tests); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poExpiry.ts backend/src/test-po-closeout-hooks.ts
git commit -m "feat(closeout): snapshot on expiry close (sweepExpiredPos)"
```

---

### Task 6: Refresh `reconGap` when a GRN arrives after close

**Files:**
- Modify: `backend/src/services/poCloseout.ts` (add `refreshCloseoutReconForChallan`)
- Modify: `backend/src/routes/challans.ts:321-372` (call it after save)
- Test: `backend/src/test-po-closeout-hooks.ts` (append)

**Interfaces:**
- Consumes: `Challan`, `PoCloseout`, `dispatchedForPo`, `computeMlot`.
- Produces: `refreshCloseoutReconForChallan(orgId, challanId): Promise<void>` — best-effort; no-op if the PO has no snapshot yet.

- [ ] **Step 1: Write the failing test** (append)

```ts
import Challan from './models/Challan'
import { refreshCloseoutReconForChallan } from './services/poCloseout'

test('refreshCloseoutReconForChallan fills reconGap on an existing snapshot', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const ch = await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-R'], status: 'reconciled', gstMode: 'inter', createdBy: 'seed',
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 100, unitSellPrice: 100, gstRate: 5 }],
    grnReconciliation: { totalReceivedValue: 9450, totalInvoiced: 10500, totalValueVariance: 1050, hasDiscrepancy: true, lines: [] } })
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-R', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(),
    orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500, receivedValue: null, dispatchGap: 0, reconGap: null, mlotTotal: 0, challanIds: [ch._id] })
  await refreshCloseoutReconForChallan(ORG, String(ch._id))
  const snap = await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-R' }).lean()
  expect(snap!.receivedValue).toBe(9450)
  expect(snap!.reconGap).toBe(1050)          // 10500 dispatched − 9450 received
  expect(snap!.mlotTotal).toBe(1050)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts -t refreshCloseout`
Expected: FAIL — `refreshCloseoutReconForChallan` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/poCloseout.ts`:

```ts
// After a GRN reconciles a challan whose PO already closed, refresh that snapshot's reconGap/MLOT.
// dispatchGap + orderedValue stay frozen; only the received/recon side fills in. No-op if no snapshot.
export async function refreshCloseoutReconForChallan(orgId: string, challanId: string): Promise<void> {
  const ch = await Challan.findOne({ _id: challanId, orgId }).select('poNumbers clientGstin').lean()
  if (!ch) return
  const poNumber = ((ch.poNumbers as string[]) ?? [])[0]
  if (!poNumber) return
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin: ch.clientGstin as string })
  if (!snap) return
  const d = await dispatchedForPo(orgId, poNumber, ch.clientGstin as string)
  const mlot = computeMlot({ orderedValue: snap.get('orderedValue'), dispatchedValue: snap.get('dispatchedValue'), receivedValue: d.receivedValue })
  snap.set({ receivedValue: d.receivedValue, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal })
  await snap.save()
}
```

Wire it into the GRN route. In `backend/src/routes/challans.ts`, immediately after `await c.save()` in the `POST /:id/grn` handler (the line right before `res.json(c)` near line 367), add:

```ts
    await c.save()
    // If this PO already closed, fill in the snapshot's reconGap (best-effort, non-fatal).
    try { await refreshCloseoutReconForChallan(orgId, String(c._id)) } catch (e) { console.error('[closeout recon refresh]', e) }
    res.json(c)
```

Add the import near the other service imports at the top of `challans.ts`:

```ts
import { refreshCloseoutReconForChallan } from '../services/poCloseout'
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout-hooks.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/poCloseout.ts backend/src/routes/challans.ts backend/src/test-po-closeout-hooks.ts
git commit -m "feat(closeout): refresh reconGap on post-close GRN"
```

---

### Task 7: Delete-protection — history cannot be erased

**Files:**
- Modify: `backend/src/routes/po.ts:438-465` (`DELETE /:id`)
- Test: `backend/src/test-po-closeout-delete.ts`

**Interfaces:**
- Consumes: `Challan`, `PoCloseout` models; `memberPosFromDraft` (Task 3) to derive the PO's member PO numbers.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-po-closeout-delete.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import mongoose from 'mongoose'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('DELETE /api/po/:id refuses when dispatch history exists', () => {
  beforeAll(async () => { await connectDB() })

  it('blocks delete (even with force) when a dispatched challan exists for the PO', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-H', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', createdJobIds: [],
      sourcePos: [{ poNumber: 'PO-H', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-H'], status: 'dispatched', createdBy: 'seed',
      lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }] })
    const res = await as(mgr(org)).delete(`/api/po/${draft._id}`).send({ force: true })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('dispatch_history_exists')
    expect(await PoDraft.findById(draft._id)).not.toBeNull()   // still there
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-po-closeout-delete.ts`
Expected: FAIL — delete returns 200, PO is gone.

- [ ] **Step 3: Write minimal implementation**

Add imports near the top of `backend/src/routes/po.ts`:

```ts
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import { memberPosFromDraft } from '../services/poCloseout'
```

In `DELETE /:id`, after loading `draft` and before the `completed`/force check (i.e. right after line 442's not-found guard), insert the hard block:

```ts
    // History cannot be erased: refuse if any member PO has a dispatched challan or a close-out snapshot.
    const memberPoNos = memberPosFromDraft(draft).map(m => m.poNumber)
    if (memberPoNos.length) {
      const [hasChallan, hasCloseout] = await Promise.all([
        Challan.exists({ orgId: res.locals.orgId, poNumbers: { $in: memberPoNos }, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }),
        PoCloseout.exists({ orgId: res.locals.orgId, poNumber: { $in: memberPoNos } }),
      ])
      if (hasChallan || hasCloseout) return res.status(409).json({ error: 'dispatch_history_exists' })
    }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-po-closeout-delete.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/po.ts backend/src/test-po-closeout-delete.ts
git commit -m "feat(closeout): hard-block PO delete when dispatch history exists"
```

---

## Final verification

- [ ] **Run the full backend suite**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Expected: all green (existing + the new `test-po-closeout*.ts`), tsc clean. If any pre-existing PO test broke, reconcile before proceeding — the hooks now write snapshots inside `maybeCompletePo`/`sweepExpiredPos`, so a test that closes a PO will also create a `PoCloseout` (it should not assert "no other collections wrote", but if one does, update it).

## Notes for Phases 2 & 3 (not in this plan)

- Phase 2 simplifies the dispatch UX (drop PDFs/logistics, one-click dispatch + `ewayBillNo`) — it will change *how* challans are created, but the snapshot service reads challans generically, so Phase 1 stays valid.
- Phase 3 (Dispatch History page) reads `PoCloseout` for closed rows and derives open rows live — Phase 1 is its data foundation.
- Optional one-time backfill (snapshots for already-closed runs) is a separate small script; decide at Phase 3 whether to run it.
