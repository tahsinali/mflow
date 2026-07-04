# Dispatch Rebuild — Phase B (frontend + supporting backend) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Wire the live dispatch UI to the Phase A backend: Create Dispatch → per-PO editable Draft Review (3 buttons, live caps) → finalize; multi-GRN expandable Dispatch History; retire the legacy per-challan dispatch path.

**Architecture:** Three small additive backend changes (idempotent remaining-aware `/split`, `DELETE /challans/:id`, `GET /challans/by-po`) then four frontend changes. The Draft Review page validates client-side against each line's pre-filled remaining (the pre-fill already encodes min(remaining ordered, remaining packed)); `POST /challans/finalize` is the authoritative backstop. No new caps-read endpoint is needed.

**Tech Stack:** Backend Express 5 + TS + Mongoose (route-contract harness `src/test/http.ts`: `as`, `makeOrg`; vitest `globals:true`). Frontend React 19 + Vite + Tailwind v4 + React Router v7; hand-rolled `apiGet/apiPost/apiPatch/apiDelete` from `frontend/src/api/client.ts`; per-page `useState`/`useEffect`, inline error strings, no toast/component libs.

## Global Constraints

- Backend: `orgId` ALWAYS from `res.locals.orgId`, never req.body; `createdBy`/`dispatchedBy` from `res.locals.uid`; explicit field allowlists on `Model.create` (no `...req.body`); `npx tsc --noEmit` clean from `backend/`; operator gate `canOperate(res)` on mutating dispatch routes (403 `forbidden`).
- Frontend: verify with `npm run build` (`tsc -b && vite build`) from `frontend/`, NOT `tsc --noEmit`. Tailwind v4 (`@import "tailwindcss"`, inline classNames). Currency `₹${Math.round(n).toLocaleString('en-IN')}`, null → `'—'`. Dates `toLocaleDateString('en-IN', … timeZone:'Asia/Kolkata')`. SKU labels via `skuName`/`fmtPack` from `frontend/src/lib/skuName.ts`.
- Error convention: `apiGet/apiPost` throw `new Error(await res.text())` (raw body); structured codes are recovered by `JSON.parse(e.message).error`. Render `{err && <p className="text-xs text-red-600 break-words">{err}</p>}`.
- The three-button contract from the design spec (`docs/superpowers/specs/2026-07-04-dispatch-rebuild-design.md`): **Discard** (delete the batch drafts → back to Prepare Dispatch), **Dispatch (keep PO open)** = `finalize {close:false}`, **Close and Dispatch** = `finalize {close:true}`.

---

### Task 1: `/split` prefills REMAINING and is idempotent

**Files:**
- Modify: `backend/src/routes/challans.ts` (`POST /split`, lines ~118-166)
- Test: `backend/src/test-dispatch-split.ts` (create)

**Interfaces:**
- Consumes: `dispatchedToPo`, `dispatchedTotalByJob` from `../services/dispatchOps` (already imported in this file).
- Produces: `POST /challans/split { jobIds }` → deletes any pre-existing **draft** challans referencing these jobs (idempotent re-entry), then creates one draft challan per member PO whose lines' `dispatchedUnits` = **remaining** for that PO/SKU = `min(alloc.units − alreadyDispatchedToPo(sku), packedUnits − alreadyDispatchedTotal(job))`, clamped ≥ 0. Lines/POs whose remaining is 0 are omitted. Response `{ challans }` unchanged in shape.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatch-split.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ProductionJob from './models/ProductionJob'
import Challan from './models/Challan'

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })

