import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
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
      <div className="bg-surface rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-ink">{skuCount.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">SKUs</p></div>
        <div><p className="text-lg font-semibold text-ink">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">units</p></div>
        <div><p className="text-lg font-semibold text-ink">{Math.round(totalWeightKg).toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">kg</p></div>
        <div><p className="text-lg font-semibold text-ink">{inr(totalRevenue)}</p><p className="text-[11px] text-ink-faint">value</p></div>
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
  gstInclusiveRead?: number | null   // the PDF's GST-inclusive figure, when the server stored the ex-tax price instead
}

// A line still riding an unconfirmed (LLM-proposed) SKU classification. Prefer the live mapping status;
// fall back to the draft's stale isNewSku snapshot if the join is missing.
const isPending = (l: Line) => (l.mappingStatus ? l.mappingStatus !== 'confirmed' : !!l.isNewSku)
interface Draft {
  _id: string; poNumber?: string; clientName?: string; clientShortName?: string | null; clientGstin?: string; dispatchTargetDate?: string; poExpiryDate?: string
  rush?: boolean; status: string; lines: Line[]
  source?: 'upload' | 'inbound_email' | 'manual'
  bufferUntil?: string   // when a buffering (auto-ingested) run's grouping window closes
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
      <span className="block text-[10px] font-medium text-ink-soft mb-0.5">
        {label}{hint && <span className="text-ink-faint font-normal"> · {hint}</span>}
      </span>
      {children}
    </label>
  )
}

