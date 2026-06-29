# Intermediate Intake (we-pack pre-ground goods) — Implementation Plan — Phase 1

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Supersedes** `docs/superpowers/plans/2026-06-29-repack-outsourced-bulk-inwarding.md` (wrong abstraction — treated these as raw grain). White-labeled goods (makhana) are a separate Phase 2 plan.

**Goal:** Let MillStory ingest a pre-ground purchased material (e.g. haldi) as a **bulk costed lot** via its own menu, then fulfil many customer orders by packing from that shared stock — deducting the right kg of bulk material AND the right packing materials per run.

**Architecture:** Reuse the cost-bearing lot model (`GrainLot` + `RawMaterialLedger`, vendor/lot/cost — which already powers the trace) but surface it through a dedicated **"Ingest Intermediate Goods"** page (filtered to non-grain materials), NOT the grain "Raw Materials" UI. A packing job declares which lot it draws at its incoming-goods check (grain-inspection-style) and draws the run's kg at fill; packing materials deduct via the SKU's BOM. This Phase builds on the already-reviewed consumption core on branch `feat/repack-outsourced-bulk-inwarding` (declare-at-inspection + `consumeDeclaredForRun`).

**Tech Stack:** Express 5 + TypeScript + Mongoose; Vitest (`test-*.ts`); React 19 + Tailwind v4.

## Global Constraints

- Backend: `cd backend && npx tsc --noEmit` clean before every commit.
- Frontend: verify with `cd frontend && npm run build` (NOT `tsc --noEmit`); no frontend test harness.
- `orgId`/`createdBy`/`uid` from `res.locals`, never request body; explicit field allowlists on routes/creates.
- Tests are `backend/src/test-*.ts`, run `cd backend && npx vitest run src/test-<name>.ts`; full suite `cd backend && npx vitest run`.
- Mode codes are unchanged (`in_house`/`outsourced`/`repack`) — relabel UI only, NO enum/data migration. Mapping: `in_house`="In-house — we mill & pack", `repack`="We pack it (arrives pre-made/loose)" (= intermediate intake / haldi), `outsourced`="Dispatch only (arrives packed & labelled)" (= white-label / makhana, Phase 2).
- Run input kg = `targetUnits × packSizeGrams ÷ 1000`.
- Intermediate-intake materials are `RawMaterial.category` ∈ {`other`,`additive`} (non-`grain`); grain inwarding stays on the existing Raw Materials page.

## Deduction expectations (the acceptance bar)

For a `repack` (we-pack) run of 100 units × 500 g:
- **Bulk material:** 50 kg drawn from the declared haldi lot (one `RawMaterialLedger` consumption row, jobId+lotId) at fill.
- **Packing materials:** per the SKU's `MaterialBom` (pouches/labels/cartons), deducted at their packing steps (existing `packTally` behaviour).
- Both must fire; the fill capacity gate must NOT falsely block.

## File Structure

- **Reused from `feat/repack-outsourced-bulk-inwarding`** (Task 1 bases the work on it): `rawConsumption.ts` (`declaredLotsForJob`, `consumeDeclaredForRun`), `taskEngine.ts` triggers, `flour.ts` graphs, the incoming-check form routing, trace label.
- `backend/src/services/availability.ts` — fill gate mode-aware (Task 2).
- `backend/src/routes/tasks.ts`, `backend/src/services/taskBlocked.ts` — pass `productionMode` to `evaluateTask` (Task 2).
- `frontend/src/intake/IntermediateIntakePage.tsx` (new) + `frontend/src/nav/navItems.ts` + `frontend/src/App.tsx` — the ingest menu (Task 3).
- `frontend/src/catalog/SkuCatalogPage.tsx` — dropdown relabel (Task 4).
- `backend/src/audit-sku-mappings.ts` (new, throwaway diagnostic) — mapping/BOM audit (Task 5).
- `frontend/src/tasks/TaskQueue.tsx` — move "Waiting on materials" to top + show shortId (Task 6).

---

### Task 1: Base Phase 1 on the reviewed consumption branch

**Files:** branch operation only.