describe('POST /api/challans/split (remaining + idempotent)', () => {
  beforeAll(async () => { await connectDB() })

  it('prefills remaining after a prior dispatch and replaces stale drafts', async () => {
    const org = await makeOrg()
    const job = await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 100, unit: 'kg',
      deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-A', clientGstin: 'G1', clientName: 'Acme',
      clientSku: 'S1', status: 'completed', packedUnits: 100, unitSellPrice: 100, hsn: '1101', gstRate: 5,
      sourceAllocations: [{ poNumber: 'PO-A', clientGstin: 'G1', units: 100 }] })
    // 40 already dispatched to PO-A on a prior challan.
    await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
    // A stale leftover draft from an abandoned attempt.
    const stale = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-A'], status: 'draft', gstMode: 'inter', createdBy: 'seed',
      lines: [{ jobId: job._id, clientSku: 'S1', dispatchedUnits: 99, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })

    const r = await as(op(org)).post('/api/challans/split').send({ jobIds: [String(job._id)] })
    expect(r.status).toBe(200)
    expect(r.body.challans).toHaveLength(1)
    expect(r.body.challans[0].lines[0].dispatchedUnits).toBe(60)          // 100 ordered − 40 dispatched
    expect(await Challan.findById(stale._id)).toBeNull()                   // stale draft replaced
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts`
Expected: FAIL — prefill is 100 (full alloc), stale draft still present.

- [ ] **Step 3: Write minimal implementation**

In `POST /split`, after the `mixed_client` guard and BEFORE building `linesByPo`, delete stale drafts and gather already-dispatched maps:

```ts
  // Idempotent re-entry: drop any existing DRAFT challans referencing these jobs so re-splitting a
  // partially-dispatched selection never accumulates stray drafts (the duplicate-challan root cause).
  await Challan.deleteMany({ orgId, status: 'draft', 'lines.jobId': { $in: jobs.map(j => j._id) } })
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobIds)
```

Then inside the per-job loop, replace the flat `units` prefill with remaining. Change the alloc loop so each line's `dispatchedUnits` is clamped to both caps, and skip zero-remaining lines:

```ts
    const dispByPo = new Map<string, Map<string, number>>()   // po -> (sku -> dispatched)
    for (const a of effective) {
      const po = String(a.poNumber ?? '')
      if (!po) continue
      if (!dispByPo.has(po)) dispByPo.set(po, await dispatchedToPo(orgId, po, String(j.get('clientGstin') ?? '')))
      const sku = String(j.get('clientSku') ?? '')
      const orderedRemaining = (Number(a.units) || 0) - (dispByPo.get(po)!.get(sku) ?? 0)
      const packedRemaining = (Number(j.get('packedUnits')) || 0) - (alreadyByJob.get(String(j._id)) ?? 0)
      const units = Math.max(0, Math.min(orderedRemaining, packedRemaining))
      if (units <= 0) continue                                 // nothing left to dispatch for this PO/SKU
      const line = {
        jobId: j._id, clientSku: j.get('clientSku'), productLabel: j.get('product'),
        batchCode: j.get('batchCode'), packSizeGrams: j.get('packSizeGrams'),
        dispatchedUnits: units, dispatchedWeightKg: (units * packG) / 1000,
        unitSellPrice: j.get('unitSellPrice'), hsn: j.get('hsn'),
        gstRate: j.get('gstRate'), coo: j.get('coo') ?? 'India',
      }
      if (!linesByPo.has(po)) linesByPo.set(po, [])
      linesByPo.get(po)!.push(line)
    }
```

(Delete the old `const units = Number(a.units) || 0` line and the old flat `line` construction it fed.) After building `linesByPo`, if it is empty return `res.status(400).json({ error: 'nothing_to_dispatch' })` before the create loop.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-dispatch-split.ts
git commit -m "feat(dispatch): split prefills remaining + idempotently replaces stale drafts"
```

---

### Task 2: `DELETE /challans/:id` (draft-only) for Discard

**Files:**
- Modify: `backend/src/routes/challans.ts` (add `DELETE /:id`, declare alongside the other `/:id` routes)
- Test: `backend/src/test-dispatch-split.ts` (append)

**Interfaces:**
- Produces: `DELETE /api/challans/:id` → deletes the challan iff it is `status:'draft'` and org-scoped. `409 { error:'not_draft' }` if already dispatched; `404 { error:'not_found' }` if missing. `200 { ok:true }` on success.

- [ ] **Step 1: Write the failing test** (append)

```ts
it('DELETE removes a draft but refuses a dispatched challan', async () => {
  const org = await makeOrg()
  const draft = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-D'], status: 'draft', gstMode: 'inter', createdBy: 'seed', lines: [] })
  const done = await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-D'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', lines: [] })
  const ok = await as(op(org)).delete(`/api/challans/${draft._id}`)
  expect(ok.status).toBe(200)
  expect(await Challan.findById(draft._id)).toBeNull()
  const no = await as(op(org)).delete(`/api/challans/${done._id}`)
  expect(no.status).toBe(409); expect(no.body.error).toBe('not_draft')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts -t "DELETE removes"`
Expected: FAIL — 404 (route absent).

- [ ] **Step 3: Write minimal implementation**

Add near the other `/:id` routes in `challans.ts`:

```ts
router.delete('/:id', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const c = await Challan.findOne({ _id: req.params.id, orgId })
  if (!c) return res.status(404).json({ error: 'not_found' })
  if (c.get('status') !== 'draft') return res.status(409).json({ error: 'not_draft' })
  await c.deleteOne()
  res.json({ ok: true })
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-dispatch-split.ts
git commit -m "feat(dispatch): DELETE /challans/:id for draft discard"
```

---

### Task 3: `GET /challans/by-po` — per-PO dispatch events for History expansion

**Files:**
- Modify: `backend/src/routes/challans.ts` (add `GET /by-po`, declare BEFORE `/:id`)
- Test: `backend/src/test-dispatch-split.ts` (append)

**Interfaces:**
- Consumes: `DISPATCHED_STATUSES` semantics — count challans with `status ∈ ['dispatched','reconciled','discrepancy']`.
- Produces: `GET /api/challans/by-po?poNumber=&clientGstin=` → `{ dispatches: Array<{ challanId, challanNo, invoiceNo, dispatchedValue, receivedValue, grnUploaded, dispatchedAt }> }`, one per that PO's dispatched challans, newest first. `dispatchedValue` = Σ(line.dispatchedUnits × line.unitSellPrice); `receivedValue` = challan's `grnReconciliation.totalReceivedValue ?? null`; `grnUploaded` = has any `grns[]` or legacy `grn.uploadedAt`.

- [ ] **Step 1: Write the failing test** (append)

```ts
it('by-po returns per-challan dispatch events for a PO', async () => {
  const org = await makeOrg()
  await Challan.create({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-E'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', invoiceNo: 'INV-1',
    lines: [{ jobId: undefined, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5, hsn: '1101' }] })
  const r = await as(op(org)).get('/api/challans/by-po?poNumber=PO-E&clientGstin=G1')
  expect(r.status).toBe(200)
  expect(r.body.dispatches).toHaveLength(1)
  expect(r.body.dispatches[0].dispatchedValue).toBe(1000)   // 10 × 100
  expect(r.body.dispatches[0].grnUploaded).toBe(false)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts -t "by-po returns"`
Expected: FAIL — 404 (or captured by `/:id`).

- [ ] **Step 3: Write minimal implementation**

Add BEFORE the `/:id` routes (so `by-po` isn't parsed as an id):

```ts
router.get('/by-po', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const poNumber = String(req.query.poNumber ?? '')
  const clientGstin = String(req.query.clientGstin ?? '')
  if (!poNumber) return res.status(400).json({ error: 'po_required' })
  const challans = await Challan.find({ orgId, poNumbers: poNumber, ...(clientGstin ? { clientGstin } : {}),
    status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }).sort({ dispatchedAt: -1, createdAt: -1 }).lean()
  const dispatches = challans.map((c: any) => ({
    challanId: String(c._id), challanNo: c.challanNo ?? null, invoiceNo: c.invoiceNo ?? null,
    dispatchedValue: (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0) * (Number(l.unitSellPrice) || 0), 0),
    receivedValue: c.grnReconciliation?.totalReceivedValue ?? null,
    grnUploaded: ((c.grns ?? []).length > 0) || !!c.grn?.uploadedAt,
    dispatchedAt: c.dispatchedAt ?? c.createdAt ?? null,
  }))
  res.json({ dispatches })
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-split.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/challans.ts backend/src/test-dispatch-split.ts
git commit -m "feat(dispatch): GET /challans/by-po (per-PO dispatch events)"
```

---

### Task 4: Draft Review page — per-PO editable forms, live caps, 3 buttons

**Files:**
- Create: `frontend/src/challans/DispatchReviewPage.tsx`
- Modify: `frontend/src/App.tsx` (add route `/dispatch/review`, declared before `/dispatch/:id`)

**Interfaces:**
- Consumes: `apiGet`, `apiPatch`, `apiPost`, `apiDelete` from `../api/client`; `skuName`/`fmtPack` from `../lib/skuName`; `useNavigate`, `useSearchParams` from `react-router-dom`.
- Produces: route `/dispatch/review?ids=id1,id2` rendering the batch. Each challan (one PO) is a section with editable per-line `dispatchedUnits` inputs pre-filled from the loaded draft; the loaded value is the per-line **cap** (max). Live validation: integer, `0 ≤ entered ≤ cap`; invalid lines highlighted and both dispatch buttons disabled. Three actions: Discard (loop `apiDelete('/challans/:id')` → navigate `/dispatch/new`), Dispatch keep-open (`PATCH` edited lines each, then `POST /challans/finalize {challanIds, close:false, ewayBillNo, externalInvoiceNo}`), Close and Dispatch (same with `close:true`). On success navigate `/dispatch-history`.

- [ ] **Step 1: Write the page**

```tsx
// frontend/src/challans/DispatchReviewPage.tsx
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDelete } from '../api/client'
import { skuName } from '../lib/skuName'

interface Line { clientSku: string; productLabel?: string; packSizeGrams?: number; dispatchedUnits: number; unitSellPrice?: number; hsn?: string; gstRate?: number }
interface Challan { _id: string; poNumbers: string[]; clientName?: string; clientGstin?: string; status: string; lines: Line[] }
const inr = (n?: number | null) => (n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`)

export default function DispatchReviewPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const ids = useMemo(() => (params.get('ids') ?? '').split(',').filter(Boolean), [params])
  const [challans, setChallans] = useState<Challan[]>([])
  // edits: challanId -> lineIndex -> entered units
  const [edits, setEdits] = useState<Record<string, Record<number, number>>>({})
  const [caps, setCaps] = useState<Record<string, Record<number, number>>>({})
  const [eway, setEway] = useState(''); const [extInv, setExtInv] = useState('')
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!ids.length) { setErr('No draft dispatch selected.'); return }
    Promise.all(ids.map(id => apiGet<Challan>(`/challans/${id}`)))
      .then(cs => {
        setChallans(cs)
        const e: Record<string, Record<number, number>> = {}, c: Record<string, Record<number, number>> = {}
        cs.forEach(ch => { e[ch._id] = {}; c[ch._id] = {}; ch.lines.forEach((l, i) => { e[ch._id][i] = l.dispatchedUnits; c[ch._id][i] = l.dispatchedUnits }) })
        setEdits(e); setCaps(c)
      })
      .catch(x => setErr(String(x.message ?? x)))
  }, [ids])

  const lineInvalid = (cid: string, i: number) => {
    const v = edits[cid]?.[i]; const cap = caps[cid]?.[i] ?? 0
    return v == null || !Number.isInteger(v) || v < 0 || v > cap
  }
  const anyInvalid = challans.some(ch => ch.lines.some((_, i) => lineInvalid(ch._id, i)))
  const nothing = challans.every(ch => ch.lines.every((_, i) => (edits[ch._id]?.[i] ?? 0) === 0))

  const setLine = (cid: string, i: number, raw: string) =>
    setEdits(prev => ({ ...prev, [cid]: { ...prev[cid], [i]: raw === '' ? NaN : Math.floor(Number(raw)) } }))

  async function saveEdits() {
    for (const ch of challans) {
      const lines = ch.lines.map((_, i) => ({ index: i, dispatchedUnits: edits[ch._id][i] }))
      await apiPatch(`/challans/${ch._id}`, { lines })
    }
  }
  async function finalize(close: boolean) {
    setErr(''); setBusy(true)
    try {
      await saveEdits()
      await apiPost('/challans/finalize', { challanIds: ids, close, ewayBillNo: eway || undefined, externalInvoiceNo: extInv || undefined })
      nav('/dispatch-history')
    } catch (x) {
      let msg = String((x as Error).message ?? x)
      try { const j = JSON.parse(msg); if (j.error === 'validation') msg = 'Some lines exceed the remaining ordered or packed quantity — correct the highlighted values.'
        else if (j.error === 'po_closed') msg = `PO ${j.poNumber} is already closed.`
        else if (j.error === 'pricing_missing') msg = `Missing price/HSN/GST on: ${(j.skus ?? []).join(', ')}` } catch { /* raw */ }
      setErr(msg); setBusy(false)
    }
  }
  async function discard() {
    setErr(''); setBusy(true)
    try { for (const id of ids) await apiDelete(`/challans/${id}`); nav('/dispatch/new') }
    catch (x) { setErr(String((x as Error).message ?? x)); setBusy(false) }
  }

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm w-24'
  return (
    <div className="max-w-md mx-auto p-3 space-y-3">
      <h1 className="text-lg font-semibold">Review dispatch</h1>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}
      {challans.map(ch => (
        <div key={ch._id} className="bg-white rounded border p-2 space-y-2">
          <div className="text-sm font-medium">PO {ch.poNumbers.join(', ')} · {ch.clientName ?? '—'}</div>
          {ch.lines.map((l, i) => (
            <div key={i} className="flex items-center justify-between gap-2">
              <span className="text-xs">{skuName({ product: l.productLabel, packSizeGrams: l.packSizeGrams } as any)} <span className="text-gray-400">(max {caps[ch._id]?.[i] ?? 0})</span></span>
              <input type="number" min={0} max={caps[ch._id]?.[i] ?? 0} className={`${inp} ${lineInvalid(ch._id, i) ? 'border-red-500 bg-red-50' : ''}`}
                value={Number.isNaN(edits[ch._id]?.[i]) ? '' : edits[ch._id]?.[i] ?? ''} onChange={e => setLine(ch._id, i, e.target.value)} />
            </div>
          ))}
        </div>
      ))}
      <div className="bg-white rounded border p-2 space-y-2">
        <input className="border border-gray-200 rounded px-2 py-1 text-sm w-full" placeholder="E-way bill no (optional)" value={eway} onChange={e => setEway(e.target.value)} />
        <input className="border border-gray-200 rounded px-2 py-1 text-sm w-full" placeholder="External invoice no (optional)" value={extInv} onChange={e => setExtInv(e.target.value)} />
      </div>
      <div className="flex gap-2">
        <button disabled={busy} onClick={discard} className="flex-1 border border-gray-300 rounded py-2 text-sm">Discard</button>
        <button disabled={busy || anyInvalid || nothing} onClick={() => finalize(false)} className="flex-1 bg-blue-600 disabled:bg-blue-300 text-white rounded py-2 text-sm">Dispatch (keep PO open)</button>
        <button disabled={busy || anyInvalid || nothing} onClick={() => finalize(true)} className="flex-1 bg-green-700 disabled:bg-green-300 text-white rounded py-2 text-sm">Close and Dispatch</button>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Add the route**

