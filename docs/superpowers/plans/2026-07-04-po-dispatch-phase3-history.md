# PO Dispatch Phase 3 — Dispatch History page (per-PO rows, MLOT, date filters) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the per-challan "GRN Reconciliation" and separate "Challan History" surfaces with ONE **Dispatch History** page that lists **one row per customer PO** — status (open/closed), ordered/dispatched/received value, MLOT for closed POs — with today-default date filtering.

**Architecture:** A new backend aggregation (`buildDispatchHistory`) enumerates member POs from `PoDraft.sourcePos` (reusing `memberPosFromDraft`), joins each with its `PoCloseout` snapshot (closed) or derives live via `dispatchedForPo` (open). The frontend repurposes the existing GRN page into a per-PO Dispatch History table; the old `ChallanViewerPage` and the 90d date preset are removed.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend, Vitest route-contract tests); React 19 + Vite + Tailwind v4 (frontend, verified with `npm run build`).

## Global Constraints

- Backend: `npx tsc --noEmit` (from `backend/`) clean before each backend commit. Test files `src/test-*.ts` (Vitest).
- Frontend: verify with `npm run build` (`tsc -b && vite build`) from `frontend/` — NOT `tsc --noEmit`.
- `orgId` from `res.locals.orgId` only.
- Money is GST-inclusive (matches `PoCloseout` + `dispatchedForPo`, which already are).
- **One row per PO — never a merged `"POa + POb"` row.**
- Reuse `memberPosFromDraft` and `dispatchedForPo` from `backend/src/services/poCloseout.ts`; do not re-derive their logic.

## Design decisions (resolved at plan time)

- **Row date (`activityAt`)** = `closedAt` for closed POs, else `dispatchTargetDate ?? createdAt` of the owning draft. The date filter matches `activityAt` within `[from, to]`; default is **today** (IST day).
- **GRN status** on a row: `grnUploaded = receivedValue != null` (a reconciled challan sets `receivedValue`). GRN *upload* stays on the challan detail page (Phase 2 kept its GRN block); each Dispatch History row links to the PO's challan(s) for upload/detail. (Simplification: no inline GRN upload on this page — flagged for browser-test refinement.)
- **Enumeration source:** all `PoDraft`s for the org with `status != 'discarded'`, expanded via `memberPosFromDraft`, deduped by `(poNumber, clientGstin)`; joined with `PoCloseout` by the same key.

---

## File Structure

- **Create** `backend/src/services/dispatchHistory.ts` — `buildDispatchHistory(orgId, from?, to?)`.
- **Modify** `backend/src/routes/po.ts` — add `GET /dispatch-history`.
- **Create** `backend/src/test-dispatch-history.ts` — service/route test.
- **Create** `frontend/src/challans/DispatchHistoryPage.tsx` — the new per-PO page (adapted from `GrnReconciliationPage.tsx`).
- **Modify** `frontend/src/App.tsx` — route `/dispatch-history` → `DispatchHistoryPage`; remove `/challans/history` + its import.
- **Modify** `frontend/src/nav/navItems.ts` — one "Dispatch History" entry → `/dispatch-history`; remove the old `/challans/history` entry and the `/grn` "GRN Reconciliation" entry.
- **Delete** `frontend/src/challans/ChallanViewerPage.tsx`, `frontend/src/challans/GrnReconciliationPage.tsx`.
- **Modify** `frontend/src/lib/dateRange.ts` — drop the `90d` preset.

---

### Task 1: Backend — `buildDispatchHistory` service + `GET /po/dispatch-history` route

**Files:**
- Create: `backend/src/services/dispatchHistory.ts`
- Modify: `backend/src/routes/po.ts` (add the route near the other GET routes; reuse the existing `requireAuth` + a view-role gate consistent with the file, e.g. `MANAGER_ROLES` or the existing `VIEW_ROLES`)
- Test: `backend/src/test-dispatch-history.ts`

