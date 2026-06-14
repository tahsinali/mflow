# QM Bookend PSD Analysis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Quality Manager record a structured PSD sieve analysis at the trial check (#6, non-gating) and QC Gate 1 (#18, gating), auto-evaluated against per-product spec ranges editable in Product Config.

**Architecture:** A pure `evaluatePSD` helper + a presentational `PSDTable` primitive are reused by a new `TrialPSDForm` and a modified `QCGate1Form`. Spec ranges live on `ProductConfig.psdSpec`, seeded with shared defaults and editable (manager-only, audit-logged) via a new `POST /product-config/:productKey/psd-spec` route. No `taskEngine` change — QC Gate 1 already gates on `completionData.result === 'fail'`.

**Tech Stack:** Express 5 + Mongoose (backend), React 19 + Vite + TS + Tailwind v4 (frontend). No test framework — verification is `npx tsc --noEmit` (both ends) + `npm run build` (frontend) + manual browser steps.

**Spec:** `docs/superpowers/specs/2026-06-14-qm-psd-analysis-design.md`

---

## File Structure

**Backend**
- Create `backend/src/constants/psd.ts` — `PSD_KEYS`, `PSD_DEFAULT_SPEC` (shared source of truth).
- Modify `backend/src/models/ProductConfig.ts` — add `psdSpec` (Mixed, defaults to `PSD_DEFAULT_SPEC`).
- Modify `backend/src/routes/productConfig.ts` — add `POST /:productKey/psd-spec` (manager-only, validated, audited).
- Create `backend/src/seed-psd-spec.ts` — backfill `psdSpec` onto existing configs.

**Frontend**
- Create `frontend/src/tasks/fields/psdFields.ts` — `PSD_FIELDS`, types, pure `evaluatePSD`.
- Create `frontend/src/tasks/fields/PSDTable.tsx` — presentational table.
- Create `frontend/src/tasks/forms/TrialPSDForm.tsx` — non-gating trial form.
- Modify `frontend/src/tasks/forms/QCGate1Form.tsx` — embed `PSDTable`, keep checklist + Release/Hold.
- Modify `frontend/src/tasks/taskForms.tsx` — register `qm_trial_psd_check`.
- Modify `frontend/src/config/ProductConfigPage.tsx` — PSD range editor + audit display for `psdSpec`.

---

### Task 1: Backend — PSD defaults constant + ProductConfig.psdSpec

**Files:**
- Create: `backend/src/constants/psd.ts`
- Modify: `backend/src/models/ProductConfig.ts`

- [ ] **Step 1: Create the shared constant**

`backend/src/constants/psd.ts`:
```ts
export const PSD_KEYS = ['m425', 'm300', 'm212', 'm150', 'm118', 'passedThrough'] as const
export type PsdKey = typeof PSD_KEYS[number]

export const PSD_DEFAULT_SPEC: Record<PsdKey, { min: number; max: number }> = {
  m425: { min: 0, max: 0.1 },
  m300: { min: 0.4, max: 1 },
  m212: { min: 6, max: 9 },
  m150: { min: 10, max: 12 },
  m118: { min: 12, max: 15 },
  passedThrough: { min: 65, max: 70 },
}
```

- [ ] **Step 2: Add `psdSpec` to the model**

In `backend/src/models/ProductConfig.ts`, add the import and field (keep existing fields):
```ts
import mongoose from 'mongoose'
import { PSD_DEFAULT_SPEC } from '../constants/psd'

const ProductConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },   // grainVariety, e.g. 'ragi'
  kgPerDrum: { type: Number, required: true },
  psdSpec: { type: mongoose.Schema.Types.Mixed, default: () => JSON.parse(JSON.stringify(PSD_DEFAULT_SPEC)) },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

ProductConfigSchema.index({ orgId: 1, productKey: 1 }, { unique: true })

export default mongoose.model('ProductConfig', ProductConfigSchema)
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add backend/src/constants/psd.ts backend/src/models/ProductConfig.ts
git commit -m "feat: ProductConfig.psdSpec with default ranges"
```

---

### Task 2: Backend — backfill psdSpec onto existing configs

**Files:**
- Create: `backend/src/seed-psd-spec.ts`

