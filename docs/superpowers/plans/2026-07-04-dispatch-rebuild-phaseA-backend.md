# Dispatch Rebuild — Phase A (backend) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the dispatch backend so consolidated jobs close cumulatively, dispatch is validated per-PO and per-job, POs close explicitly (or by expiry) per member-PO, and a PO can accept multiple GRNs.

**Architecture:** Add a `dispatchOps.ts` service holding the cumulative/remaining/validation/closure helpers, then rework the finalize endpoint (`POST /challans/finalize`) and `GET /challans/eligible` to use them. Closure is per member-PO (a member PO is "closed" when it has a `PoCloseout`). Frontend (Phase B) and prod data cleanup (Phase C) are separate plans.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Vitest (`src/test-*.ts`, `mongodb-memory-server` via `src/test/setup.ts`, route harness `src/test/http.ts`).

## Global Constraints

- Backend `npx tsc --noEmit` (from `backend/`) clean before each commit. Test files `src/test-*.ts`.
- `orgId` from `res.locals.orgId`, `uid` from `res.locals.uid` — never `req.body`. Explicit field allowlists.
- Money GST-inclusive via `challanDispatchedValue` (from `services/grnReconcile.ts`).
- **Per-PO challan invariant (go-forward):** each dispatch challan has exactly one PO (`poNumbers: [po]`) and its line `dispatchedUnits` are that PO's units for the job. Legacy shared challans are normalized in Phase C.
- A member PO is **closed** iff a `PoCloseout` exists for `(orgId, poNumber, clientGstin)`.

---

### Task 1: Dispatch helpers — remaining-ordered, remaining-packed, closed-PO

**Files:**
- Create: `backend/src/services/dispatchOps.ts`
- Test: `backend/src/test-dispatch-ops.ts`

**Interfaces:**
- Consumes: `PoDraft`, `ProductionJob`, `Challan`, `PoCloseout` models; `memberPosFromDraft` from `services/poCloseout.ts`.
- Produces:
  - `dispatchedToPo(orgId, poNumber, clientGstin): Promise<Map<string, number>>` — units already dispatched to this PO, keyed by clientSku (summed over dispatched challans whose `poNumbers` includes the PO).
  - `orderedForPoBySku(draft, poNumber): Map<string, number>` — that PO's ordered units per clientSku from `sourcePos`.
  - `dispatchedTotalByJob(orgId, jobIds: string[]): Promise<Map<string, number>>` — units dispatched across ALL dispatched challans, keyed by jobId.
  - `isPoClosed(orgId, poNumber, clientGstin): Promise<boolean>` — a `PoCloseout` exists.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatch-ops.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import Challan from './models/Challan'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import { dispatchedToPo, dispatchedTotalByJob, isPoClosed } from './services/dispatchOps'

const ORG = 'disp-ops-test'

test('dispatchedToPo + dispatchedTotalByJob + isPoClosed', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 100 })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 30 }] })
  const toPo = await dispatchedToPo(ORG, 'PO-A', 'G1')
  expect(toPo.get('S1')).toBe(30)
  const byJob = await dispatchedTotalByJob(ORG, [String(job._id)])
  expect(byJob.get(String(job._id))).toBe(30)
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(false)
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-A', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 100, orderedValue: 0, dispatchedUnits: 30, dispatchedValue: 0, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  expect(await isPoClosed(ORG, 'PO-A', 'G1')).toBe(true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts`
Expected: FAIL — `Cannot find module './services/dispatchOps'`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/dispatchOps.ts
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import PoCloseout from '../models/PoCloseout'

const DISPATCHED = ['dispatched', 'reconciled', 'discrepancy']

// Units already dispatched to ONE PO, keyed by clientSku (over that PO's dispatched challans).
export async function dispatchedToPo(orgId: string, poNumber: string, clientGstin: string): Promise<Map<string, number>> {
  const challans = await Challan.find({ orgId, clientGstin, poNumbers: poNumber, status: { $in: DISPATCHED } }).select('lines').lean()
  const m = new Map<string, number>()
  for (const c of challans) for (const l of (c.lines as any[])) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.dispatchedUnits) || 0))
  return m
}