**Interfaces:**
- Consumes: `memberPosFromDraft`, `dispatchedForPo` from `services/poCloseout.ts`; `PoDraft`, `PoCloseout` models.
- Produces: `buildDispatchHistory(orgId: string, from?: Date, to?: Date): Promise<DispatchHistoryRow[]>` and `GET /api/po/dispatch-history?from=&to=` → `{ rows: DispatchHistoryRow[] }`.
- `DispatchHistoryRow = { poNumber, clientGstin, clientName, status: 'open'|'closed', closeReason: 'all_dispatched'|'expired'|null, orderedValue, dispatchedValue, receivedValue: number|null, mlotTotal: number|null, grnUploaded: boolean, activityAt: string (ISO), challanIds: string[] }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-dispatch-history.ts
import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import { buildDispatchHistory } from './services/dispatchHistory'

const ORG = 'disp-hist-test'

test('buildDispatchHistory: one row per member PO, closed from snapshot, open derived', async () => {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), Challan.deleteMany({ orgId: ORG }), PoCloseout.deleteMany({ orgId: ORG })])
  // A run with two member POs: PO-CLOSED (has a snapshot) and PO-OPEN (no snapshot, one dispatched challan).
  await PoDraft.create({ orgId: ORG, poNumber: 'PO-CLOSED + PO-OPEN', clientName: 'Acme', clientGstin: 'G1', createdBy: 'seed', status: 'created',
    dispatchTargetDate: new Date('2026-07-04'),
    sourcePos: [
      { poNumber: 'PO-CLOSED', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 100, unitPrice: 100, gstRate: 5 }] },
      { poNumber: 'PO-OPEN', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 40, unitPrice: 100, gstRate: 5 }] },
    ] })
  await PoCloseout.create({ orgId: ORG, poNumber: 'PO-CLOSED', clientGstin: 'G1', clientName: 'Acme', closeReason: 'all_dispatched',
    closedAt: new Date('2026-07-04'), orderedUnits: 100, orderedValue: 10500, dispatchedUnits: 100, dispatchedValue: 10500,
    receivedValue: 10500, dispatchGap: 0, reconGap: 0, mlotTotal: 0, challanIds: [] })
  await Challan.create({ orgId: ORG, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-OPEN'], status: 'dispatched', gstMode: 'inter', createdBy: 'seed', dispatchedAt: new Date('2026-07-04'),
    lines: [{ jobId: new mongoose.Types.ObjectId(), clientSku: 'S1', dispatchedUnits: 20, unitSellPrice: 100, gstRate: 5 }] })

  const rows = await buildDispatchHistory(ORG)
  const byPo = Object.fromEntries(rows.map(r => [r.poNumber, r]))
  expect(rows.length).toBe(2)
  expect(byPo['PO-CLOSED'].status).toBe('closed')
  expect(byPo['PO-CLOSED'].mlotTotal).toBe(0)
  expect(byPo['PO-OPEN'].status).toBe('open')
  expect(byPo['PO-OPEN'].orderedValue).toBe(4200)      // 40*100*1.05
  expect(byPo['PO-OPEN'].dispatchedValue).toBe(2100)   // 20*100*1.05 dispatched so far
  expect(byPo['PO-OPEN'].mlotTotal).toBeNull()         // MLOT only for closed
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-dispatch-history.ts`
Expected: FAIL — `buildDispatchHistory` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/dispatchHistory.ts
import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import { memberPosFromDraft, dispatchedForPo } from './poCloseout'

export interface DispatchHistoryRow {
  poNumber: string; clientGstin: string; clientName: string | null
  status: 'open' | 'closed'; closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; grnUploaded: boolean; activityAt: string; challanIds: string[]
}

const key = (po: string, gstin: string) => `${po}|||${gstin}`

// One row per member PO across the org. Closed POs read their frozen PoCloseout; open POs derive live.
export async function buildDispatchHistory(orgId: string, from?: Date, to?: Date): Promise<DispatchHistoryRow[]> {
  const [drafts, closeouts] = await Promise.all([
    PoDraft.find({ orgId, status: { $ne: 'discarded' } }).lean(),
    PoCloseout.find({ orgId }).lean(),
  ])
  const closeoutByPo = new Map(closeouts.map(c => [key(c.poNumber as string, c.clientGstin as string), c]))

  // Dedupe member POs (first draft wins), remembering the draft dates for the open activityAt.
  const members = new Map<string, { poNumber: string; clientGstin: string; clientName: string | null; orderedValue: number; draftDate: Date }>()
  for (const d of drafts) {
    const draftDate = (d.dispatchTargetDate as Date) ?? (d.createdAt as Date)
    for (const m of memberPosFromDraft(d as any)) {
      const k = key(m.poNumber, m.clientGstin)
      if (!members.has(k)) members.set(k, { poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (d.clientName as string) ?? null, orderedValue: m.orderedValue, draftDate })
    }
  }

  const rows: DispatchHistoryRow[] = []
  for (const m of members.values()) {
    const snap = closeoutByPo.get(key(m.poNumber, m.clientGstin))
    if (snap) {
      rows.push({
        poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (snap.clientName as string) ?? m.clientName,
        status: 'closed', closeReason: snap.closeReason as 'all_dispatched' | 'expired',
        orderedValue: snap.orderedValue as number, dispatchedValue: snap.dispatchedValue as number,
        receivedValue: (snap.receivedValue as number | null) ?? null, mlotTotal: snap.mlotTotal as number,
        grnUploaded: (snap.receivedValue as number | null) != null,
        activityAt: new Date(snap.closedAt as Date).toISOString(),
        challanIds: ((snap.challanIds as any[]) ?? []).map(String),
      })
    } else {
      const d = await dispatchedForPo(orgId, m.poNumber, m.clientGstin)
      rows.push({
        poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: m.clientName,
        status: 'open', closeReason: null,
        orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue,
        mlotTotal: null, grnUploaded: d.receivedValue != null,
        activityAt: new Date(m.draftDate).toISOString(), challanIds: d.challanIds,
      })
    }
  }

  const filtered = rows.filter(r => {
    const t = new Date(r.activityAt).getTime()
    if (from && t < from.getTime()) return false
    if (to && t > to.getTime()) return false
    return true
  })
  return filtered.sort((a, b) => new Date(b.activityAt).getTime() - new Date(a.activityAt).getTime())
}
```

Add the route to `backend/src/routes/po.ts` (near the other `router.get` routes; use the same auth + view-role gate the file already uses for read endpoints — read the file to match the exact pattern, e.g. `VIEW_ROLES`/`MANAGER_ROLES`):

```ts
router.get('/dispatch-history', requireAuth, async (req, res) => {
  // (match the existing view-role gate used by other GET routes in this file)
  const orgId = res.locals.orgId
  const from = req.query.from ? new Date(String(req.query.from)) : undefined
  const to = req.query.to ? new Date(String(req.query.to)) : undefined
  const rows = await buildDispatchHistory(orgId, from, to)
  res.json({ rows })
})
```

Import `buildDispatchHistory` at the top of `po.ts`. **Declare this literal route BEFORE any `/:id`-style route** in `po.ts` so `dispatch-history` isn't captured as an id (check the file — put it above the `router.get('/:id'...)` if one exists).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-dispatch-history.ts && npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dispatchHistory.ts backend/src/routes/po.ts backend/src/test-dispatch-history.ts
git commit -m "feat(dispatch): per-PO dispatch-history aggregation + GET /po/dispatch-history"
```