**Interfaces:**
- Produces (already implemented + reviewed on `feat/repack-outsourced-bulk-inwarding`): `declaredLotsForJob(orgId, jobId)` reads `qm_grain_inspection` OR `qm_incoming_goods_check`; `consumeDeclaredForRun(orgId, jobId, qtyKg, userId): Promise<{lotId,kg}[]>` (FIFO over declared lots, idempotent, shortfall-flags); repack/outsourced graphs root at `qm_incoming_goods_check`; the fill/dispatch triggers call `consumeDeclaredForRun` with `runKg`.

- [ ] **Step 1: Create the Phase-1 branch from the reviewed work**

```bash
cd /Users/tahsinali/code/mflow
git checkout feat/repack-outsourced-bulk-inwarding
git checkout -b feat/intermediate-intake
```

- [ ] **Step 2: Verify the inherited suite is green**

Run: `cd backend && npx vitest run && npx tsc --noEmit`
Expected: full suite passes (≈328 tests), tsc clean — this is the reviewed consumption core, unchanged.

- [ ] **Step 3: Commit a marker (no code)**

```bash
git commit --allow-empty -m "chore: start intermediate-intake phase from reviewed consumption core"
```

---

### Task 2: Fill capacity gate reads RAW stock for repack/outsourced

**Files:**
- Modify: `backend/src/services/availability.ts` (`GatedJob` interface; the `packer_fill_pouches` block in `evaluateTask`)
- Modify: `backend/src/routes/tasks.ts` (the two `evaluateTask` callers + the job `.select(...)` at ~L73), `backend/src/services/taskBlocked.ts` (the `evaluateTask` caller at ~L27)
- Test: `backend/src/test-repack-fill-gate.ts`

**Interfaces:**
- Consumes: `computeOnHandByMaterial` (already imported in availability.ts), `RawMaterial`, `RawMaterialLedger` (already imported).
- Produces: `evaluateTask` honours `GatedJob.productionMode`; for repack/outsourced a fill gates on the variety's RAW on-hand, not intermediate flour.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-repack-fill-gate.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import { evaluateTask } from './services/availability'
import { makeRawMaterial, makeJob } from './test/http'

const ORG = 'org-repack-gate'
beforeAll(async () => { await connectDB() })

async function rawWithStock(varietyKey: string, qty: number) {
  const raw = await makeRawMaterial(ORG, { varietyKey, category: 'other' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, qtyReceived: qty, receivedBy: 'seed' })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: `L-${varietyKey}`, delta: qty, reason: 'receipt', createdBy: 'seed' })
  return raw
}

describe('evaluateTask — repack fill gates on raw stock, not intermediate flour', () => {
  it('is not short when the raw material has stock on hand', async () => {
    await rawWithStock('turmeric', 500)
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'turmeric', targetUnits: 100, packSizeGrams: 500 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'turmeric', packSizeGrams: 500, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages).toHaveLength(0)
    expect(a.maxUnits).toBeGreaterThanOrEqual(100)
  })

  it('is short when the raw material has no stock', async () => {
    await makeRawMaterial(ORG, { varietyKey: 'jeera', category: 'other' })
    const job = await makeJob(ORG, { productionMode: 'repack', grainVariety: 'jeera', targetUnits: 100, packSizeGrams: 500 })
    const a = await evaluateTask(ORG, { _id: job._id, clientSku: null, targetUnits: 100, grainVariety: 'jeera', packSizeGrams: 500, productionMode: 'repack' }, 'packer_fill_pouches')
    expect(a.shortages.length).toBeGreaterThan(0)
  })
})
```

- [ ] **Step 2: Run, expect FAIL** — `npx vitest run src/test-repack-fill-gate.ts` (test 1 fails: gate checks intermediate flour = 0 → shortage).

- [ ] **Step 3: Add `productionMode` to `GatedJob`**

In `availability.ts`, change the interface to:
```ts
export interface GatedJob {
  _id: unknown; clientSku?: string | null; targetUnits?: number | null
  grainVariety?: string | null; packSizeGrams?: number | null
  productionMode?: string | null
}
```

- [ ] **Step 4: Make the fill block mode-aware**

Replace the `if (taskType === 'packer_fill_pouches' && ...)` block in `evaluateTask` with:
```ts
  // Fill consumes the variety's material: intermediate flour for in-house, but the RAW material drawn
  // from shared lots for repack/outsourced (which produce no intermediate flour).
  if (taskType === 'packer_fill_pouches' && job.grainVariety && job.packSizeGrams) {
    const perUnit = Number(job.packSizeGrams) / 1000
    let onHand = 0
    if (job.productionMode === 'repack' || job.productionMode === 'outsourced') {
      const raw = await RawMaterial.findOne({ orgId, varietyKey: job.grainVariety }).select('_id').lean()
      if (raw) {
        const deltas = await RawMaterialLedger.find({ orgId, rawMaterialId: raw._id }).select('rawMaterialId delta').lean()
        onHand = computeOnHandByMaterial(deltas.map(d => ({ rawMaterialId: String(d.rawMaterialId), delta: d.delta as number })))[String(raw._id)] ?? 0
      }
    } else {
      const stock = await computeStock(orgId)
      onHand = stock[job.grainVariety]?.onHand ?? 0
    }
    inputs.push({ kind: 'flour', refId: job.grainVariety, name: job.grainVariety, perUnit, onHand })
  }