- [ ] **Step 1: Write the backfill script**

`backend/src/seed-psd-spec.ts`:
```ts
import 'dotenv/config'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import { PSD_DEFAULT_SPEC } from './constants/psd'

async function run() {
  await connectDB()
  const configs = await ProductConfig.find({})
  let updated = 0
  for (const c of configs) {
    if (!c.get('psdSpec')) {
      c.set('psdSpec', JSON.parse(JSON.stringify(PSD_DEFAULT_SPEC)))
      c.markModified('psdSpec')
      await c.save()
      updated++
      console.log(`seeded psdSpec for ${c.get('productKey')}`)
    }
  }
  console.log(`Done. Updated ${updated} of ${configs.length} configs.`)
  process.exit(0)
}
run().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Run the backfill**

Run: `cd backend && npx ts-node src/seed-psd-spec.ts`
Expected: prints `seeded psdSpec for ragi` (and any other configured products), then `Done. Updated N ...`.

- [ ] **Step 4: Commit**

```bash
git add backend/src/seed-psd-spec.ts
git commit -m "chore: seed psdSpec defaults onto existing product configs"
```

---

### Task 3: Backend — PSD spec update route (manager-only, audited)

**Files:**
- Modify: `backend/src/routes/productConfig.ts`

- [ ] **Step 1: Add the route**

In `backend/src/routes/productConfig.ts`, add the import at the top:
```ts
import { PSD_KEYS } from '../constants/psd'
```
Then add this route before `export default router` (it sits alongside the existing `POST /:productKey`):
```ts
// Upsert psdSpec (manager only) + audit
router.post('/:productKey/psd-spec', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const input = req.body?.psdSpec
  if (!input || typeof input !== 'object') return res.status(400).json({ error: 'invalid_value' })
  const psdSpec: Record<string, { min: number; max: number }> = {}
  for (const key of PSD_KEYS) {
    const min = Number(input[key]?.min)
    const max = Number(input[key]?.max)
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
      return res.status(400).json({ error: 'invalid_value', field: key })
    }
    psdSpec[key] = { min, max }
  }
  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { psdSpec, updatedBy: res.locals.uid }, $setOnInsert: { kgPerDrum: existing?.kgPerDrum ?? 0 } },
      { upsert: true }
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'psdSpec', oldValue: existing?.get('psdSpec') ?? null, newValue: psdSpec,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config psd update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Restart backend (ts-node has no hot reload)**

Run: `lsof -tiTCP:4000 -sTCP:LISTEN | xargs -r kill; cd backend && npm run dev`
Expected: `MongoDB connected` then `Server running on port 4000`.

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes/productConfig.ts
git commit -m "feat: POST /product-config/:productKey/psd-spec (manager-only, audited)"
```

---

### Task 4: Frontend — PSD field metadata + pure evaluatePSD

**Files:**
- Create: `frontend/src/tasks/fields/psdFields.ts`

- [ ] **Step 1: Write the metadata + evaluator**

`frontend/src/tasks/fields/psdFields.ts`:
```ts
export const PSD_FIELDS = [
  { key: 'm425', label: '425 µm (% retained)' },
  { key: 'm300', label: '300 µm (% retained)' },
  { key: 'm212', label: '212 µm (% retained)' },
  { key: 'm150', label: '150 µm (% retained)' },
  { key: 'm118', label: '118 µm (% retained)' },
  { key: 'passedThrough', label: 'Passed through 118 µm (%)' },
] as const

export type PsdKey = typeof PSD_FIELDS[number]['key']
export type PsdRange = { min: number; max: number }
export type PsdSpec = Record<PsdKey, PsdRange>
export type PsdValues = Record<PsdKey, number | ''>

export const emptyPsdValues = (): PsdValues =>
  Object.fromEntries(PSD_FIELDS.map(f => [f.key, ''])) as PsdValues

export interface PsdEval {
  fractions: Record<PsdKey, number>
  perField: Record<PsdKey, { value: number; inRange: boolean }>
  totalRecovery: number
  inRangeCount: number
  psdResult: 'pass' | 'fail'
  recoveryWarning: string | null
  complete: boolean
}