In `frontend/src/App.tsx`, import `DispatchReviewPage` and add, immediately BEFORE the `/dispatch/:id` route line:

```tsx
<Route path="/dispatch/review" element={<DispatchReviewPage />} />
```

- [ ] **Step 3: Verify build**

Run: `cd frontend && npm run build`
Expected: build succeeds (tsc -b + vite build clean).

- [ ] **Step 4: Commit**

```bash
git add frontend/src/challans/DispatchReviewPage.tsx frontend/src/App.tsx
git commit -m "feat(dispatch): Draft Review page (per-PO editable, live caps, 3 buttons)"
```

---

### Task 5: Create Dispatch navigates to Draft Review

**Files:**
- Modify: `frontend/src/challans/CreateChallanPage.tsx` (the `POST /split` success handler, ~lines 62-83)

**Interfaces:**
- Consumes: the `{ challans }` response from `POST /challans/split` (each has `_id`).
- Produces: after split, navigate to `/dispatch/review?ids=<comma-joined challan ids>` for ALL cases (single or multiple), replacing the current single-detail navigation and the multi-challan link list.

- [ ] **Step 1: Rewrite the split handler**

Replace the block that inspects `challans.length` and navigates/links with:

```tsx
      const { challans } = await apiPost<{ challans: { _id: string }[] }>('/challans/split', { jobIds: [...selected] })
      if (!challans.length) { setErr('Nothing left to dispatch for the selected jobs.'); return }
      nav(`/dispatch/review?ids=${challans.map(c => c._id).join(',')}`)
```