```

- [ ] **Step 5: Pass `productionMode` from all three callers**
  - `routes/tasks.ts` ~L73 select: add `productionMode` → `.select('clientSku targetUnits grainVariety packSizeGrams productionMode')`; both `evaluateTask({ ... })` literals (~L80 and ~L203) gain `productionMode: job.productionMode` / `job.get('productionMode')`.
  - `services/taskBlocked.ts` ~L27: the `evaluateTask` job literal gains `productionMode: job.productionMode` (ensure the job query selects it).

- [ ] **Step 6: Run focused + full suite + tsc**

Run: `npx vitest run src/test-repack-fill-gate.ts && npx vitest run && npx tsc --noEmit`
Expected: 2 pass; full suite green; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/availability.ts backend/src/routes/tasks.ts backend/src/services/taskBlocked.ts backend/src/test-repack-fill-gate.ts
git commit -m "fix(availability): repack/outsourced fill gates on raw stock, not intermediate flour"
```

---

### Task 3: "Ingest Intermediate Goods" page + menu + route

**Files:**
- Create: `frontend/src/intake/IntermediateIntakePage.tsx`
- Modify: `frontend/src/nav/navItems.ts` (one nav line, Inventory section), `frontend/src/App.tsx` (route)
- Backend: reuse `POST /raw-materials/inwarding` (`routes/rawMaterials.ts:389`) and `GET /raw-materials` (list); no new backend route.

**Interfaces:**
- Consumes: `POST /raw-materials/inwarding` body `{ rawMaterialId, receivedKg, vendorId?, supplierBatchRef?, unitCost? }` → creates a costed `GrainLot` + `RawMaterialLedger` receipt (via `recordInwarding`). `GET /raw-materials` returns `{ items: [{ _id, name, varietyKey, category, ... }] }`. `GET /materials/vendors` returns vendors.