export function evaluatePSD(spec: PsdSpec, values: PsdValues): PsdEval {
  const fractions = {} as Record<PsdKey, number>
  const perField = {} as Record<PsdKey, { value: number; inRange: boolean }>
  let inRangeCount = 0
  let total = 0
  let complete = true
  for (const { key } of PSD_FIELDS) {
    const raw = values[key]
    const entered = raw !== '' && Number.isFinite(Number(raw))
    if (!entered) complete = false
    const num = entered ? Number(raw) : 0
    const r = spec[key]
    const inRange = entered && !!r && num >= r.min && num <= r.max
    if (inRange) inRangeCount++
    fractions[key] = num
    perField[key] = { value: num, inRange }
    total += num
  }
  const totalRecovery = Number(total.toFixed(2))
  let recoveryWarning: string | null = null
  if (complete && totalRecovery > 100) recoveryWarning = `Total recovery ${totalRecovery}% exceeds 100% — check measurements.`
  else if (complete && totalRecovery < 98) recoveryWarning = `Total recovery ${totalRecovery}% is below 98% — check measurements.`
  return {
    fractions, perField, totalRecovery, inRangeCount,
    psdResult: inRangeCount >= 4 ? 'pass' : 'fail',
    recoveryWarning, complete,
  }
}
```

- [ ] **Step 2: Verify it compiles**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/tasks/fields/psdFields.ts
git commit -m "feat: PSD field metadata + pure evaluatePSD helper"
```

---

### Task 5: Frontend — PSDTable primitive

**Files:**
- Create: `frontend/src/tasks/fields/PSDTable.tsx`

- [ ] **Step 1: Write the component**

`frontend/src/tasks/fields/PSDTable.tsx`:
```tsx
import { PSD_FIELDS, evaluatePSD } from './psdFields'
import type { PsdSpec, PsdValues } from './psdFields'

interface Props {
  spec: PsdSpec
  values: PsdValues
  onChange: (v: PsdValues) => void
}

export default function PSDTable({ spec, values, onChange }: Props) {
  const e = evaluatePSD(spec, values)
  const set = (key: string, raw: string) =>
    onChange({ ...values, [key]: raw === '' ? '' : Number(raw) })

  return (
    <div className="space-y-2">
      {PSD_FIELDS.map(f => {
        const r = spec[f.key]
        const entered = values[f.key] !== ''
        const bad = entered && !e.perField[f.key].inRange
        return (
          <label key={f.key} className="block text-xs text-gray-600">
            {f.label} <span className="text-gray-400">({r.min}–{r.max}%)</span>
            <input type="number" step="0.01" value={values[f.key]}
              onChange={ev => set(f.key, ev.target.value)}
              className={`mt-1 w-full border rounded-lg px-3 py-2 text-sm ${bad ? 'border-red-400 bg-red-50' : 'border-gray-200'}`} />
          </label>
        )
      })}
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Total recovery</p>
        <p className={`text-lg font-bold ${e.recoveryWarning ? 'text-amber-600' : 'text-gray-800'}`}>{e.totalRecovery}%</p>
        {e.recoveryWarning && <p className="text-xs text-amber-600 mt-1">{e.recoveryWarning}</p>}
      </div>
      <p className="text-center text-sm">
        <span className="text-gray-500">{e.inRangeCount}/6 in range → </span>
        <span className={e.psdResult === 'pass' ? 'text-green-600 font-semibold' : 'text-red-600 font-semibold'}>PSD {e.psdResult.toUpperCase()}</span>
      </p>
    </div>
  )
}
```