Remove any now-unused `SplitChallan[]` state / created-links JSX that this replaces. Keep the eligible-list fetch and selection logic unchanged.

- [ ] **Step 2: Verify build**

Run: `cd frontend && npm run build`
Expected: build succeeds.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/challans/CreateChallanPage.tsx
git commit -m "feat(dispatch): Create Dispatch routes to Draft Review batch"
```

---

### Task 6: Dispatch History — expandable per-PO rows, split GRN columns

**Files:**
- Modify: `frontend/src/challans/DispatchHistoryPage.tsx`

**Interfaces:**
- Consumes: existing `GET /po/dispatch-history` rows (`poNumber, clientGstin, clientName, status, orderedValue, dispatchedValue, receivedValue, mlotTotal, grnUploaded, challanIds`); new `GET /challans/by-po?poNumber=&clientGstin=` (`{ dispatches: [{ challanId, challanNo, invoiceNo, dispatchedValue, receivedValue, grnUploaded, dispatchedAt }] }`); `POST /challans/:id/grn` (multi-GRN now allowed).
- Produces: each PO row is expandable (click to load `by-po` children lazily). Columns become: PO · Client · Status · Ordered · Dispatched · Received · **GRN value** · **Upload GRN** · MLOT · Date — with **GRN value** (received) and **Upload GRN** (action) as SEPARATE columns. Parent Received = PO-wide `receivedValue`. Each child dispatch-event row shows its own dispatched/received/GRN-value and its own Upload GRN action.

- [ ] **Step 1: Rework the page**

Add expand state and child fetch; render children under each expanded parent. Keep the date-range presets and `inr` helper. Skeleton (adapt to the file's existing structure — preserve the range filter and error handling):

```tsx
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [kids, setKids] = useState<Record<string, any[]>>({})
  const rowKey = (r: any) => `${r.poNumber}|${r.clientGstin}`
  async function toggle(r: any) {
    const k = rowKey(r); setOpen(o => ({ ...o, [k]: !o[k] }))
    if (!kids[k]) {
      try { const { dispatches } = await apiGet<{ dispatches: any[] }>(`/challans/by-po?poNumber=${encodeURIComponent(r.poNumber)}&clientGstin=${encodeURIComponent(r.clientGstin)}`)
        setKids(p => ({ ...p, [k]: dispatches })) } catch (e) { setErr(String((e as Error).message ?? e)) }
    }
  }