---

### Task 2: Frontend — Dispatch History page (per-PO)

**Files:**
- Create: `frontend/src/challans/DispatchHistoryPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/nav/navItems.ts`

**Interfaces:**
- Consumes: `GET /po/dispatch-history?from=&to=` (Task 1); `apiGet` from `../api/client`; `DATE_PRESETS, rangeFor, type Preset` from `../lib/dateRange`; `inr`/date formatting inline.

- [ ] **Step 1: Create the page**

Create `frontend/src/challans/DispatchHistoryPage.tsx` modeled on the existing `GrnReconciliationPage.tsx` structure (inline Tailwind, local `th`/`td` class strings) but per-PO:

```tsx
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet } from '../api/client'
import { DATE_PRESETS, rangeFor, type Preset } from '../lib/dateRange'

interface Row {
  poNumber: string; clientName: string | null; status: 'open' | 'closed'
  closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; grnUploaded: boolean; activityAt: string; challanIds: string[]
}
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
const td = 'px-3 py-2 text-sm'

export default function DispatchHistoryPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [preset, setPreset] = useState<Preset>('today')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const load = async () => {
    setLoading(true); setErr(null)
    try {
      const { from, to } = rangeFor(preset, customFrom, customTo)
      const q = new URLSearchParams()
      if (from) q.set('from', from); if (to) q.set('to', to)
      const r = await apiGet<{ rows: Row[] }>(`/po/dispatch-history${q.toString() ? `?${q}` : ''}`)
      setRows(r.rows)
    } catch (e) { setErr((e as Error).message) } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [preset, customFrom, customTo])   // eslint-disable-line

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-3">Dispatch History</h1>
      <div className="flex gap-2 flex-wrap mb-3">
        {DATE_PRESETS.map(p => (
          <button key={p.value} onClick={() => setPreset(p.value)}
            className={`px-2 py-1 rounded text-sm ${preset === p.value ? 'bg-gray-800 text-white' : 'bg-gray-100 text-gray-700'}`}>{p.label}</button>
        ))}
      </div>
      {preset === 'custom' && (
        <div className="flex gap-2 mb-3">
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customTo} onChange={e => setCustomTo(e.target.value)} />
        </div>
      )}
      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      <div className="overflow-x-auto border border-gray-100 rounded">
        <table className="w-full">
          <thead className="bg-gray-50"><tr>
            <th className={th}>PO</th><th className={th}>Client</th><th className={th}>Status</th>
            <th className={`${th} text-right`}>Ordered</th><th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`}>Received</th><th className={`${th} text-right`}>MLOT</th>
            <th className={th}>Date</th>
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={`${r.poNumber}|${r.clientName}`} className="border-t border-gray-100">
                <td className={td}>{r.challanIds[0] ? <Link className="text-blue-600" to={`/challans/${r.challanIds[0]}`}>{r.poNumber}</Link> : r.poNumber}</td>
                <td className={td}>{r.clientName ?? '—'}</td>
                <td className={td}><span className={`px-2 py-0.5 rounded text-xs ${r.status === 'closed' ? 'bg-gray-200 text-gray-700' : 'bg-green-100 text-green-700'}`}>{r.status}{r.closeReason === 'expired' ? ' · expired' : ''}</span></td>
                <td className={`${td} text-right`}>{inr(r.orderedValue)}</td>
                <td className={`${td} text-right`}>{inr(r.dispatchedValue)}</td>
                <td className={`${td} text-right`}>{r.grnUploaded ? inr(r.receivedValue) : <span className="text-gray-400">no GRN</span>}</td>
                <td className={`${td} text-right ${r.mlotTotal ? 'text-red-600' : ''}`}>{inr(r.mlotTotal)}</td>
                <td className={td}>{fmtDate(r.activityAt)}</td>
              </tr>
            ))}
            {!loading && rows.length === 0 && <tr><td className={td} colSpan={8}>No POs in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Wire the route + nav**

In `frontend/src/App.tsx`: add `import DispatchHistoryPage from './challans/DispatchHistoryPage'`, add `<Route path="/dispatch-history" element={<DispatchHistoryPage />} />` among the challan routes (before `/challans/:id`).

In `frontend/src/nav/navItems.ts`: in the Dispatch group, replace the two entries `{ label: 'Dispatch History', path: '/challans/history', ... }` and `{ label: 'GRN Reconciliation', path: '/grn', ... }` with a SINGLE entry:
```ts
{ label: 'Dispatch History', path: '/dispatch-history', icon: ClipboardList, roles: ['ops_manager', 'plant_manager', 'supervisor', 'dispatcher'] },
```
(Keep "Prepare Dispatch" and the "Review Discrepancies" sibling unchanged.)

- [ ] **Step 3: Build to verify**

Run: `cd frontend && npm run build`
Expected: build clean. (The old `/grn` and `/challans/history` routes still exist in App.tsx pointing at pages we delete in Task 3 — that's fine for THIS task's build as long as those pages still exist; Task 3 removes both together. If you prefer, leave App.tsx's old routes until Task 3.)

- [ ] **Step 4: Commit**

```bash
git add frontend/src/challans/DispatchHistoryPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(dispatch): Dispatch History page (per-PO rows, MLOT, date filters)"
```

---

### Task 3: Cleanup — delete old pages/routes + drop 90d preset

**Files:**
- Delete: `frontend/src/challans/ChallanViewerPage.tsx`, `frontend/src/challans/GrnReconciliationPage.tsx`
- Modify: `frontend/src/App.tsx` (remove the `/challans/history` and `/grn` routes + their imports)
- Modify: `frontend/src/lib/dateRange.ts` (remove the `90d` preset)

**Interfaces:**
- Consumes: nothing new — pure removal, after Task 2 replaced their nav entries.

- [ ] **Step 1: Remove old routes + imports, delete pages**

In `frontend/src/App.tsx`: remove `import ChallanViewerPage ...` and `import GrnReconciliationPage ...`, and remove the `<Route path="/challans/history" ...>` and `<Route path="/grn" ...>` lines.

```bash
cd frontend && rm src/challans/ChallanViewerPage.tsx src/challans/GrnReconciliationPage.tsx
```

Confirm nothing else imports them: `cd frontend && grep -rn "ChallanViewerPage\|GrnReconciliationPage" src` → expect zero matches.

- [ ] **Step 2: Drop the 90d preset**

In `frontend/src/lib/dateRange.ts`, remove the `90d` entry from `DATE_PRESETS` and its handling in `rangeFor` (if it has an explicit `90d` case). Grep `src` for any remaining `'90d'` usage → expect none.

- [ ] **Step 3: Build to verify**

Run: `cd frontend && npm run build`
Expected: build clean, no missing-import or dangling-reference errors.

- [ ] **Step 4: Commit**

```bash
git add -A frontend/src
git commit -m "feat(dispatch): remove old Challan History + GRN pages/routes; drop 90d preset"
```

---

## Final verification

- [ ] **Backend suite + frontend build**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Run: `cd frontend && npm run build`
Expected: backend all green + tsc clean; frontend build clean. Then the whole `feature/po-dispatch-ux` branch (Phases 2 + 3) is ready for a whole-branch review and a browser test by the owner before merge/deploy.

## Known simplifications (flag for browser-test refinement)

- No inline GRN upload on the Dispatch History page — each row links to the PO's challan detail (which has the GRN block from Phase 2). If a PO has multiple challans, the row links to the first; refine if partial-dispatch-across-days POs are common.
- `buildDispatchHistory` calls `dispatchedForPo` per open PO (N+1). Fine at current volume; batch later if the PO count grows large.
- `activityAt` uses `dispatchTargetDate ?? createdAt` for open POs; confirm the default "today" window shows the POs the team expects.