- [ ] **Step 2: Verify it compiles**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/tasks/fields/PSDTable.tsx
git commit -m "feat: PSDTable field primitive"
```

---

### Task 6: Frontend — TrialPSDForm (non-gating) + register

**Files:**
- Create: `frontend/src/tasks/forms/TrialPSDForm.tsx`
- Modify: `frontend/src/tasks/taskForms.tsx`

- [ ] **Step 1: Write the form**

`frontend/src/tasks/forms/TrialPSDForm.tsx`:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD, emptyPsdValues } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'

export default function TrialPSDForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [values, setValues] = useState<PsdValues>(emptyPsdValues())
  const [override, setOverride] = useState<'pass' | 'fail' | null>(null)
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) { setSpec(cfg.psdSpec); setState('ready') } else setState('unset') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading spec…</p>
  if (state === 'unset' || !spec) return (
    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-600">
      ⚠ PSD spec not configured for this product. Ask your manager to set it in Product Config.
    </div>
  )

  const e = evaluatePSD(spec, values)
  const finalResult = override ?? e.psdResult
  const overridden = override !== null && override !== e.psdResult
  const canSubmit = e.complete && (!overridden || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      fractions: e.fractions, totalRecovery: e.totalRecovery, inRangeCount: e.inRangeCount,
      psdResult: e.psdResult, result: finalResult, overridden, notes: note, method: 'trial_psd_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <PSDTable spec={spec} values={values} onChange={setValues} />
      {finalResult === 'fail' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Trial out of spec — adjust mill setup before the full run. (Recorded; run not blocked.)
        </p>
      )}
      <div>
        <p className="text-xs text-gray-500 mb-1">Override result (optional)</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOverride(o => o === 'pass' ? null : 'pass')}
            className={`rounded-lg py-2 text-sm border ${override === 'pass' ? 'bg-green-600 text-white' : 'border-gray-200'}`}>Pass</button>
          <button type="button" onClick={() => setOverride(o => o === 'fail' ? null : 'fail')}
            className={`rounded-lg py-2 text-sm border ${override === 'fail' ? 'bg-red-600 text-white' : 'border-gray-200'}`}>Fail</button>
        </div>
      </div>
      {overridden && (
        <label className="block text-xs text-gray-600">Override reason (required)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : `Save Trial PSD (${finalResult.toUpperCase()})`}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: Register it**

In `frontend/src/tasks/taskForms.tsx`, add the import (next to the other form imports):
```ts
import TrialPSDForm from './forms/TrialPSDForm'
```
And add the registry entry inside `TASK_FORMS` (next to the other `qm_` entries):
```ts
  qm_trial_psd_check: TrialPSDForm,
```

- [ ] **Step 3: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/tasks/forms/TrialPSDForm.tsx frontend/src/tasks/taskForms.tsx
git commit -m "feat: TrialPSDForm (non-gating) wired to qm_trial_psd_check"
```

---

### Task 7: Frontend — fold PSDTable into QCGate1Form

**Files:**
- Modify: `frontend/src/tasks/forms/QCGate1Form.tsx`

- [ ] **Step 1: Replace the form with the PSD-aware version**

Replace the entire contents of `frontend/src/tasks/forms/QCGate1Form.tsx` with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { apiGet } from '../../api/client'
import { evaluatePSD, emptyPsdValues } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'

const CHECKS = ['Moisture test passed', 'No foreign matter observed', 'Drums labelled correctly']