// That PO's ordered units per clientSku, from the run draft's sourcePos.
export function orderedForPoBySku(draft: any, poNumber: string): Map<string, number> {
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
  const lines = sp ? sp.lines : (draft.get('poNumber') === poNumber ? draft.get('lines') : [])
  const m = new Map<string, number>()
  for (const l of (lines as any[]) ?? []) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + (Number(l.qty) || 0))
  return m
}

// Units dispatched across ALL dispatched challans, keyed by jobId.
export async function dispatchedTotalByJob(orgId: string, jobIds: string[]): Promise<Map<string, number>> {
  const challans = await Challan.find({ orgId, status: { $in: DISPATCHED }, 'lines.jobId': { $in: jobIds } }).select('lines').lean()
  const m = new Map<string, number>()
  const want = new Set(jobIds)
  for (const c of challans) for (const l of (c.lines as any[])) { const j = String(l.jobId); if (want.has(j)) m.set(j, (m.get(j) ?? 0) + (Number(l.dispatchedUnits) || 0)) }
  return m
}

export async function isPoClosed(orgId: string, poNumber: string, clientGstin: string): Promise<boolean> {
  return !!(await PoCloseout.exists({ orgId, poNumber, clientGstin }))
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchOps.ts backend/src/test-dispatch-ops.ts
git commit -m "feat(dispatch): dispatchOps helpers (per-PO dispatched, ordered, closed)"
```

---

### Task 2: Cumulative job-dispatch flip

**Files:**
- Modify: `backend/src/services/dispatchOps.ts` (add `refreshJobDispatchState`)
- Test: `backend/src/test-dispatch-ops.ts` (append)

**Interfaces:**
- Consumes: `dispatchedTotalByJob` (Task 1); `ProductionJob`, `Challan`.
- Produces: `refreshJobDispatchState(orgId, jobId): Promise<void>` — recomputes cumulative dispatched across all the job's dispatched challans; sets `dispatchState='dispatched'` + `status='dispatched'` when `cumulative >= packedUnits`, else `dispatchState='partially_dispatched'` (status unchanged). Sets `challanId` to any one dispatched challan for back-compat.

- [ ] **Step 1: Write the failing test** (append)

```ts
import { refreshJobDispatchState } from './services/dispatchOps'

test('refreshJobDispatchState: partial until cumulative reaches packed, then dispatched', async () => {
  await connectDB()
  await Promise.all([Challan.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', status: 'completed', packedUnits: 100, sourceAllocations: [{ poNumber: 'PO-A', units: 60 }, { poNumber: 'PO-B', units: 40 }] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 60 }] })
  await refreshJobDispatchState(ORG, String(job._id))
  expect((await ProductionJob.findById(job._id))!.get('dispatchState')).toBe('partially_dispatched')   // 60 of 100
  await Challan.create({ orgId: ORG, clientGstin: 'G1', poNumbers: ['PO-B'], status: 'dispatched', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 40 }] })
  await refreshJobDispatchState(ORG, String(job._id))
  const j = await ProductionJob.findById(job._id)
  expect(j!.get('dispatchState')).toBe('dispatched')   // 100 of 100 cumulative
  expect(j!.get('status')).toBe('dispatched')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts -t refreshJobDispatchState`
Expected: FAIL — `refreshJobDispatchState` not exported.

- [ ] **Step 3: Write minimal implementation** (append to `dispatchOps.ts`)

```ts
// Set a job's dispatchState from CUMULATIVE dispatched units across ALL its dispatched challans (fixes the
// per-single-challan bug that left consolidated jobs stuck at partially_dispatched).
export async function refreshJobDispatchState(orgId: string, jobId: string): Promise<void> {
  const job = await ProductionJob.findById(jobId)
  if (!job || String(job.get('orgId')) !== orgId) return
  const total = (await dispatchedTotalByJob(orgId, [jobId])).get(jobId) ?? 0
  const packed = Number(job.get('packedUnits')) || 0
  const full = total >= packed && packed > 0
  const anyChallan = await Challan.findOne({ orgId, status: { $in: DISPATCHED }, 'lines.jobId': jobId }).select('_id').lean()
  job.set({
    dispatchState: total <= 0 ? 'not_dispatched' : full ? 'dispatched' : 'partially_dispatched',
    ...(anyChallan ? { challanId: anyChallan._id } : {}),
    ...(full ? { status: 'dispatched' } : {}),
  })
  await job.save()
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchOps.ts backend/src/test-dispatch-ops.ts
git commit -m "feat(dispatch): cumulative job dispatch-state (refreshJobDispatchState)"
```

---

### Task 3: Validation — both caps (pure)

**Files:**
- Modify: `backend/src/services/dispatchOps.ts` (add `validateDispatchLines`)
- Test: `backend/src/test-dispatch-ops.ts` (append)

**Interfaces:**
- Produces: `validateDispatchLines(entries): { ok: boolean; violations: {poNumber, clientSku, reason: 'over_ordered'|'over_packed', limit, entered}[] }` where each `entry = { poNumber, clientSku, entered, remainingOrdered, remainingPacked }`. `remainingPacked` is per (clientSku) shared across POs — the caller passes the same value on each PO's entry for a SKU; validation sums entered-per-SKU across POs against it.

- [ ] **Step 1: Write the failing test** (append)

```ts
import { validateDispatchLines } from './services/dispatchOps'

test('validateDispatchLines: per-PO over-order and per-SKU over-packed both caught', () => {
  // PO-A ordered-remaining 60, PO-B 40, packed-remaining 100 for SKU S1.
  const base = (po: string, entered: number, ro: number) => ({ poNumber: po, clientSku: 'S1', entered, remainingOrdered: ro, remainingPacked: 100 })
  expect(validateDispatchLines([base('PO-A', 60, 60), base('PO-B', 40, 40)]).ok).toBe(true)         // exact
  expect(validateDispatchLines([base('PO-A', 70, 60), base('PO-B', 40, 40)]).violations[0].reason).toBe('over_ordered')  // PO-A over its order
  const over = validateDispatchLines([base('PO-A', 60, 60), base('PO-B', 50, 40)])                  // PO-B over order AND total 110 > packed 100
  expect(over.ok).toBe(false)
  expect(over.violations.some(v => v.reason === 'over_packed')).toBe(true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts -t validateDispatchLines`
Expected: FAIL — not exported.

- [ ] **Step 3: Write minimal implementation** (append to `dispatchOps.ts`)

```ts
export interface DispatchEntry { poNumber: string; clientSku: string; entered: number; remainingOrdered: number; remainingPacked: number }
export interface DispatchViolation { poNumber: string; clientSku: string; reason: 'over_ordered' | 'over_packed'; limit: number; entered: number }

// Cap 1 (per-PO): entered <= remainingOrdered for that PO+SKU. Cap 2 (production): Σ entered per SKU across
// POs <= remainingPacked for that SKU.
export function validateDispatchLines(entries: DispatchEntry[]): { ok: boolean; violations: DispatchViolation[] } {
  const violations: DispatchViolation[] = []
  for (const e of entries) {
    if (e.entered > e.remainingOrdered) violations.push({ poNumber: e.poNumber, clientSku: e.clientSku, reason: 'over_ordered', limit: e.remainingOrdered, entered: e.entered })
  }
  const bySku = new Map<string, { sum: number; packed: number }>()
  for (const e of entries) { const g = bySku.get(e.clientSku) ?? { sum: 0, packed: e.remainingPacked }; g.sum += e.entered; bySku.set(e.clientSku, g) }
  for (const [sku, g] of bySku) if (g.sum > g.packed) violations.push({ poNumber: '*', clientSku: sku, reason: 'over_packed', limit: g.packed, entered: g.sum })
  return { ok: violations.length === 0, violations }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-ops.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchOps.ts backend/src/test-dispatch-ops.ts
git commit -m "feat(dispatch): validateDispatchLines (per-PO + per-SKU caps)"
```

---

### Task 4: Per-member-PO closure — `closeMemberPo`

**Files:**
- Modify: `backend/src/services/dispatchOps.ts` (add `closeMemberPo`)
- Test: `backend/src/test-dispatch-close.ts`

**Interfaces:**
- Consumes: `writeCloseoutsForRun` is NOT reused (it closes the whole run); instead reuse the per-PO snapshot write by calling `writeCloseoutsForRun` semantics for one PO — but simplest: write the `PoCloseout` for one member PO directly using `memberPosFromDraft` + `dispatchedForPo` + `computeMlot` (all from `services/poCloseout.ts`). `ProductionJob`, `PoDraft`, `PoCloseout`.
- Produces: `closeMemberPo(orgId, draftId, poNumber, clientGstin, now?): Promise<void>` — writes the PO's `PoCloseout` snapshot, cancels its **single-PO** open jobs (jobs whose only `sourceAllocations.poNumber` is this PO, or `poNumber===this` with no multi-PO allocations, that are not yet fully dispatched → set `status:'cancelled'`), and if this was the run's last open member PO, sets `PoDraft.status='completed'`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatch-close.ts
import { test, expect } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import { closeMemberPo } from './services/dispatchOps'

const ORG = 'disp-close-test'

test('closeMemberPo: snapshot written, single-PO open job cancelled, run completes when last PO closes', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG })])
  const draft = await PoDraft.create({ orgId: ORG, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-A', clientGstin: 'G1', status: 'completed', packedUnits: 100, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
  await draft.updateOne({ createdJobIds: [job._id] })
  await closeMemberPo(ORG, String(draft._id), 'PO-A', 'G1')
  expect(await PoCloseout.findOne({ orgId: ORG, poNumber: 'PO-A' })).not.toBeNull()
  expect((await ProductionJob.findById(job._id))!.get('status')).toBe('cancelled')   // single-PO open job cancelled
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('completed')        // last (only) member PO closed
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-close.ts`
Expected: FAIL — `closeMemberPo` not exported.

- [ ] **Step 3: Write minimal implementation** (append to `dispatchOps.ts`)

```ts
import PoDraft from '../models/PoDraft'
import { memberPosFromDraft, dispatchedForPo, computeMlot } from './poCloseout'

// Close ONE member PO: write its immutable PoCloseout snapshot, cancel its single-PO open jobs, and if it
// was the run's last open member PO, complete the run.
export async function closeMemberPo(orgId: string, draftId: string, poNumber: string, clientGstin: string, now: Date = new Date()): Promise<void> {
  const draft = await PoDraft.findOne({ _id: draftId, orgId })
  if (!draft) return
  const member = memberPosFromDraft(draft).find(m => m.poNumber === poNumber && m.clientGstin === clientGstin)
  if (member) {
    const d = await dispatchedForPo(orgId, poNumber, clientGstin)
    const mlot = computeMlot({ orderedValue: member.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue })
    await PoCloseout.updateOne({ orgId, poNumber, clientGstin }, { $set: {
      clientName: draft.get('clientName'), closeReason: 'all_dispatched', closedAt: now, runPoLabel: draft.get('poNumber'), sourceRunDraftId: draft._id,
      orderedUnits: member.orderedUnits, orderedValue: member.orderedValue, dispatchedUnits: d.units, dispatchedValue: d.value,
      receivedValue: d.receivedValue, dispatchGap: mlot.dispatchGap, reconGap: mlot.reconGap, mlotTotal: mlot.mlotTotal, challanIds: d.challanIds,
    } }, { upsert: true })
  }
  // Cancel this PO's SINGLE-PO open jobs (jobs whose allocation is only this PO), not yet fully dispatched.
  const jobIds = ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId, status: { $in: ['pending', 'in_progress', 'qc_hold', 'completed'] } })
  for (const j of jobs) {
    const allocs = ((j.get('sourceAllocations') as any[]) ?? []).map(a => a.poNumber)
    const onlyThisPo = allocs.length ? allocs.every(p => p === poNumber) : j.get('poNumber') === poNumber
    if (j.get('dispatchState') !== 'dispatched' && onlyThisPo) { j.set('status', 'cancelled'); await j.save() }
  }
  // Complete the run when every member PO now has a closeout.
  const members = memberPosFromDraft(draft)
  const closedCount = await PoCloseout.countDocuments({ orgId, poNumber: { $in: members.map(m => m.poNumber) }, clientGstin })
  if (closedCount >= members.length) await PoDraft.updateOne({ _id: draft._id, status: 'created' }, { $set: { status: 'completed' } })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-close.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchOps.ts backend/src/test-dispatch-close.ts
git commit -m "feat(dispatch): closeMemberPo (snapshot + cancel single-PO jobs + complete run)"
```

---

### Task 5: Batch finalize endpoint — `POST /challans/finalize`

**Files:**
- Modify: `backend/src/routes/challans.ts` (add `POST /finalize`; keep the old `POST /:id/dispatch` for now but it's superseded)
- Modify: `backend/src/services/dispatchOps.ts` (add `draftForMemberPo`)
- Test: `backend/src/test-dispatch-finalize.ts`

**Interfaces:**
- Consumes: `dispatchedToPo`, `orderedForPoBySku`, `dispatchedTotalByJob`, `validateDispatchLines`, `refreshJobDispatchState`, `closeMemberPo`, `draftForMemberPo`; existing `assignInvoiceNo`, `gstMode`, `recordDispatch`, `completeDispatchTask`.
- Produces:
  - `draftForMemberPo(orgId, poNumber, clientGstin): Promise<PoDraftDoc | null>` — the run draft that lists this member PO (in `sourcePos` or as its own `poNumber`).
  - `POST /api/challans/finalize` body `{ challanIds: string[], close: boolean, ewayBillNo?, externalInvoiceNo? }` → validates both caps across the draft challans, dispatches them, cumulative-flips their jobs, and (if `close`) closes each distinct member PO. `409 { error:'validation', violations }` on cap violation; `409 { error:'po_closed', poNumber }` if any target PO is already closed.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatch-finalize.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('POST /api/challans/finalize', () => {
  beforeAll(async () => { await connectDB() })

  it('rejects over-ordered, then dispatches + closes on valid close=true', async () => {
    const org = await makeOrg()
    const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-A', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
      sourcePos: [{ poNumber: 'PO-A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] }] })
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
      poNumber: 'PO-A', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 100, sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
    await draft.updateOne({ createdJobIds: [job._id] })
    const over = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 140, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    const bad = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true })
    expect(bad.status).toBe(409); expect(bad.body.error).toBe('validation')
    await over.updateOne({ 'lines.0.dispatchedUnits': 100 })
    const ok = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(over._id)], close: true })
    expect(ok.status).toBe(200)
    expect((await Challan.findById(over._id))!.get('status')).toBe('dispatched')
    expect((await ProductionJob.findById(job._id))!.get('dispatchState')).toBe('dispatched')
    expect(await PoCloseout.findOne({ orgId: org, poNumber: 'PO-A' })).not.toBeNull()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts`
Expected: FAIL — route 404.

- [ ] **Step 3: Write minimal implementation**

Add `draftForMemberPo` to `dispatchOps.ts`:

```ts
export async function draftForMemberPo(orgId: string, poNumber: string, clientGstin: string) {
  return PoDraft.findOne({ orgId, status: { $ne: 'discarded' }, $or: [{ 'sourcePos.poNumber': poNumber }, { poNumber, sourcePos: { $exists: false } }] })
}
```

Add the route to `backend/src/routes/challans.ts` (declare BEFORE `POST /:id/...` routes; reuse the file's `canOperate` gate + existing imports `assignInvoiceNo`, `gstMode`, `recordDispatch`, `completeDispatchTask`, `Organization`, `ProductionJob`, `Challan`). Import the helpers from `../services/dispatchOps`:

```ts
router.post('/finalize', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const ids = Array.isArray(req.body?.challanIds) ? req.body.challanIds.map(String) : []
  const close = req.body?.close === true
  if (!ids.length) return res.status(400).json({ error: 'no_challans' })
  const challans = await Challan.find({ _id: { $in: ids }, orgId, status: 'draft' })
  if (challans.length !== ids.length) return res.status(404).json({ error: 'not_found' })

  // Reject if any target member PO is already closed.
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    if (po && await isPoClosed(orgId, po, c.get('clientGstin'))) return res.status(409).json({ error: 'po_closed', poNumber: po })
  }

  // Build validation entries (both caps).
  const jobIds = [...new Set(challans.flatMap(c => (c.get('lines') as any[]).map(l => String(l.jobId))))]
  const jobs = await ProductionJob.find({ orgId, _id: { $in: jobIds } }).select('packedUnits').lean()
  const packedByJob = new Map(jobs.map(j => [String(j._id), Number(j.packedUnits) || 0]))
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobIds)
  const entries: any[] = []
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    const clientGstin = c.get('clientGstin') as string
    const draft = po ? await draftForMemberPo(orgId, po, clientGstin) : null
    const ordered = draft ? orderedForPoBySku(draft, po) : new Map<string, number>()
    const dispToPo = po ? await dispatchedToPo(orgId, po, clientGstin) : new Map<string, number>()
    for (const l of (c.get('lines') as any[])) {
      const entered = Number(l.dispatchedUnits) || 0
      const remainingOrdered = (ordered.get(l.clientSku) ?? Infinity) - (dispToPo.get(l.clientSku) ?? 0)
      const remainingPacked = (packedByJob.get(String(l.jobId)) ?? Infinity) - (alreadyByJob.get(String(l.jobId)) ?? 0)
      entries.push({ poNumber: po, clientSku: l.clientSku, entered, remainingOrdered, remainingPacked })
    }
  }
  const v = validateDispatchLines(entries)
  if (!v.ok) return res.status(409).json({ error: 'validation', violations: v.violations })

  // Pricing gate (unchanged) then dispatch each challan.
  const org = await Organization.findOne({ slug: orgId })
  const orgGstin = org?.get('company')?.gstin
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined
  const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : undefined
  for (const c of challans) {
    const missing = (c.get('lines') as any[]).filter(l => l.unitSellPrice == null || l.gstRate == null || !l.hsn).map(l => l.clientSku)
    if (missing.length) return res.status(400).json({ error: 'pricing_missing', skus: missing })
    c.set({ invoiceNo: await assignInvoiceNo(orgId), gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched', dispatchedBy: res.locals.uid, dispatchedAt: new Date(),
            ...(ewayBillNo ? { ewayBillNo } : {}), ...(externalInvoiceNo ? { externalInvoiceNo } : {}) })
    await c.save()
    for (const l of (c.get('lines') as any[])) {
      try { await recordDispatch(orgId, l.jobId, Number(l.dispatchedUnits) || 0, c._id, res.locals.uid) } catch (e) { console.error('[recordDispatch] non-fatal:', e) }
      await refreshJobDispatchState(orgId, String(l.jobId))
      await completeDispatchTask(orgId, String(l.jobId), res.locals.uid)
    }
  }

  if (close) {
    const seen = new Set<string>()
    for (const c of challans) {
      const po = ((c.get('poNumbers') as string[]) ?? [])[0]; const g = c.get('clientGstin') as string
      const key = `${po}|${g}`; if (!po || seen.has(key)) continue; seen.add(key)
      const draft = await draftForMemberPo(orgId, po, g)
      if (draft) await closeMemberPo(orgId, String(draft._id), po, g)
    }
  }
  res.json({ ok: true, dispatched: challans.length, closed: close })
})
```

Add the imports at the top of `challans.ts`:
```ts
import { dispatchedToPo, orderedForPoBySku, dispatchedTotalByJob, validateDispatchLines, refreshJobDispatchState, closeMemberPo, draftForMemberPo, isPoClosed } from '../services/dispatchOps'
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/services/dispatchOps.ts backend/src/test-dispatch-finalize.ts
git commit -m "feat(dispatch): POST /challans/finalize (validate caps, dispatch batch, per-PO close)"
```

---

### Task 6: Eligibility — remaining dispatchable across open POs

**Files:**
- Modify: `backend/src/routes/challans.ts` (`GET /eligible`, currently `{ status:'completed', dispatchState:{$ne:'dispatched'} }`)
- Test: `backend/src/test-dispatch-finalize.ts` (append)

**Interfaces:**
- Consumes: `dispatchedToPo`, `orderedForPoBySku`, `dispatchedTotalByJob`, `isPoClosed`, `draftForMemberPo`.
- Produces: `GET /api/challans/eligible` returns only jobs that still have **remaining dispatchable units across open (non-closed) member POs**. A job all of whose POs are closed, or fully dispatched, is excluded.

- [ ] **Step 1: Write the failing test** (append)

```ts
it('eligible excludes jobs whose only PO is closed', async () => {
  const org = await makeOrg()
  const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-Z', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    sourcePos: [{ poNumber: 'PO-Z', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 50, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 50, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed',
    poNumber: 'PO-Z', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 50, dispatchState: 'partially_dispatched', sourceAllocations: [{ poNumber: 'PO-Z', clientGstin: 'G1', units: 50 }] })
  await draft.updateOne({ createdJobIds: [job._id] })
  const before = await as(op(org)).get('/api/challans/eligible')
  expect(before.body.some((j: any) => String(j._id) === String(job._id))).toBe(true)   // has remaining, PO open
  await PoCloseout.create({ orgId: org, poNumber: 'PO-Z', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 50, orderedValue: 0, dispatchedUnits: 0, dispatchedValue: 0, dispatchGap: 0, mlotTotal: 0, challanIds: [] })
  const after = await as(op(org)).get('/api/challans/eligible')
  expect(after.body.some((j: any) => String(j._id) === String(job._id))).toBe(false)   // PO closed → dropped
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts -t "eligible excludes"`
Expected: FAIL — closed-PO job still returned.

- [ ] **Step 3: Write minimal implementation**

Replace the `GET /eligible` handler body in `challans.ts` (keep the same select fields) so that after the base query it filters by remaining-dispatchable-across-open-POs:

```ts
router.get('/eligible', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
  if (req.query.clientGstin) filter.clientGstin = String(req.query.clientGstin)
  const jobs = await ProductionJob.find(filter)
    .select('shortId clientName clientGstin clientSku product batchCode packSizeGrams packedUnits cartonCount packedTotalKg targetUnits unitSellPrice hsn gstRate coo dispatchState sourceAllocations deliveryDeadline')
    .sort({ deliveryDeadline: 1 }).limit(500).lean()
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobs.map(j => String(j._id)))
  const out: any[] = []
  for (const j of jobs) {
    const packed = Number(j.packedUnits) || 0
    if ((alreadyByJob.get(String(j._id)) ?? 0) >= packed && packed > 0) continue   // fully dispatched
    const allocs = ((j.sourceAllocations as any[]) ?? [])
    const pos = allocs.length ? allocs.map(a => ({ po: a.poNumber as string, g: (a.clientGstin as string) ?? (j.clientGstin as string) })) : [{ po: j.poNumber as string, g: j.clientGstin as string }]
    let remainingOpen = 0
    for (const { po, g } of pos) {
      if (!po) { remainingOpen += packed; continue }
      if (await isPoClosed(orgId, po, g)) continue                                   // closed PO contributes nothing
      const ordered = allocs.length ? (allocs.find(a => a.poNumber === po)?.units ?? 0) : packed
      const disp = (await dispatchedToPo(orgId, po, g)).get(j.clientSku as string) ?? 0
      remainingOpen += Math.max(0, Number(ordered) - disp)
    }
    if (remainingOpen > 0) out.push(j)
  }
  res.json(out)
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-dispatch-finalize.ts
git commit -m "feat(dispatch): eligible = remaining dispatchable across open POs"
```

---

### Task 7: Remove all-dispatched auto-close + allow multiple GRNs per PO

**Files:**
- Modify: `backend/src/services/taskEngine.ts:223` (remove the `maybeCompletePo` call)
- Modify: `backend/src/routes/challans.ts` (`POST /:id/grn` — remove the `grn_exists` one-per-challan rejection)
- Test: `backend/src/test-dispatch-finalize.ts` (append)

**Interfaces:** none new. Behavior: a PO no longer auto-closes when all its jobs are dispatched (closure is explicit via finalize `close:true`, or the expiry sweep). A challan/PO accepts multiple GRN uploads (same-file dedup stays).

- [ ] **Step 1: Write the failing test** (append)

```ts
import { maybeCompletePo } from './services/poExpiry'   // still exported, just no longer auto-called

it('all-dispatched does NOT auto-close; only finalize close=true or expiry closes', async () => {
  const org = await makeOrg()
  const draft = await PoDraft.create({ orgId: org, poNumber: 'PO-K', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created', sourcePos: [{ poNumber: 'PO-K', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5 }] }] })
  const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-K', clientGstin: 'G1', clientSku: 'S1', status: 'completed', packedUnits: 10, sourceAllocations: [{ poNumber: 'PO-K', clientGstin: 'G1', units: 10 }] })
  await draft.updateOne({ createdJobIds: [job._id] })
  const ch = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-K'], status: 'draft', gstMode: 'inter', createdBy: 'seed', lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
  await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(ch._id)], close: false })   // keep-open
  expect((await PoDraft.findById(draft._id))!.get('status')).toBe('created')                               // NOT auto-closed
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts -t "does NOT auto-close"`
Expected: FAIL — PoDraft is `completed` (maybeCompletePo still fires via completeDispatchTask).

- [ ] **Step 3: Write minimal implementation**

In `backend/src/services/taskEngine.ts` line ~223, remove the `maybeCompletePo` call:
```ts
// DELETE this line (closure is now explicit via finalize close=true, or the poExpiry sweep):
//   try { await maybeCompletePo(orgId, jobId) } catch (err) { console.error('[maybeCompletePo] non-fatal:', err) }
```
Also remove the now-unused `import { maybeCompletePo } from './poExpiry'` if it's the only use (keep other imports from that module). `maybeCompletePo` stays exported (harmless).

In `backend/src/routes/challans.ts`, in `POST /:id/grn`, remove the one-GRN-per-challan block:
```ts
// DELETE these lines so a PO/challan can accept multiple GRNs (grns[] + aggregateReceived already sum them):
//   const priorGrns = (c.get('grns') as any[] | undefined) ?? []
//   if (priorGrns.length > 0 || (c.get('grn') as any)?.uploadedAt) return res.status(400).json({ error: 'grn_exists' })
```
Keep the same-file `duplicate_grn` dedup later in the handler.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-finalize.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/taskEngine.ts backend/src/routes/challans.ts backend/src/test-dispatch-finalize.ts
git commit -m "feat(dispatch): drop all-dispatched auto-close; allow multiple GRNs per PO"
```

---

## Final verification

- [ ] Run `cd backend && npx vitest run && npx tsc --noEmit` — all green, tsc clean. Then the backend is ready; Phase B (frontend: Create Dispatch + Draft Review + Dispatch History expandable rows/split columns, calling `POST /challans/finalize`) and Phase C (prod cleanup of duplicate/stray challans) get their own plans.

## Notes for Phase B / C
- Phase B frontend calls `POST /challans/finalize { challanIds, close }`; the draft challans are still built via `POST /challans/split`; the Draft Review page edits line `dispatchedUnits` via `PATCH /challans/:id`.
- Phase C cleans the existing duplicate/stray challans (e.g. the 14 for `MBFPO151601 + BLRPO119702`) and re-runs `refreshJobDispatchState` for affected jobs.