```

Parent row: add a caret cell calling `toggle(r)`; add a **GRN value** `<td>{inr(r.receivedValue)}</td>` and keep the **Upload GRN** file-input cell as its own separate `<td>` (unchanged upload handler `uploadGrn(challanId, file)`, but target the PO's latest/aggregate challan — use `r.challanIds[r.challanIds.length-1]`). When `open[rowKey(r)]`, render `kids[rowKey(r)]?.map(d => <tr>…</tr>)` child rows: invoice/challan no, `inr(d.dispatchedValue)`, `inr(d.receivedValue)`, and a per-child Upload GRN input calling `uploadGrn(d.challanId, file)`.

Keep handling GRN error codes (`po_mismatch`, `duplicate_grn`) but DROP special handling of `grn_exists` (no longer returned; multiple GRNs allowed). After a successful upload, re-fetch the parent list AND clear `kids[k]` so the expanded children reload.

- [ ] **Step 2: Verify build**

Run: `cd frontend && npm run build`
Expected: build succeeds.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/challans/DispatchHistoryPage.tsx
git commit -m "feat(dispatch): expandable per-PO history rows + separate GRN value/upload columns"
```

---

### Task 7: Retire the legacy per-challan dispatch UI path

**Files:**
- Modify: `frontend/src/challans/ChallanDetailPage.tsx`
- Modify: `frontend/src/App.tsx` (redirect drafts to review)
- Modify: `backend/src/routes/challans.ts` (remove `POST /:id/dispatch` if no test references it)