- [ ] **Step 1: Build the page** (mirror `frontend/src/rawmaterials/RawMaterialsStockPage.tsx`'s stock-in form, but list only non-grain materials):

```tsx
// frontend/src/intake/IntermediateIntakePage.tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

interface Mat { _id: string; name: string; varietyKey: string; category: string }
interface Vendor { _id: string; name: string }

export default function IntermediateIntakePage() {
  const [mats, setMats] = useState<Mat[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState({ rawMaterialId: '', receivedKg: '', vendorId: '', supplierBatchRef: '', unitCost: '' })
  const [msg, setMsg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false)

  const load = async () => {
    const [r, v] = await Promise.all([apiGet<{ items: Mat[] }>('/raw-materials'), apiGet<{ vendors: Vendor[] }>('/materials/vendors')])
    setMats(r.items.filter(m => m.category !== 'grain'))   // intermediate-intake = non-grain materials
    setVendors(v.vendors)
  }
  useEffect(() => { load() }, [])

  const submit = async () => {
    setErr(null); setMsg(null)
    if (!form.rawMaterialId || !(Number(form.receivedKg) > 0)) { setErr('Pick a material and a positive quantity.'); return }
    setBusy(true)
    try {
      await apiPost('/raw-materials/inwarding', {
        rawMaterialId: form.rawMaterialId, receivedKg: Number(form.receivedKg),
        vendorId: form.vendorId || undefined, supplierBatchRef: form.supplierBatchRef.trim() || undefined,
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
      })
      setMsg('Stock received into intermediate goods.'); setForm({ rawMaterialId: '', receivedKg: '', vendorId: '', supplierBatchRef: '', unitCost: '' }); await load()
    } catch (e: any) { setErr(String(e?.message ?? 'Failed.')) } finally { setBusy(false) }
  }

  const inp = 'mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">Ingest Intermediate Goods</h1>
      <p className="text-xs text-gray-400">Receive a bulk pre-ground/loose material we pack in-house (e.g. haldi). Many orders draw from this stock.</p>
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <label className="text-xs text-gray-500">Material
          <select value={form.rawMaterialId} onChange={e => setForm(f => ({ ...f, rawMaterialId: e.target.value }))} className={inp}>
            <option value="">Select material</option>
            {mats.map(m => <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>)}
          </select></label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Quantity (kg)
            <input type="number" min={0} value={form.receivedKg} onChange={e => setForm(f => ({ ...f, receivedKg: e.target.value }))} className={inp} /></label>
          <label className="text-xs text-gray-500">Unit cost ₹/kg
            <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))} className={inp} /></label>
        </div>
        <label className="text-xs text-gray-500">Vendor
          <select value={form.vendorId} onChange={e => setForm(f => ({ ...f, vendorId: e.target.value }))} className={inp}>
            <option value="">None</option>{vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select></label>
        <label className="text-xs text-gray-500">Supplier lot / batch ref
          <input value={form.supplierBatchRef} onChange={e => setForm(f => ({ ...f, supplierBatchRef: e.target.value }))} className={inp} /></label>
        {err && <p className="text-xs text-red-600">{err}</p>}
        {msg && <p className="text-xs text-green-600">{msg}</p>}
        <button onClick={submit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">{busy ? 'Receiving…' : 'Receive into stock'}</button>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: Add the route** in `frontend/src/App.tsx` (near the other inventory routes, e.g. after the `/raw-materials` route): `<Route path="/intake/intermediate" element={<IntermediateIntakePage />} />` and import it at the top.

- [ ] **Step 3: Add the nav item** in `frontend/src/nav/navItems.ts`, in the Inventory section block, mirroring the existing shape:
```ts
{ label: 'Ingest Intermediate Goods', path: '/intake/intermediate', icon: Boxes, section: 'Inventory', roles: ['inventory_manager', 'plant_manager'] },
```
(Use an icon already imported in the file, e.g. `Boxes` or `Truck`.)

- [ ] **Step 4: Build** — `cd frontend && npm run build` → clean.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/intake frontend/src/nav/navItems.ts frontend/src/App.tsx
git commit -m "feat(intake): Ingest Intermediate Goods page + menu (costed bulk lot, non-grain)"
```

---

### Task 4: Relabel the production-mode dropdown

**Files:** Modify `frontend/src/catalog/SkuCatalogPage.tsx` (the `<select>` at ~L186).

- [ ] **Step 1: Replace the option text with what-we-do labels** (keep the enum codes as values):
```tsx
<select className={inp} value={v.productionMode} onChange={e => edit(m._id, { productionMode: e.target.value as Mapping['productionMode'] })}>
  <option value="in_house">In-house — we mill &amp; pack</option>
  <option value="repack">We pack it (arrives pre-made / loose)</option>
  <option value="outsourced">Dispatch only (arrives packed &amp; labelled)</option>
</select>
```
(Leave the `MODES` const and `needsBom` logic unchanged — `needsBom` already requires a BOM for the two "we pack" modes and not for dispatch-only.)

- [ ] **Step 2: Build** — `cd frontend && npm run build` → clean.

- [ ] **Step 3: Commit** — `git commit -am "feat(catalog): clear production-mode labels (what we do, not enum codes)"`

---

### Task 5: SKU mapping & BOM audit (read-only diagnostic)

**Files:** Create `backend/src/audit-sku-mappings.ts` (throwaway, run by Tahsin against the live org).

**Interfaces:** none (script).

- [ ] **Step 1: Write the script** — for an org, classify every `ClientSkuMapping` by `productionMode` and flag deduction gaps:

```ts
// backend/src/audit-sku-mappings.ts   Run: npx ts-node src/audit-sku-mappings.ts millstory-bangalore
import 'dotenv/config'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import RawMaterial from './models/RawMaterial'
import MaterialBom from './models/MaterialBom'

async function main() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()
  const maps = await ClientSkuMapping.find({ orgId, status: { $ne: 'discarded' } }).lean() as any[]
  const rawKeys = new Set((await RawMaterial.find({ orgId }).select('varietyKey').lean() as any[]).map(r => r.varietyKey))
  const bomSkus = new Set((await MaterialBom.find({ orgId }).select('productSku').lean() as any[]).map(b => b.productSku))
  console.log(`\n${maps.length} SKU mappings in ${orgId}:\n`)
  for (const m of maps) {
    const mode = m.productionMode
    const needsBulk = mode === 'repack' || mode === 'in_house'   // we-pack modes need a bulk-material source
    const needsBom = mode !== 'outsourced'                       // we-pack modes need a packing BOM
    const bulkOk = !needsBulk || rawKeys.has(m.grainVariety)
    const bomOk = !needsBom || bomSkus.has(m.clientSku)
    const flags = [bulkOk ? '' : 'NO bulk-material link', bomOk ? '' : 'NO packing BOM'].filter(Boolean).join(' · ')
    console.log(`  ${m.clientSku}  [${mode}]  variety=${m.grainVariety ?? '—'}  ${flags || 'ok'}`)
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run it** — `cd backend && npx ts-node src/audit-sku-mappings.ts millstory-bangalore`. Expected: a per-SKU line; surfaces every we-pack SKU missing a bulk-material link or a packing BOM. Hand the output to Tahsin to fill the gaps in Finished Goods Config / SKU Catalog. (No commit needed unless keeping the script; if kept: `git add backend/src/audit-sku-mappings.ts && git commit -m "chore: SKU mapping + BOM audit script"`.)

---

### Task 6: "Waiting on materials" → top-of-stack alert with short ID

**Files:** Modify `frontend/src/tasks/TaskQueue.tsx` (the "Waiting on materials" section at ~L239-256, and where it renders relative to `mainCards`).

- [ ] **Step 1: Move the waiting section above the main cards and show the short ID.** Currently the collapsed "⏳ Waiting on materials (N)" block renders near the bottom (after `mainCards`). Move that JSX block to render *above* the `mainCards.map(...)` block (right under the incoming ribbon), and in each waiting row include the task's short code. The waiting rows map `waitingTasks`; add the job short id (the Task carries `shortId` — confirm the field name in the `Task` type / `t.shortId`) to the row, e.g.:
```tsx
<p className="text-sm font-medium text-gray-900">{t.shortId ? `${t.shortId} · ` : ''}{/* existing label */}</p>
<p className="text-xs text-amber-700">Blocked — out of {(availability[t._id]?.shortages ?? []).map(s => s.name).join(', ') || 'required material'}. Stock it to clear.</p>
```
Keep it collapsed-by-default but, because it's now at the top and is an alert, give the header an amber tint (`bg-amber-50 text-amber-800`) so it reads as an alert, not a footer.

- [ ] **Step 2: Build** — `cd frontend && npm run build` → clean.

- [ ] **Step 3: Commit** — `git commit -am "feat(tasks): surface 'Waiting on materials' as a top alert with short ID"`

---

## Self-Review

- **Coverage:** ingest menu → costed bulk lot (Task 3) ✓; many-orders-draw-from-one-lot (inherited `consumeDeclaredForRun`, Task 1) ✓; bulk deduction at fill (inherited) ✓; packing-material deduction via BOM (existing `packTally`, verified by the audit in Task 5) ✓; fill gate doesn't false-block (Task 2) ✓; dropdown relabel (Task 4) ✓; mapping/BOM audit (Task 5) ✓; waiting-alert UX (Task 6) ✓.
- **Out of scope (Phase 2):** white-labeled makhana FG-receipt + job-decoupled FG dispatch.
- **Open for Tahsin during execution:** the audit (Task 5) will list SKUs missing a bulk-material link or BOM — those are data fixes he makes in the UI, not code.
- **Type consistency:** `evaluateTask(orgId, GatedJob, taskType)` with `GatedJob.productionMode` used identically in Task 2's interface + the three callers; `recordInwarding` body shape in Task 3 matches `routes/rawMaterials.ts:389`.