export default function QCGate1Form({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [values, setValues] = useState<PsdValues>(emptyPsdValues())
  const [checks, setChecks] = useState<Record<string, boolean>>({})
  const [note, setNote] = useState('')
  const [result, setResult] = useState<'pass' | 'fail' | null>(null)

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) setSpec(cfg.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, values) : null
  const conflict = !!e && result !== null && (result === 'pass') !== (e.psdResult === 'pass')
  const canSubmit = !!result && (!spec || (!!e?.complete && (!conflict || note.trim().length > 0)))

  const submit = () => {
    if (!canSubmit || !result) return
    onSubmit({
      checks, note, result, method: 'qc_gate_1_form',
      ...(e ? {
        fractions: e.fractions, totalRecovery: e.totalRecovery,
        inRangeCount: e.inRangeCount, psdResult: e.psdResult, overridden: conflict,
      } : {}),
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Particle size distribution</p>
      {spec
        ? <PSDTable spec={spec} values={values} onChange={setValues} />
        : <p className="text-xs text-amber-600">⚠ PSD spec not configured for this product.</p>}
      <p className="text-xs font-medium text-gray-500 pt-1">Confirm before release</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {result === 'fail' && <p className="text-xs text-red-600">Holding will quarantine the lot (qc_hold).</p>}
      {conflict ? (
        <label className="block text-xs text-amber-700">Result differs from PSD ({e?.psdResult.toUpperCase()}). Reason (required)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-amber-300 rounded-lg px-3 py-2 text-sm" />
        </label>
      ) : (
        <label className="block text-xs text-gray-600">Note (optional)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/tasks/forms/QCGate1Form.tsx
git commit -m "feat: fold PSD analysis into QC Gate 1 (auto-result + override note)"
```

---

### Task 8: Frontend — PSD range editor in Product Config + audit display

**Files:**
- Create: `frontend/src/config/PsdSpecEditor.tsx`
- Modify: `frontend/src/config/ProductConfigPage.tsx`

- [ ] **Step 1: Write the editor component**

`frontend/src/config/PsdSpecEditor.tsx`:
```tsx
import { useState } from 'react'
import { apiPost } from '../api/client'
import { PSD_FIELDS } from '../tasks/fields/psdFields'
import type { PsdSpec } from '../tasks/fields/psdFields'

export default function PsdSpecEditor({ productKey, spec, onSaved }: { productKey: string; spec: PsdSpec; onSaved: () => void }) {
  const [draft, setDraft] = useState<PsdSpec>(spec)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const setRange = (key: keyof PsdSpec, bound: 'min' | 'max', raw: string) =>
    setDraft(d => ({ ...d, [key]: { ...d[key], [bound]: raw === '' ? 0 : Number(raw) } }))

  const save = async () => {
    setSaving(true); setErr(null)
    try { await apiPost(`/product-config/${productKey}/psd-spec`, { psdSpec: draft }); setOpen(false); onSaved() }
    catch { setErr('Save failed — check ranges (min ≥ 0, max ≥ min).') }
    finally { setSaving(false) }
  }

  if (!open) return <button onClick={() => setOpen(true)} className="text-xs text-blue-600">edit PSD ranges</button>
  return (
    <div className="mt-2 border-t pt-2 space-y-1">
      {PSD_FIELDS.map(f => (
        <div key={f.key} className="flex items-center gap-2 text-xs">
          <span className="flex-1 text-gray-600">{f.label}</span>
          <input type="number" step="0.01" value={draft[f.key].min}
            onChange={e => setRange(f.key, 'min', e.target.value)} className="w-16 border border-gray-200 rounded px-2 py-1" />
          <span className="text-gray-400">–</span>
          <input type="number" step="0.01" value={draft[f.key].max}
            onChange={e => setRange(f.key, 'max', e.target.value)} className="w-16 border border-gray-200 rounded px-2 py-1" />
        </div>
      ))}
      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="grid grid-cols-2 gap-2 pt-1">
        <button onClick={save} disabled={saving} className="bg-blue-600 text-white rounded-lg py-1.5 text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save ranges'}</button>
        <button onClick={() => setOpen(false)} className="border rounded-lg py-1.5 text-xs">Cancel</button>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Wire it into ProductConfigPage — imports + types**

In `frontend/src/config/ProductConfigPage.tsx`, add to the import block:
```ts
import PsdSpecEditor from './PsdSpecEditor'
import type { PsdSpec } from '../tasks/fields/psdFields'
```
Replace the two interfaces:
```ts
interface Cfg { _id: string; productKey: string; kgPerDrum: number; updatedBy: string }
interface Audit { _id: string; oldValue: number | null; newValue: number; changedBy: string; createdAt: string }
```
with:
```ts
interface Cfg { _id: string; productKey: string; kgPerDrum: number; updatedBy: string; psdSpec?: PsdSpec }
interface Audit { _id: string; param?: string; oldValue: unknown; newValue: unknown; changedBy: string; createdAt: string }
```

- [ ] **Step 3: Render the editor per product**

Replace this block:
```tsx
        {configs.map(c => (
          <div key={c._id} className="flex justify-between items-center py-1 text-sm">
            <span>{c.productKey} · <b>{c.kgPerDrum} kg/drum</b></span>
            <button onClick={() => showAudit(c.productKey)} className="text-xs text-blue-600">history</button>
          </div>
        ))}
```
with:
```tsx
        {configs.map(c => (
          <div key={c._id} className="py-2 text-sm border-t first:border-t-0">
            <div className="flex justify-between items-center">
              <span>{c.productKey} · <b>{c.kgPerDrum} kg/drum</b></span>
              <button onClick={() => showAudit(c.productKey)} className="text-xs text-blue-600">history</button>
            </div>
            {c.psdSpec && <PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} />}
          </div>
        ))}
```

- [ ] **Step 4: Fix the audit line to handle psdSpec**

Replace:
```tsx
            {audit.map(a => (
              <li key={a._id}>{a.newValue} kg/drum · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}</li>
            ))}
```
with:
```tsx
            {audit.map(a => (
              <li key={a._id}>
                {a.param === 'psdSpec' ? 'PSD ranges updated' : `${String(a.newValue)} kg/drum`} · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}
              </li>
            ))}
```

- [ ] **Step 5: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/config/PsdSpecEditor.tsx frontend/src/config/ProductConfigPage.tsx
git commit -m "feat: edit per-product PSD ranges in Product Config (audited)"
```

---

### Task 9: Manual end-to-end verification

No automated tests in this repo — verify in the browser. Backend on :4000, frontend on :5173.

- [ ] **Step 1: Config visible + editable**
Log in as `tahsin@` → `/config`. Each product shows "edit PSD ranges". Open it for `ragi` → six rows pre-filled with defaults (425: 0–0.1, …, passed-through: 65–70). Change 212 µm max to 9.5, Save → no error. Click "history" → top entry reads "PSD ranges updated · by Tahsin". Revert it back to 9 and save again.

- [ ] **Step 2: Trial PSD non-gating fail**
Create/seed a fresh ragi job (in-app job creation, or `cd backend && npx ts-node src/seed-test-job.ts`). Advance to **#6 Trial PSD Check** as `vedika@`. Enter values that put **≤3 of 6 in range** → footer shows "PSD FAIL" and the amber "adjust mill setup" warning. Submit → task completes, **run proceeds** (job stays `pending`/`in_progress`, not `qc_hold`). Confirm in DB: `tasks` doc for `qm_trial_psd_check` has `completionData.result === 'fail'` and `fractions` populated.

- [ ] **Step 3: Total recovery guard**
On a PSD form, enter fractions summing to >100% → Total recovery turns amber with the ">100%" warning. (Non-blocking — submit still allowed.)

- [ ] **Step 4: Override requires note**
On the Trial PSD form with a computed FAIL, tap **Override → Pass**. The "Override reason (required)" field appears and the submit button is disabled until a note is typed. Type a note → enabled.

- [ ] **Step 5: QC Gate 1 hold**
Advance to **#18 QC Gate 1** as `vedika@`. The PSD table renders above the checklist. Enter passing PSD values but choose **✕ Hold** → "Result differs from PSD" reason field appears (required). Provide a reason, submit → job flips to `qc_hold`, appears in `/admin` → Held jobs. (Confirms gating still works through the new combined form.)

- [ ] **Step 6: QC Gate 1 release**
On another fresh job, at QC Gate 1 enter passing PSD + check the boxes + **✓ Release** (no conflict, no note required) → job proceeds; task #19 unlocks for the packer.

---

## Self-Review

- **Spec coverage:** beginning check (#6, non-gating, Task 6) ✓; end check folded into QC Gate 1 (#18, gating, Task 7) ✓; ≥4-of-6 pass rule + total-recovery sanity (Task 4) ✓; override-with-required-note (Tasks 6/7) ✓; per-product `psdSpec` in ProductConfig (Tasks 1–2) ✓; manager-only audited editing (Tasks 3, 8) ✓; shared `PSDTable` primitive (Task 5) ✓; no `taskEngine` change (QC Gate 1 already gates on `result==='fail'`) ✓.
- **Type consistency:** `PsdKey`/`PsdSpec`/`PsdValues`/`PsdEval` defined in Task 4 and used unchanged in Tasks 5–8; `evaluatePSD`/`emptyPsdValues`/`PSD_FIELDS` names consistent across forms; backend `PSD_KEYS`/`PSD_DEFAULT_SPEC` consistent across Tasks 1–3.
- **No placeholders:** every code step contains full source; commands have expected output.
