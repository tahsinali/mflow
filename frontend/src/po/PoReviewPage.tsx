import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDelete } from '../api/client'
import { ChartCard } from './poCharts'

const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')

// The same three donuts as /po/list, scoped to this one PO and grouped BY SKU (clientSku), so the
// detailed view matches the list page exactly. Weight = qty × packSizeGrams ÷ 1000 (packSizeGrams is
// grams — chilli 100 g, atta 5000 g — so the ÷1000 is mandatory). Lines missing a price / pack size
// can't contribute to value / weight and are reported as excluded.
function PoMixCharts({ lines }: { lines: Line[] }) {
  const { unitsData, revenueData, weightData, skuCount, totalUnits, totalRevenue, totalWeightKg, unpricedUnits, unweighedUnits } = useMemo(() => {
    const agg = new Map<string, { name: string; units: number; revenue: number; priced: number; weightKg: number; weighed: number }>()
    for (const l of lines) {
      const e = agg.get(l.clientSku) ?? { name: l.shortLabel?.trim() || l.productLabel?.trim() || l.clientSku, units: 0, revenue: 0, priced: 0, weightKg: 0, weighed: 0 }
      const qty = Number(l.qty) || 0
      e.units += qty
      if (typeof l.unitPrice === 'number') { e.revenue += qty * l.unitPrice; e.priced += qty }
      if (typeof l.packSizeGrams === 'number' && l.packSizeGrams > 0) { e.weightKg += (qty * l.packSizeGrams) / 1000; e.weighed += qty }
      agg.set(l.clientSku, e)
    }
    const rows = [...agg.values()]
    return {
      unitsData: rows.filter(r => r.units > 0).map(r => ({ name: r.name, value: r.units })).sort((a, b) => b.value - a.value),
      revenueData: rows.filter(r => r.revenue > 0).map(r => ({ name: r.name, value: Math.round(r.revenue) })).sort((a, b) => b.value - a.value),
      weightData: rows.filter(r => r.weightKg > 0).map(r => ({ name: r.name, value: Math.round(r.weightKg * 10) / 10 })).sort((a, b) => b.value - a.value),
      skuCount: rows.length,
      totalUnits: rows.reduce((s, r) => s + r.units, 0),
      totalRevenue: rows.reduce((s, r) => s + r.revenue, 0),
      totalWeightKg: rows.reduce((s, r) => s + r.weightKg, 0),
      unpricedUnits: rows.reduce((s, r) => s + (r.units - r.priced), 0),
      unweighedUnits: rows.reduce((s, r) => s + (r.units - r.weighed), 0),
    }
  }, [lines])

  return (
    <div className="space-y-3">
      <div className="bg-white rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-gray-900">{skuCount.toLocaleString('en-IN')}</p><p className="text-[11px] text-gray-400">SKUs</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-gray-400">units</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{Math.round(totalWeightKg).toLocaleString('en-IN')}</p><p className="text-[11px] text-gray-400">kg</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{inr(totalRevenue)}</p><p className="text-[11px] text-gray-400">value</p></div>
      </div>
      <ChartCard title="By units (SKU mix)" data={unitsData} fmt={v => `${v.toLocaleString('en-IN')} units`} />
      <ChartCard title="By selling value" data={revenueData} fmt={v => inr(v)}
        footer={unpricedUnits > 0 ? `${unpricedUnits.toLocaleString('en-IN')} units have no price — excluded` : undefined} />
      <ChartCard title="By weight (kg)" data={weightData} fmt={v => `${v.toLocaleString('en-IN')} kg`}
        footer={unweighedUnits > 0 ? `${unweighedUnits.toLocaleString('en-IN')} units have no pack size — excluded` : undefined} />
    </div>
  )
}

interface Line {
  clientSku: string; description?: string; qty: number; unitPrice?: number | null
  hsn?: string | null; gstRate?: number | null; shortLabel?: string | null
  grainVariety: string | null; productLabel?: string; packSizeGrams?: number
  packForm: 'pouch' | 'jar' | 'carton'; productionMode: 'in_house' | 'outsourced' | 'repack'
  isNewSku?: boolean
  mappingStatus?: 'pending' | 'confirmed' | null   // LIVE mapping status; pending = LLM guess, unconfirmed
  skuMrp?: number | null   // joined from the per-SKU price master at read time; null = never set
}

