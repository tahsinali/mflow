# Sub-Lot QC SP1 — Foundation + Siever Logging — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the siever log sieved output as a stream of `pending` sub-lots (configurable lot size, Normal/Coarse/Fine + notes) during the Sieve Run, with basic edit/delete — purely additive, nothing existing removed.

**Architecture:** A new `SubLot` collection + `/sublots` CRUD routes (siever-only writes, `pending`-only edits). A `SieveRunForm` hosts incremental sub-lot logging on the existing `siever_sieve_run` task. Lot size lives on `ProductConfig` (schema default 2, manager-editable + audited), same pattern as `psdSpec`.

**Tech Stack:** Express 5 + Mongoose (backend), React 19 + Vite + TS + Tailwind v4 (frontend). No test framework — verification is `npx tsc --noEmit` (both ends) + `npm run build` (frontend) + manual browser steps.

**Spec:** `docs/superpowers/specs/2026-06-14-sublot-sp1-foundation-design.md`

---

## File Structure

**Backend**
- Create `backend/src/models/SubLot.ts` — the SubLot model.
- Create `backend/src/routes/sublots.ts` — POST/GET/PATCH/DELETE.
- Modify `backend/src/index.ts` — mount `/api/sublots`.
- Modify `backend/src/models/ProductConfig.ts` — add `lotSizeDrums`.
- Modify `backend/src/routes/productConfig.ts` — add `POST /:productKey/lot-size`.

**Frontend**
- Modify `frontend/src/api/client.ts` — add `apiPatch`, `apiDelete`.
- Create `frontend/src/tasks/forms/SieveRunForm.tsx` — sub-lot logger.
- Modify `frontend/src/tasks/taskForms.tsx` — register `siever_sieve_run`.
- Create `frontend/src/config/LotSizeEditor.tsx` — lot-size editor.
- Modify `frontend/src/config/ProductConfigPage.tsx` — wire editor + audit display.

---

### Task 1: Backend — SubLot model

**Files:**
- Create: `backend/src/models/SubLot.ts`

- [ ] **Step 1: Write the model**

`backend/src/models/SubLot.ts`:
```ts
import mongoose from 'mongoose'

const SubLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  index: { type: Number, required: true },
  drumCount: { type: Number, required: true },
  quality: { type: String, enum: ['normal', 'coarse', 'fine'], required: true },
  notes: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'released', 'held'], default: 'pending' },
  createdBy: { type: String, required: true },
}, { timestamps: true })

SubLotSchema.index({ orgId: 1, jobId: 1, index: 1 })

export default mongoose.model('SubLot', SubLotSchema)
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/models/SubLot.ts
git commit -m "feat: SubLot model (pending lifecycle, quality, notes)"
```

---

### Task 2: Backend — /sublots routes + mount

**Files:**
- Create: `backend/src/routes/sublots.ts`
- Modify: `backend/src/index.ts`

- [ ] **Step 1: Write the routes**