**Interfaces:**
- Produces: nothing in the UI calls `POST /challans/:id/dispatch`. A draft opened at `/dispatch/:id` redirects to `/dispatch/review?ids=:id`; a dispatched challan renders read-only (no Save/Dispatch buttons). The legacy backend route is removed only if `grep -rn "/:id/dispatch\|/dispatch'" backend/src/test-*.ts` shows no test depends on it; otherwise leave it dead and note it.

- [ ] **Step 1: Redirect drafts + make detail read-only**

In `ChallanDetailPage.tsx`, after the challan loads: if `status === 'draft'`, `nav('/dispatch/review?ids=' + id, { replace: true })`. Remove the `dispatch()` function and the **Dispatch** button and the `POST /challans/:id/dispatch` call entirely. Keep the read-only line display for dispatched challans (inputs `disabled`); remove the **Save** button too (edits happen only in Review now).

- [ ] **Step 2: Confirm no remaining callers**

Run: `cd frontend && grep -rn "id}/dispatch\|/dispatch'" src/ ; echo done`
Expected: no `POST` call to `/challans/:id/dispatch` remains (the nav paths `/dispatch/...` are fine).

- [ ] **Step 3: Remove the dead backend route (conditional)**

Run: `cd backend && grep -rn "/:id/dispatch\|id}/dispatch" src/test-*.ts src/routes/*.ts`
If NO test references it, delete the `router.post('/:id/dispatch', …)` handler from `challans.ts`. If a test does, leave the route and add a code comment `// deprecated: superseded by POST /finalize; no UI caller`.

- [ ] **Step 4: Verify build + backend tsc**

Run: `cd frontend && npm run build` (succeeds) and `cd ../backend && npx tsc --noEmit` (clean).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(dispatch): retire legacy per-challan dispatch; drafts route to Review"
```

---

## Final verification

- [ ] `cd backend && npx vitest run && npx tsc --noEmit` — all green, tsc clean.
- [ ] `cd frontend && npm run build` — succeeds.
- [ ] Whole-branch review (Phase A + B together), then hand to Tahsin for browser testing before merge + deploy. Phase C (prod cleanup of the pre-existing duplicate/stray challans + `refreshJobDispatchState` for affected jobs) is a separate authorized step after browser sign-off.

## Notes
- Client-side caps rely on `/split` pre-filling the true remaining (Task 1). The `/finalize` both-caps validation (Phase A) remains the authoritative backstop, so even if a cap is mis-derived client-side, an over-dispatch is rejected server-side.
- Deferred (from Phase A final review): `/finalize` batch is non-transactional; acceptable for now.