// A line still riding an unconfirmed (LLM-proposed) SKU classification. Prefer the live mapping status;
// fall back to the draft's stale isNewSku snapshot if the join is missing.
const isPending = (l: Line) => (l.mappingStatus ? l.mappingStatus !== 'confirmed' : !!l.isNewSku)
interface Draft {
  _id: string; poNumber?: string; clientName?: string; dispatchTargetDate?: string; poExpiryDate?: string
  rush?: boolean; status: string; lines: Line[]
  sourcePos?: { poNumber?: string }[] // ≥2 when this run combines several POs (e.g. NOICE's two warehouses)
}

const MODES = ['in_house', 'outsourced', 'repack'] as const
const FORMS = ['pouch', 'jar', 'carton'] as const
const dateVal = (d?: string) => (d ? d.slice(0, 10) : '')

// Every field on a line card used to be an unlabelled box whose only hint was a placeholder — which
// disappears the moment the field has a value, so a fully-parsed line read as seven anonymous inputs.
// The label stays put; `hint` carries the unit/meaning that the placeholder used to (badly) imply.
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[10px] font-medium text-gray-500 mb-0.5">
        {label}{hint && <span className="text-gray-400 font-normal"> · {hint}</span>}
      </span>
      {children}
    </label>
  )
}

export default function PoReviewPage() {
  const { id } = useParams()
  const nav = useNavigate()
  const [d, setD] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [savingIdx, setSavingIdx] = useState<number | null>(null)
  const [savedIdx, setSavedIdx] = useState<number | null>(null)

  const load = async () => setD(await apiGet<Draft>(`/po/${id}`))
  useEffect(() => { load() }, [id])

  const saveDates = async (patch: { dispatchTargetDate?: string; poExpiryDate?: string }) => {
    await apiPatch(`/po/${id}`, patch); await load()
  }
  const saveLine = async (idx: number, line: Line) => {
    setSavingIdx(idx); setSavedIdx(null); setErr(null)
    try {
      await apiPatch(`/po/${id}/line/${idx}`, line); await load()
      setSavedIdx(idx)
    } catch {
      setErr(`Couldn't save line ${idx + 1} — check the backend connection.`)
    } finally {
      setSavingIdx(null)
    }
  }
  const editLine = (idx: number, patch: Partial<Line>) =>
    setD(prev => prev ? { ...prev, lines: prev.lines.map((l, i) => i === idx ? { ...l, ...patch } : l) } : prev)

  const create = async () => {
    if (!d) return
    if (!confirm(`Create ${d.lines.length} production job(s) for Sales Order ${d.poNumber}?\nScheduling runs backward from the dispatch target date.`)) return
    setBusy(true); setErr(null)
    try { const r = await apiPost<{ created: number }>(`/po/${id}/create`); alert(`Created ${r.created} jobs.`); nav('/po') }
    catch (e) {
      // Surface the server-side gate: unconfirmed (LLM-guessed) SKUs must be reviewed before jobs build.
      let parsed: { error?: string; skus?: { clientSku: string; productLabel?: string }[] } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (parsed.error === 'unconfirmed_skus') {
        setErr(`${parsed.skus?.length ?? 0} new SKU(s) need confirming first: ${(parsed.skus ?? []).map(s => s.productLabel || s.clientSku).join(', ')}. Review each and tap "Save line + confirm SKU".`)
        await load()
      } else setErr("Couldn't create jobs — check the dispatch date is set and the backend is reachable.")
    }
    finally { setBusy(false) }
  }

  // Delete the PO (any state) and any jobs it created. The backend blocks (409) if a task is already
  // done; we surface that and let the manager force through after an explicit warning.
  const del = async () => {
    if (!confirm('Delete this Sales Order? Any jobs it created and their progress will be permanently removed.')) return
    setBusy(true); setErr(null)
    try {
      await apiDelete(`/po/${id}`); nav('/po/list')
    } catch (e) {
      let parsed: { error?: string; completedCount?: number } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON error */ }
      if (parsed.error === 'tasks_completed') {
        if (confirm(`⚠ ${parsed.completedCount} task(s) are already completed. Delete anyway and erase that progress?`)) {
          try { await apiDelete(`/po/${id}?force=true`); nav('/po/list'); return }
          catch { setErr("Couldn't delete Sales Order — check the backend connection.") }
        }
      } else {
        setErr("Couldn't delete Sales Order — check the backend connection.")
      }
    } finally { setBusy(false) }
  }

  if (!d) return <div className="p-4 text-sm text-gray-500">Loading Sales Order…</div>
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'
  const created = d.status === 'created'
  const unconfirmed = d.lines.filter(isPending)
  const canCreate = !!d.dispatchTargetDate && !!d.poExpiryDate && unconfirmed.length === 0
  const missingMrp = d.lines.filter(l => l.skuMrp == null).length

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Sales Order {d.poNumber}</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      <p className="text-xs text-gray-400">{d.clientName} · {d.lines.length} lines{created && ' · jobs created'}</p>

      {(d.sourcePos?.length ?? 0) > 1 && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-900">
          <span className="font-semibold">Run of {d.sourcePos!.length} POs</span> — {d.sourcePos!.map(s => s.poNumber ?? '—').join(', ')}.
          Lines below are the <b>combined</b> quantities, produced once and dispatched per PO.
        </div>
      )}

      {d.rush && <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-800 font-semibold">⚠ RUSH — dispatch today/tomorrow; upstream stages will clamp to today.</div>}

      <PoMixCharts lines={d.lines} />

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">Dates (enter both — not read from the PO)</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-medium text-gray-700">Dispatch target
            <input type="date" className={`${inp} w-full`} value={dateVal(d.dispatchTargetDate)}
              onChange={e => saveDates({ dispatchTargetDate: e.target.value })} /></label>
          <label className="text-xs font-medium text-gray-700">Sales Order expiry
            <input type="date" className={`${inp} w-full`} value={dateVal(d.poExpiryDate)}
              onChange={e => saveDates({ poExpiryDate: e.target.value })} /></label>
        </div>
        <p className="text-[10px] text-gray-400">
          Scheduling works backward from the dispatch target date; Sales Order expiry drives the auto-expiry sweep.
          {created && ' Editable after creation to fix mistakes — changing the dispatch date reschedules the created jobs.'}
        </p>
      </div>

      {missingMrp > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <p className="text-xs font-medium text-amber-800">
            {missingMrp} of {d.lines.length} SKUs have no MRP set
          </p>
          <p className="text-[10px] text-amber-700 mt-0.5">
            MRP is printed on the pack and pre-fills batch coding. Without it the QM gets a blank box at
            release and has to type it by hand. Set them in Finished Goods Config — this doesn't block
            creating the order.
          </p>
        </div>
      )}

      {d.lines.map((l, i) => { const pending = isPending(l); return (
        <div key={i} className={`bg-white rounded-lg p-3 shadow-sm border-l-4 ${pending ? 'border-l-amber-400' : 'border-l-gray-200'}`}>
          <div className="flex justify-between items-baseline">
            <p className="text-[11px] text-gray-400 font-mono">{l.clientSku} · {l.qty} units{typeof l.unitPrice === 'number' ? ` · ₹${l.unitPrice}/unit` : ''}</p>
            {pending && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">NEW · CONFIRM</span>}
          </div>
          <p className="text-[10px] text-gray-400 truncate">{l.description}</p>
          {pending && !created && (
            <div className="mt-1.5 bg-amber-50 border border-amber-300 rounded px-2 py-1.5">
              <p className="text-[10px] font-semibold text-amber-800">⚠ New SKU — Claude guessed this classification</p>
              <p className="text-[10px] text-amber-700 mt-0.5">
                Proposed <b>{l.productionMode}</b>{l.grainVariety ? <> · <b>{l.grainVariety}</b></> : ''} from the PO text.
                Check the fields below, then tap <b>Save line + confirm SKU</b>. Jobs can't be created until every new SKU is confirmed.
              </p>
            </div>
          )}
          {l.skuMrp == null && (
            <p className="text-[10px] text-amber-700 bg-amber-50 rounded px-1.5 py-1 mt-1">
              No MRP in the price master — the batch-coding card will open blank for this SKU. Set it in Finished Goods Config.
            </p>
          )}
          <div className="mt-1">
            <Field label="Product label" hint="internal name, shows on jobs">
              <input className={`${inp} w-full`} value={l.productLabel ?? ''} disabled={created}
                onChange={e => editLine(i, { productLabel: e.target.value })} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-2 mt-1">
            <Field label="Grain variety" hint="drives raw consumption">
              <input className={`${inp} w-full`} value={l.grainVariety ?? ''} disabled={created}
                onChange={e => editLine(i, { grainVariety: e.target.value || null })} />
            </Field>
            <Field label="Pack size" hint="grams">
              <input className={`${inp} w-full`} type="number" value={l.packSizeGrams ?? ''} disabled={created}
                onChange={e => editLine(i, { packSizeGrams: Number(e.target.value) })} />
            </Field>
            <Field label="Unit price" hint="₹ trade rate, ex-GST">
              <input className={`${inp} w-full`} type="number" step="0.01" value={l.unitPrice ?? ''} disabled={created}
                onChange={e => editLine(i, { unitPrice: e.target.value === '' ? null : Number(e.target.value) })} />
            </Field>
            <Field label="HSN" hint="tax code">
              <input className={`${inp} w-full`} value={l.hsn ?? ''} disabled={created}
                onChange={e => editLine(i, { hsn: e.target.value || null })} />
            </Field>
            <Field label="GST" hint="%">
              <input className={`${inp} w-full`} type="number" step="0.01" value={l.gstRate ?? ''} disabled={created}
                onChange={e => editLine(i, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} />
            </Field>
            <Field label="Pack form">
              <select className={`${inp} w-full`} value={l.packForm} disabled={created} onChange={e => editLine(i, { packForm: e.target.value as Line['packForm'] })}>
                {FORMS.map(f => <option key={f} value={f}>{f}</option>)}
              </select>
            </Field>
            <Field label="Production mode">
              <select className={`${inp} w-full`} value={l.productionMode} disabled={created} onChange={e => editLine(i, { productionMode: e.target.value as Line['productionMode'] })}>
                {MODES.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </Field>
          </div>
          {!created && (
            <div className="flex items-center gap-2 mt-1">
              <button onClick={() => saveLine(i, l)} disabled={savingIdx === i}
                className="text-xs text-blue-600 disabled:opacity-50">
                {savingIdx === i ? 'Saving…' : 'Save line + confirm SKU'}</button>
              {savedIdx === i && savingIdx === null && <span className="text-xs text-green-600">✓ Saved & SKU confirmed</span>}
            </div>
          )}
        </div>
      ) })}

      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="space-y-2">
        {!created && (
          <>
            <button onClick={create} disabled={busy || !canCreate}
              className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
              {busy ? 'Working…' : `Create Sales Order + ${d.lines.length} jobs`}</button>
            {unconfirmed.length > 0
              ? <p className="text-[10px] text-amber-600 text-center">{unconfirmed.length} new SKU(s) need confirming before jobs can be created — review the amber lines above.</p>
              : !canCreate && <p className="text-[10px] text-amber-600 text-center">Enter both dates above before creating jobs.</p>}
          </>
        )}
        <button onClick={del} disabled={busy}
          className="w-full border border-red-300 text-red-700 rounded-lg py-2 text-sm font-medium disabled:opacity-50">
          {busy ? 'Working…' : created ? 'Delete Sales Order + jobs' : 'Delete Sales Order'}</button>
      </div>
    </div>
  )
}