`backend/src/routes/sublots.ts`:
```ts
import { Router } from 'express'
import SubLot from '../models/SubLot'
import ProductionJob from '../models/ProductionJob'
import { requireAuth } from '../middleware/auth'

const router = Router()
const QUALITIES = ['normal', 'coarse', 'fine']

function validate(body: unknown): { drumCount: number; quality: string; notes: string } | null {
  const b = (body ?? {}) as Record<string, unknown>
  const drumCount = Number(b.drumCount)
  const quality = String(b.quality)
  const notes = typeof b.notes === 'string' ? b.notes.trim() : ''
  if (!Number.isFinite(drumCount) || drumCount <= 0) return null
  if (!QUALITIES.includes(quality)) return null
  if (quality !== 'normal' && notes.length === 0) return null
  return { drumCount, quality, notes }
}

// List sub-lots for a job
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  if (!jobId) return res.status(400).json({ error: 'missing_jobId' })
  const lots = await SubLot.find({ orgId: res.locals.orgId, jobId }).sort({ index: 1 })
  res.json(lots)
})

// Create a sub-lot (siever only)
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'siever') return res.status(403).json({ error: 'forbidden' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const job = await ProductionJob.findOne({ _id: req.body?.jobId, orgId: res.locals.orgId })
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const count = await SubLot.countDocuments({ orgId: res.locals.orgId, jobId: job._id })
    const lot = await SubLot.create({
      orgId: res.locals.orgId, jobId: job._id, index: count + 1,
      drumCount: fields.drumCount, quality: fields.quality, notes: fields.notes,
      status: 'pending', createdBy: res.locals.uid,
    })
    res.json(lot)
  } catch (err) {
    console.error('[sublot create]', err)
    res.status(400).json({ error: 'sublot_create_failed' })
  }
})

// Edit a pending sub-lot (siever only)
router.patch('/:id', requireAuth, async (req, res) => {
  if (res.locals.role !== 'siever') return res.status(403).json({ error: 'forbidden' })
  const fields = validate(req.body)
  if (!fields) return res.status(400).json({ error: 'invalid_value' })
  try {
    const updated = await SubLot.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'pending' },
      { $set: { drumCount: fields.drumCount, quality: fields.quality, notes: fields.notes } },
      { new: true }
    )
    if (!updated) return res.status(404).json({ error: 'not_found_or_locked' })
    res.json(updated)
  } catch (err) {
    console.error('[sublot update]', err)
    res.status(400).json({ error: 'sublot_update_failed' })
  }
})

// Delete a pending sub-lot (siever only)
router.delete('/:id', requireAuth, async (req, res) => {
  if (res.locals.role !== 'siever') return res.status(403).json({ error: 'forbidden' })
  try {
    const deleted = await SubLot.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId, status: 'pending' })
    if (!deleted) return res.status(404).json({ error: 'not_found_or_locked' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[sublot delete]', err)
    res.status(400).json({ error: 'sublot_delete_failed' })
  }
})

export default router
```

- [ ] **Step 2: Mount the router**

In `backend/src/index.ts`, add the import alongside the other route imports:
```ts
import subLotsRouter from './routes/sublots'
```
And add the mount alongside the other `app.use('/api/...')` lines:
```ts
app.use('/api/sublots', subLotsRouter)
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit** (do NOT restart the server — the controller handles that)

```bash
git add backend/src/routes/sublots.ts backend/src/index.ts
git commit -m "feat: /sublots CRUD routes (siever writes, pending-only edits)"
```

---

### Task 3: Backend — lotSizeDrums config (model + route)

**Files:**
- Modify: `backend/src/models/ProductConfig.ts`
- Modify: `backend/src/routes/productConfig.ts`

- [ ] **Step 1: Add the field to the model**

In `backend/src/models/ProductConfig.ts`, add the `lotSizeDrums` field right after the `psdSpec` line:
```ts
  lotSizeDrums: { type: Number, default: 2 },
```

- [ ] **Step 2: Add the update route**

In `backend/src/routes/productConfig.ts`, add this route before `export default router` (alongside the `psd-spec` route):
```ts
// Upsert lotSizeDrums (manager only) + audit
router.post('/:productKey/lot-size', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const lotSizeDrums = Number(req.body?.lotSizeDrums)
  if (!Number.isFinite(lotSizeDrums) || lotSizeDrums <= 0) return res.status(400).json({ error: 'invalid_value' })
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { lotSizeDrums, updatedBy: res.locals.uid }, $setOnInsert: { kgPerDrum: existing?.kgPerDrum ?? 0 } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'lotSizeDrums', oldValue: existing?.get('lotSizeDrums') ?? null, newValue: lotSizeDrums,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config lot-size update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add backend/src/models/ProductConfig.ts backend/src/routes/productConfig.ts
git commit -m "feat: ProductConfig.lotSizeDrums + POST /product-config/:productKey/lot-size"
```

---

### Task 4: Frontend — apiPatch / apiDelete client helpers

**Files:**
- Modify: `frontend/src/api/client.ts`

- [ ] **Step 1: Add the helpers**

Append to `frontend/src/api/client.ts` (after `apiPost`):
```ts
export async function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiDelete<T>(path: string): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
```

- [ ] **Step 2: Verify it compiles**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/api/client.ts
git commit -m "feat: apiPatch + apiDelete client helpers"
```

---

### Task 5: Frontend — SieveRunForm + register

**Files:**
- Create: `frontend/src/tasks/forms/SieveRunForm.tsx`
- Modify: `frontend/src/tasks/taskForms.tsx`

- [ ] **Step 1: Create the form**

`frontend/src/tasks/forms/SieveRunForm.tsx`:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiPatch, apiDelete } from '../../api/client'