export default function PoReviewPage() {
  const { id } = useParams()
  const nav = useNavigate()
  // Reached from the SO Analyzer (/po/list) — a read-only drill-down into archived POs, not a workflow
  // step. Job-creation and delete stay exclusive to the upload/review flow (PoUploadPage → here), which
  // is the only path that still needs them now that manual PO entry is gone.
  const [params] = useSearchParams()
  const readOnly = params.get('from') === 'analyzer'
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

  // Header edits (PO number / client) — saved on blur.
  const editHeader = (patch: Partial<Draft>) => setD(prev => prev ? { ...prev, ...patch } : prev)
  const saveHeader = async (patch: { poNumber?: string; clientName?: string; clientGstin?: string }) => {
    setErr(null)
    try { await apiPatch(`/po/${id}`, patch); await load() }
    catch { setErr("Couldn't save the header — check the backend connection.") }
  }

  // Add / remove rows (single-source drafts only; the server enforces the same).
  const [newSku, setNewSku] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newQty, setNewQty] = useState('1')
  const addLine = async () => {
    const clientSku = newSku.trim()
    if (!clientSku) { setErr('Enter a SKU code for the new line.'); return }
    setBusy(true); setErr(null)
    try { await apiPost(`/po/${id}/line`, { clientSku, description: newDesc.trim(), qty: Number(newQty) || 1 }); setNewSku(''); setNewDesc(''); setNewQty('1'); await load() }
    catch { setErr("Couldn't add the line — check the backend connection.") }
    finally { setBusy(false) }
  }
  const removeLine = async (idx: number) => {
    if (!confirm('Remove this line?')) return
    setBusy(true); setErr(null)
    try { await apiDelete(`/po/${id}/line/${idx}`); await load() }
    catch { setErr("Couldn't remove the line — check the backend connection.") }
    finally { setBusy(false) }
  }

  // Grouping from the review page: (a) add a fresh PO PDF straight into THIS run, and (b) merge other
  // open drafts for the same client into it. Both collapse separate POs into one production run.
  const ADD_ERRORS: Record<string, string> = {
    mixed_client: 'That PO is for a different client — a run can only combine POs from the same client.',
    duplicate_po: 'That PO is already part of this run.',
    po_already_completed: 'That PO was already produced and dispatched — adding it would duplicate the work.',
  }
  const fileToB64 = (file: File) => new Promise<string>((resolve, reject) => {
    const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = reject; r.readAsDataURL(file)
  })
  const addPdfToRun = async (file: File) => {
    setBusy(true); setErr(null)
    try { await apiPost('/po/upload', { dataBase64: await fileToB64(file), runId: id }); await load() }
    catch (e) {
      let body: { error?: string } = {}; try { body = JSON.parse((e as Error).message) } catch { /* */ }
      setErr(ADD_ERRORS[body.error ?? ''] ?? "Couldn't parse that PO — check it's a text PDF and try again.")
    } finally { setBusy(false) }
  }

  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeable, setMergeable] = useState<Draft[]>([])
  const [mergePick, setMergePick] = useState<Set<string>>(new Set())
  const openMerge = async () => {
    setErr(null)
    try {
      // Open drafts (review/buffering) for the SAME client, excluding this one.
      const all = await apiGet<Draft[]>('/po')
      setMergeable(all.filter(x => x._id !== id && (x.clientGstin ?? '') === (d?.clientGstin ?? '') && (x.status === 'review' || x.status === 'buffering')))
      setMergePick(new Set()); setMergeOpen(true)
    } catch { setErr("Couldn't load other Sales Orders to merge.") }
  }
  const doMerge = async () => {
    if (!mergePick.size) return
    setBusy(true); setErr(null)
    try { await apiPost(`/po/${id}/merge`, { sourceIds: [...mergePick] }); setMergeOpen(false); setMergeBlock(false); await load() }
    catch (e) {
      let body: { error?: string } = {}; try { body = JSON.parse((e as Error).message) } catch { /* */ }
      setErr(body.error === 'mixed_client' ? 'Those POs are for a different client — only same-client POs can be merged.' : "Couldn't merge — check the backend connection.")
    } finally { setBusy(false) }
  }

  const [mergeBlock, setMergeBlock] = useState(false)   // true when the server just refused Create because an open same-client/same-day sibling exists
  const create = async (force = false) => {
    if (!d) return
    if (!force && !confirm(`Create ${d.lines.length} production job(s) for Sales Order ${d.poNumber}?\nScheduling runs backward from the dispatch target date.`)) return
    setBusy(true); setErr(null); if (!force) setMergeBlock(false)
    try {
      const r = await apiPost<{ created: number }>(`/po/${id}/create`, force ? { skipMergeCheck: true } : undefined)
      alert(`Created ${r.created} jobs.`); nav('/po')
    }
    catch (e) {
      // Surface the server-side gates: unconfirmed (LLM-guessed) SKUs, or an open same-client/same-day
      // sibling that likely belongs in the same run (the auto-group at ingestion only catches this when
      // both POs parse cleanly at the same time — a manually-completed review draft skips that entirely).
      let parsed: { error?: string; skus?: { clientSku: string; productLabel?: string }[]; siblings?: { draftId: string; poNumber?: string; status: string }[] } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (parsed.error === 'unconfirmed_skus') {
        setErr(`${parsed.skus?.length ?? 0} new SKU(s) need confirming first: ${(parsed.skus ?? []).map(s => s.productLabel || s.clientSku).join(', ')}. Review each and tap "Save line + confirm SKU".`)
        await load()
      } else if (parsed.error === 'mergeable_sibling') {
        const list = (parsed.siblings ?? []).map(s => s.poNumber || '(no PO#)').join(', ')
        setErr(`Another open Sales Order from this client has the SAME delivery day (${list}) — likely meant to be produced together. Merge it in below, or tap "Create anyway" to keep them separate.`)
        setMergeBlock(true)
        await openMerge()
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

  if (!d) return <div className="p-4 text-sm text-ink-soft">Loading Sales Order…</div>
  const inp = 'border border-line rounded px-2 py-1 text-sm'
  const created = d.status === 'created'
  const buffering = d.status === 'buffering'
  const multiPo = (d.sourcePos?.length ?? 0) > 1   // structural line edits (qty/SKU/add/remove) are disabled
  const unconfirmed = d.lines.filter(isPending)
  const canCreate = !!d.dispatchTargetDate && unconfirmed.length === 0   // expiry is optional (matches the server gate)
  const missingMrp = d.lines.filter(l => l.skuMrp == null).length

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Sales Order {d.poNumber || '(no PO number)'}</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-ink-soft">← Admin</button>
      </div>
      <p className="text-xs text-ink-faint" title={d.clientShortName ? (d.clientName ?? undefined) : undefined}>
        {d.clientShortName || d.clientName || '(no client)'} · {d.lines.length} lines{created && ' · jobs created'}
        {d.source === 'inbound_email' && ' · auto-ingested from email'}{d.source === 'manual' && ' · entered manually'}
      </p>

      {buffering && (
        <div className="bg-accent-soft border border-accent rounded-lg px-3 py-2 text-xs text-accent">
          <span className="font-semibold">Grouping window open</span> — more POs from this client for the same delivery day
          will join this run{d.bufferUntil ? ` until ${new Date(d.bufferUntil).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}` : ''},
          then jobs are created automatically. Use <b>Create</b> below to skip the wait.
        </div>
      )}

      {/* Editable header — fix a misread PO number / client before jobs are built. */}
      {!created && (
        <div className="bg-surface rounded-lg p-3 shadow-sm grid grid-cols-2 gap-2">
          <Field label="PO number" hint={multiPo ? 'joined run — not editable' : 'client’s PO ref'}>
            <input className={`${inp} w-full`} value={d.poNumber ?? ''} disabled={multiPo}
              onChange={e => editHeader({ poNumber: e.target.value })}
              onBlur={() => saveHeader({ poNumber: d.poNumber ?? '' })} />
          </Field>
          <Field label="Client GSTIN" hint="buyer tax id">
            <input className={`${inp} w-full`} value={d.clientGstin ?? ''}
              onChange={e => editHeader({ clientGstin: e.target.value })}
              onBlur={() => saveHeader({ clientGstin: d.clientGstin ?? '' })} />
          </Field>
          <div className="col-span-2">
            <Field label="Client name" hint="buyer brand">
              <input className={`${inp} w-full`} value={d.clientName ?? ''}
                onChange={e => editHeader({ clientName: e.target.value })}
                onBlur={() => saveHeader({ clientName: d.clientName ?? '' })} />
            </Field>
          </div>
        </div>
      )}

      {multiPo && (
        <div className="bg-accent-soft border border-accent rounded-lg px-3 py-2 text-xs text-accent">
          <span className="font-semibold">Run of {d.sourcePos!.length} POs</span> — {d.sourcePos!.map(s => s.poNumber ?? '—').join(', ')}.
          Lines below are the <b>combined</b> quantities, produced once and dispatched per PO. Quantities and SKUs must be
          fixed on the individual POs (not here); mapping fields are still editable.
        </div>
      )}

      {d.rush && <div className="bg-bad-soft border border-bad rounded-lg px-3 py-2 text-xs text-bad font-semibold">⚠ RUSH — dispatch today/tomorrow; upstream stages will clamp to today.</div>}

      <PoMixCharts lines={d.lines} />

      <div className="bg-surface rounded-lg p-3 shadow-sm space-y-2">
        <p className="text-xs font-medium text-ink-soft">Dates — dispatch target required; expiry optional{d.source === 'inbound_email' ? ' (dispatch pre-filled from the PO)' : ''}</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-medium text-ink-soft">Dispatch target
            <input type="date" className={`${inp} w-full`} value={dateVal(d.dispatchTargetDate)}
              onChange={e => saveDates({ dispatchTargetDate: e.target.value })} /></label>
          <label className="text-xs font-medium text-ink-soft">Sales Order expiry
            <input type="date" className={`${inp} w-full`} value={dateVal(d.poExpiryDate)}
              onChange={e => saveDates({ poExpiryDate: e.target.value })} /></label>
        </div>
        <p className="text-[10px] text-ink-faint">
          Scheduling works backward from the dispatch target date; Sales Order expiry drives the auto-expiry sweep.
          {created && ' Editable after creation to fix mistakes — changing the dispatch date reschedules the created jobs.'}
        </p>
      </div>

      {missingMrp > 0 && (
        <div className="bg-warn-soft border border-warn rounded-lg p-3">
          <p className="text-xs font-medium text-warn">
            {missingMrp} of {d.lines.length} SKUs have no MRP set
          </p>
          <p className="text-[10px] text-warn mt-0.5">
            MRP is printed on the pack and pre-fills batch coding. Without it the QM gets a blank box at
            release and has to type it by hand. Set them in Finished Goods Config — this doesn't block
            creating the order.
          </p>
        </div>
      )}

      {d.lines.map((l, i) => { const pending = isPending(l); return (
        <div key={i} className={`bg-surface rounded-lg p-3 shadow-sm border-l-4 ${pending ? 'border-l-warn' : 'border-l-line'}`}>
          <div className="flex justify-between items-baseline">
            <div>
              <p className="text-[11px] text-ink-faint font-mono">Line {i + 1}{typeof l.unitPrice === 'number' ? ` · ₹${l.unitPrice}/unit` : ''}</p>
              {/* hidden once someone edits the price away from the ex-tax figure */}
              {typeof l.gstInclusiveRead === 'number' && typeof l.unitPrice === 'number' && Math.abs(l.unitPrice * (1 + (l.gstRate ?? 0) / 100) - l.gstInclusiveRead) <= 0.02 && (
                <p className="text-[11px] text-warn">PO showed ₹{l.gstInclusiveRead} incl. GST — stored ₹{l.unitPrice} before tax</p>
              )}
            </div>
            <div className="flex items-center gap-2">
              {pending && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">NEW · CONFIRM</span>}
              {!created && !multiPo && <button onClick={() => removeLine(i)} disabled={busy} className="text-[11px] text-ink-faint hover:text-bad disabled:opacity-40">Remove</button>}
            </div>
          </div>
          {/* Raw PO fields — editable so a misread SKU / qty / description is fixable (single-PO runs). */}
          <div className="grid grid-cols-3 gap-2 mt-1">
            <Field label="SKU code" hint={multiPo ? 'per-PO' : 'client’s code'}>
              <input className={`${inp} w-full`} value={l.clientSku} disabled={created || multiPo}
                onChange={e => editLine(i, { clientSku: e.target.value })} />
            </Field>
            <Field label="Qty" hint="units">
              <input className={`${inp} w-full`} type="number" value={l.qty} disabled={created || multiPo}
                onChange={e => editLine(i, { qty: Number(e.target.value) })} />
            </Field>
            <Field label="Description" hint="from PO">
              <input className={`${inp} w-full`} value={l.description ?? ''} disabled={created}
                onChange={e => editLine(i, { description: e.target.value })} />
            </Field>
          </div>
          {pending && !created && (
            <div className="mt-1.5 bg-warn-soft border border-warn rounded px-2 py-1.5">
              <p className="text-[10px] font-semibold text-warn">⚠ New SKU — Claude guessed this classification</p>
              <p className="text-[10px] text-warn mt-0.5">
                Proposed <b>{l.productionMode}</b>{l.grainVariety ? <> · <b>{l.grainVariety}</b></> : ''} from the PO text.
                Check the fields below, then tap <b>Save line + confirm SKU</b>. Jobs can't be created until every new SKU is confirmed.
              </p>
            </div>
          )}
          {l.skuMrp == null && (
            <p className="text-[10px] text-warn bg-warn-soft rounded px-1.5 py-1 mt-1">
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
                className="text-xs text-accent disabled:opacity-50">
                {savingIdx === i ? 'Saving…' : 'Save line + confirm SKU'}</button>
              {savedIdx === i && savingIdx === null && <span className="text-xs text-good">✓ Saved & SKU confirmed</span>}
            </div>
          )}
        </div>
      ) })}

      {/* Add a line — for a misread PO with a missing item, or building a manual PO from scratch. */}
      {!created && !multiPo && (
        <div className="bg-surface rounded-lg p-3 shadow-sm">
          <p className="text-[11px] font-medium text-ink-soft mb-1.5">Add a line</p>
          <div className="grid grid-cols-3 gap-2">
            <Field label="SKU code"><input className={`${inp} w-full`} value={newSku} onChange={e => setNewSku(e.target.value)} placeholder="ATTA-1KG" /></Field>
            <Field label="Qty"><input className={`${inp} w-full`} type="number" value={newQty} onChange={e => setNewQty(e.target.value)} /></Field>
            <Field label="Description"><input className={`${inp} w-full`} value={newDesc} onChange={e => setNewDesc(e.target.value)} placeholder="Sharbati Atta 1kg" /></Field>
          </div>
          <button onClick={addLine} disabled={busy || !newSku.trim()}
            className="mt-2 text-xs text-accent disabled:opacity-40">+ Add line (then set its product below)</button>
        </div>
      )}

      {/* Grouping — combine several POs into this one run so the floor produces them once. */}
      {!created && !readOnly && (
        <div className="bg-surface rounded-lg p-3 shadow-sm space-y-2">
          <p className="text-[11px] font-medium text-ink-soft">Group more POs into this run</p>
          <div className="flex gap-2">
            <label className={`flex-1 text-center rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer border ${busy ? 'bg-surface-alt text-ink-faint border-line' : 'bg-surface text-ink border-line'}`}>
              {busy ? '…' : '+ Add PO PDF'}
              <input type="file" accept="application/pdf" className="hidden" disabled={busy}
                onChange={e => e.target.files?.[0] && addPdfToRun(e.target.files[0])} />
            </label>
            <button onClick={openMerge} disabled={busy}
              className="flex-1 rounded-lg px-3 py-2 text-xs font-semibold border border-line text-ink disabled:opacity-50">
              Merge existing Sales Orders…
            </button>
          </div>
          {mergeOpen && (
            <div className="border border-line rounded-lg p-2 space-y-1.5">
              {mergeable.length === 0
                ? <p className="text-xs text-ink-faint">No other open Sales Orders for {d.clientShortName || d.clientName || 'this client'}.</p>
                : mergeable.map(m => (
                  <label key={m._id} className="flex items-center gap-2 text-xs">
                    <input type="checkbox" checked={mergePick.has(m._id)}
                      onChange={e => setMergePick(prev => { const n = new Set(prev); e.target.checked ? n.add(m._id) : n.delete(m._id); return n })} />
                    <span className="font-medium">{m.poNumber || '(no PO#)'}</span>
                    <span className="text-ink-faint">· {m.lines.length} lines · {m.status}</span>
                  </label>
                ))}
              <div className="flex gap-2 pt-1">
                <button onClick={doMerge} disabled={busy || mergePick.size === 0}
                  className="text-xs font-semibold text-canvas bg-ink rounded px-3 py-1.5 disabled:opacity-40">
                  Merge {mergePick.size || ''} into this run</button>
                <button onClick={() => setMergeOpen(false)} className="text-xs text-ink-soft">Cancel</button>
              </div>
            </div>
          )}
          <p className="text-[10px] text-ink-faint">Merging combines same-client POs into one production run; the merged Sales Orders are absorbed here.</p>
        </div>
      )}

      {err && <p className="text-xs text-bad">{err}</p>}
      <div className="space-y-2">
        {!created && !readOnly && (
          <>
            <button onClick={() => create()} disabled={busy || !canCreate}
              className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
              {busy ? 'Working…' : `Create Sales Order + ${d.lines.length} job${d.lines.length === 1 ? '' : 's'}`}</button>
            {mergeBlock && (
              <button onClick={() => create(true)} disabled={busy || !canCreate}
                className="w-full text-xs text-ink-soft underline disabled:opacity-50">
                Create anyway — keep separate from {mergeable.length === 1 ? 'that Sales Order' : 'those Sales Orders'}
              </button>
            )}
            {unconfirmed.length > 0
              ? <p className="text-[10px] text-warn text-center">{unconfirmed.length} new SKU(s) need confirming before jobs can be created — review the amber lines above.</p>
              : d.lines.length === 0
                ? <p className="text-[10px] text-warn text-center">Add at least one line before creating jobs.</p>
                : !canCreate && <p className="text-[10px] text-warn text-center">Set the dispatch target date above before creating jobs.</p>}
            {canCreate && !d.poExpiryDate && <p className="text-[10px] text-ink-faint text-center">Tip: set a Sales Order expiry too (optional) — it marks the order EXPIRED once the date passes. It never closes it.</p>}
          </>
        )}
        {!readOnly && (
          <button onClick={del} disabled={busy}
            className="w-full border border-bad text-bad rounded-lg py-2 text-sm font-medium disabled:opacity-50">
            {busy ? 'Working…' : created ? 'Delete Sales Order + jobs' : 'Delete Sales Order'}</button>
        )}
      </div>
    </div>
  )
}