interface SubLot {
  _id: string
  index: number
  drumCount: number
  quality: 'normal' | 'coarse' | 'fine'
  notes: string
  status: string
}

const QUALITIES: Array<'normal' | 'coarse' | 'fine'> = ['normal', 'coarse', 'fine']

export default function SieveRunForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const jobId = task.jobId?._id ?? ''
  const [lotSize, setLotSize] = useState(2)
  const [lots, setLots] = useState<SubLot[]>([])
  const [editing, setEditing] = useState<string | null>(null) // sub-lot _id, or 'new', or null
  const [drumCount, setDrumCount] = useState<number | ''>('')
  const [quality, setQuality] = useState<'normal' | 'coarse' | 'fine'>('normal')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)

  const loadLots = () => { if (jobId) apiGet<SubLot[]>(`/sublots?jobId=${jobId}`).then(setLots).catch(() => {}) }
  useEffect(() => {
    if (productKey) apiGet<{ lotSizeDrums?: number }>(`/product-config/${productKey}`).then(c => setLotSize(c.lotSizeDrums ?? 2)).catch(() => {})
    loadLots()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productKey, jobId])

  const startAdd = () => { setEditing('new'); setDrumCount(lotSize); setQuality('normal'); setNotes('') }
  const startEdit = (l: SubLot) => { setEditing(l._id); setDrumCount(l.drumCount); setQuality(l.quality); setNotes(l.notes) }
  const valid = drumCount !== '' && Number(drumCount) > 0 && (quality === 'normal' || notes.trim() !== '')

  const save = async () => {
    if (!valid) return
    setBusy(true)
    try {
      const body = { drumCount: Number(drumCount), quality, notes: notes.trim() }
      if (editing === 'new') await apiPost('/sublots', { jobId, ...body })
      else await apiPatch(`/sublots/${editing}`, body)
      setEditing(null); loadLots()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const del = async (id: string) => {
    if (!window.confirm('Delete this sub-lot?')) return
    setBusy(true)
    try { await apiDelete(`/sublots/${id}`); loadLots() } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const totalDrums = lots.reduce((s, l) => s + l.drumCount, 0)

  return (
    <div className="space-y-3 mt-2">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-gray-500">Sub-lots ({lots.length} · {totalDrums} drums)</p>
        {editing === null && <button type="button" onClick={startAdd} className="text-sm text-blue-600">+ Add sub-lot</button>}
      </div>

      {lots.map(l => (
        <div key={l._id} className="flex items-center justify-between border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <span>#{l.index} · {l.drumCount} drums · <span className={l.quality === 'normal' ? 'text-gray-700' : 'text-amber-700'}>{l.quality}</span>{l.notes ? ` · ${l.notes}` : ''}</span>
          {editing === null && (
            <span className="flex gap-3">
              <button type="button" onClick={() => startEdit(l)} className="text-xs text-blue-600">edit</button>
              <button type="button" onClick={() => del(l._id)} className="text-xs text-red-600">delete</button>
            </span>
          )}
        </div>
      ))}

      {editing !== null && (
        <div className="border border-blue-200 bg-blue-50/40 rounded-lg p-3 space-y-2">
          <label className="block text-xs text-gray-600">Drums in this sub-lot
            <input type="number" step="1" min="1" value={drumCount}
              onChange={e => setDrumCount(e.target.value === '' ? '' : Number(e.target.value))}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <div>
            <p className="text-xs text-gray-600 mb-1">Flour quality</p>
            <div className="grid grid-cols-3 gap-2">
              {QUALITIES.map(q => (
                <button type="button" key={q} onClick={() => setQuality(q)}
                  className={`rounded-lg py-2 text-sm border capitalize ${quality === q ? (q === 'normal' ? 'bg-green-600 text-white border-green-600' : 'bg-amber-600 text-white border-amber-600') : 'border-gray-200'}`}>{q}</button>
              ))}
            </div>
          </div>
          {quality !== 'normal' && (
            <label className="block text-xs text-gray-600">Notes (required)
              <input value={notes} onChange={e => setNotes(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={save} disabled={busy || !valid} className="bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">{busy ? 'Saving…' : 'Save sub-lot'}</button>
            <button onClick={() => setEditing(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
          </div>
        </div>
      )}

      <button onClick={() => onSubmit({ subLotCount: lots.length, totalDrums, method: 'sieve_run_form' })}
        disabled={loading || editing !== null}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Sieve Run'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: Register it**

In `frontend/src/tasks/taskForms.tsx`, add the import alongside the other form imports:
```ts
import SieveRunForm from './forms/SieveRunForm'
```
And add the registry entry inside `TASK_FORMS`, next to the other `siever_` entries:
```ts
  siever_sieve_run: SieveRunForm,
```

- [ ] **Step 3: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/tasks/forms/SieveRunForm.tsx frontend/src/tasks/taskForms.tsx
git commit -m "feat: SieveRunForm — log/edit/delete sub-lots during the sieve run"
```

---

### Task 6: Frontend — lot-size editor in Product Config

**Files:**
- Create: `frontend/src/config/LotSizeEditor.tsx`
- Modify: `frontend/src/config/ProductConfigPage.tsx`

- [ ] **Step 1: Create the editor**

`frontend/src/config/LotSizeEditor.tsx`:
```tsx
import { useState } from 'react'
import { apiPost } from '../api/client'

export default function LotSizeEditor({ productKey, value, onSaved }: { productKey: string; value: number; onSaved: () => void }) {
  const [open, setOpen] = useState(false)
  const [lot, setLot] = useState<number | ''>(value)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const save = async () => {
    if (lot === '' || Number(lot) <= 0) { setErr('Lot size must be a positive number.'); return }
    setSaving(true); setErr(null)
    try { await apiPost(`/product-config/${productKey}/lot-size`, { lotSizeDrums: Number(lot) }); setOpen(false); onSaved() }
    catch { setErr('Save failed.') }
    finally { setSaving(false) }
  }

  if (!open) return <button onClick={() => setOpen(true)} className="text-xs text-blue-600">edit lot size ({value} drums)</button>
  return (
    <div className="mt-2 border-t pt-2 flex items-center gap-2">
      <span className="text-xs text-gray-600 flex-1">Lot size (drums)</span>
      <input type="number" step="1" min="1" value={lot}
        onChange={e => setLot(e.target.value === '' ? '' : Number(e.target.value))}
        className="w-16 border border-gray-200 rounded px-2 py-1 text-xs" />
      <button onClick={save} disabled={saving} className="bg-blue-600 text-white rounded-lg px-3 py-1.5 text-xs disabled:opacity-50">{saving ? '…' : 'Save'}</button>
      <button onClick={() => setOpen(false)} className="border rounded-lg px-3 py-1.5 text-xs">Cancel</button>
      {err && <span className="text-xs text-red-600">{err}</span>}
    </div>
  )
}
```

- [ ] **Step 2: Wire it into ProductConfigPage — import + type**

In `frontend/src/config/ProductConfigPage.tsx`, add to the import block:
```ts
import LotSizeEditor from './LotSizeEditor'
```
Change the `Cfg` interface to add `lotSizeDrums`:
```ts
interface Cfg { _id: string; productKey: string; kgPerDrum: number; updatedBy: string; psdSpec?: PsdSpec; lotSizeDrums?: number }
```

- [ ] **Step 3: Render the editor in the config row**

Replace this line (inside the `configs.map(...)` block, right after the `PsdSpecEditor` line):
```tsx
            {c.psdSpec && <PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} />}
```
with:
```tsx
            {c.psdSpec && <PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} />}
            {typeof c.lotSizeDrums === 'number' && <LotSizeEditor productKey={c.productKey} value={c.lotSizeDrums} onSaved={load} />}
```

- [ ] **Step 4: Extend the audit display for lotSizeDrums**

Replace the audit list line:
```tsx
                {a.param === 'psdSpec' ? 'PSD ranges updated' : `${String(a.newValue)} kg/drum`} · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}
```
with:
```tsx
                {a.param === 'psdSpec' ? 'PSD ranges updated' : a.param === 'lotSizeDrums' ? `Lot size → ${String(a.newValue)} drums` : `${String(a.newValue)} kg/drum`} · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}
```

- [ ] **Step 5: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/config/LotSizeEditor.tsx frontend/src/config/ProductConfigPage.tsx
git commit -m "feat: edit lot size in Product Config (audited)"
```

---

### Task 7: Manual end-to-end verification

No automated tests — verify in the browser. Backend on :4000, frontend on :5173.

- [ ] **Step 1: Lot size config**
Log in as `tahsin@` → `/config`. Each product shows "edit lot size (2 drums)". Change ragi to 3, Save → "history" shows "Lot size → 3 drums · by Tahsin". Set it back to 2.

- [ ] **Step 2: Log sub-lots**
On a job at the Sieve Run step, log in as `siever@`, start **Sieve Run**. Tap **+ Add sub-lot** → drum count defaults to 2 (the lot size). Add one **Normal**; add one **Coarse** (confirm notes is required before Save enables). Confirm both list as `#1 … normal`, `#2 … coarse · <note>`, with the count/total header updating.

- [ ] **Step 3: Edit + delete**
**edit** a sub-lot → change drums/quality, Save → row updates. **delete** a sub-lot → confirm prompt → row removed, an index gap remains (others unchanged). Verify in DB: docs in `sublots` with `status: 'pending'`, correct `jobId`/`orgId`.

- [ ] **Step 4: Complete the run**
Tap **Complete Sieve Run** (disabled while a sub-lot sub-form is open) → task completes; the rest of the chain (Label Drums, moisture, QC Gate 1) is unchanged and still works.

- [ ] **Step 5: Role guard**
As a non-siever (e.g. `vedika@`) the create/edit/delete calls are rejected server-side (403); the read (`GET /sublots`) still works for building the SP2 QM queue later.

---

## Self-Review

- **Spec coverage:** SubLot model (Task 1) ✓; `/sublots` POST/GET/PATCH/DELETE with siever-only writes + pending-only edits (Task 2) ✓; lotSizeDrums config + audited route (Task 3) ✓; apiPatch/apiDelete (Task 4) ✓; SieveRunForm incremental logging + edit/delete + Complete Sieve Run (Task 5) ✓; lot-size editor + audit display (Task 6) ✓; additive — Label Drums/Log Choker/moisture/QC Gate 1 untouched (no task modifies them) ✓; index = count+1, notes required when not normal, status pending only ✓.
- **Type consistency:** `SubLot` shape (`index/drumCount/quality/notes/status`) identical in model (Task 1), routes (Task 2), and the frontend `SubLot` interface (Task 5); `lotSizeDrums` consistent across model/route/config UI; `apiPatch`/`apiDelete` signatures match their usage in SieveRunForm.
- **No placeholders:** every code step contains full source; commands have expected output.
