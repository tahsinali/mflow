import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDelete } from '../api/client'

interface Line {
  clientSku: string; description?: string; qty: number; unitPrice?: number | null
  hsn?: string | null; gstRate?: number | null
  grainVariety: string | null; productLabel?: string; packSizeGrams?: number
  packForm: 'pouch' | 'jar' | 'carton'; productionMode: 'in_house' | 'outsourced' | 'repack'
  isNewSku?: boolean
}
interface Draft {
  _id: string; poNumber?: string; clientName?: string; dispatchTargetDate?: string; poExpiryDate?: string
  rush?: boolean; status: string; lines: Line[]
}

const MODES = ['in_house', 'outsourced', 'repack'] as const
const FORMS = ['pouch', 'jar', 'carton'] as const
const dateVal = (d?: string) => (d ? d.slice(0, 10) : '')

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
    if (!confirm(`Create ${d.lines.length} production job(s) for PO ${d.poNumber}?\nScheduling runs backward from the dispatch target date.`)) return
    setBusy(true); setErr(null)
    try { const r = await apiPost<{ created: number }>(`/po/${id}/create`); alert(`Created ${r.created} jobs.`); nav('/admin') }
    catch { setErr("Couldn't create jobs — check the dispatch date is set and the backend is reachable.") }
    finally { setBusy(false) }
  }

  const discard = async () => {
    if (!confirm('Discard this PO? No jobs will be created. This cannot be undone.')) return
    setBusy(true); setErr(null)
    try { await apiPost(`/po/${id}/discard`); nav('/po/list') }
    catch { setErr("Couldn't discard PO — check the backend connection.") }
    finally { setBusy(false) }
  }

  // Delete the PO and any jobs it created. The backend blocks (409) if a task is already done;
  // we surface that and let the manager force through after an explicit warning.
  const del = async () => {
    if (!confirm('Delete this PO and all jobs it created? This permanently erases their progress.')) return
    setBusy(true); setErr(null)
    try {
      await apiDelete(`/po/${id}`); nav('/po/list')
    } catch (e) {
      let parsed: { error?: string; completedCount?: number } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON error */ }
      if (parsed.error === 'tasks_completed') {
        if (confirm(`⚠ ${parsed.completedCount} task(s) are already completed. Delete anyway and erase that progress?`)) {
          try { await apiDelete(`/po/${id}?force=true`); nav('/po/list'); return }
          catch { setErr("Couldn't delete PO — check the backend connection.") }
        }
      } else {
        setErr("Couldn't delete PO — check the backend connection.")
      }
    } finally { setBusy(false) }
  }

  if (!d) return <div className="p-4 text-sm text-gray-500">Loading PO…</div>
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'
  const created = d.status === 'created'
  const canCreate = !!d.dispatchTargetDate && !!d.poExpiryDate

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">PO {d.poNumber}</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      <p className="text-xs text-gray-400">{d.clientName} · {d.lines.length} lines{created && ' · jobs created'}</p>

      {d.rush && <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-800 font-semibold">⚠ RUSH — dispatch today/tomorrow; upstream stages will clamp to today.</div>}

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">Dates (enter both — not read from the PO)</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-medium text-gray-700">Dispatch target
            <input type="date" className={`${inp} w-full`} value={dateVal(d.dispatchTargetDate)} disabled={created}
              onChange={e => saveDates({ dispatchTargetDate: e.target.value })} /></label>
          <label className="text-xs font-medium text-gray-700">PO expiry
            <input type="date" className={`${inp} w-full`} value={dateVal(d.poExpiryDate)} disabled={created}
              onChange={e => saveDates({ poExpiryDate: e.target.value })} /></label>
        </div>
        <p className="text-[10px] text-gray-400">Scheduling works backward from the dispatch target date; PO expiry drives the auto-expiry sweep.</p>
      </div>

      {d.lines.map((l, i) => (
        <div key={i} className={`bg-white rounded-lg p-3 shadow-sm border-l-4 ${l.isNewSku ? 'border-l-amber-400' : 'border-l-gray-200'}`}>
          <div className="flex justify-between items-baseline">
            <p className="text-[11px] text-gray-400 font-mono">{l.clientSku} · {l.qty} units{typeof l.unitPrice === 'number' ? ` · ₹${l.unitPrice}/unit` : ''}</p>
            {l.isNewSku && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">NEW</span>}
          </div>
          <p className="text-[10px] text-gray-400 truncate">{l.description}</p>
          <input className={`${inp} w-full mt-1`} value={l.productLabel ?? ''} disabled={created}
            onChange={e => editLine(i, { productLabel: e.target.value })} placeholder="Product label" />
          <div className="grid grid-cols-2 gap-2 mt-1">
            <input className={inp} value={l.grainVariety ?? ''} disabled={created}
              onChange={e => editLine(i, { grainVariety: e.target.value || null })} placeholder="grainVariety" />
            <input className={inp} type="number" value={l.packSizeGrams ?? ''} disabled={created}
              onChange={e => editLine(i, { packSizeGrams: Number(e.target.value) })} placeholder="pack g" />
            <input className={inp} type="number" step="0.01" value={l.unitPrice ?? ''} disabled={created}
              onChange={e => editLine(i, { unitPrice: e.target.value === '' ? null : Number(e.target.value) })} placeholder="₹ unit price" />
            <input className={inp} value={l.hsn ?? ''} disabled={created}
              onChange={e => editLine(i, { hsn: e.target.value || null })} placeholder="HSN" />
            <input className={inp} type="number" step="0.01" value={l.gstRate ?? ''} disabled={created}
              onChange={e => editLine(i, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="GST %" />
            <select className={inp} value={l.packForm} disabled={created} onChange={e => editLine(i, { packForm: e.target.value as Line['packForm'] })}>
              {FORMS.map(f => <option key={f} value={f}>{f}</option>)}
            </select>
            <select className={inp} value={l.productionMode} disabled={created} onChange={e => editLine(i, { productionMode: e.target.value as Line['productionMode'] })}>
              {MODES.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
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
      ))}

      {err && <p className="text-xs text-red-600">{err}</p>}
      {!created ? (
        <div className="space-y-2">
          <button onClick={create} disabled={busy || !canCreate}
            className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
            {busy ? 'Working…' : `Create PO + ${d.lines.length} jobs`}</button>
          {!canCreate && <p className="text-[10px] text-amber-600 text-center">Enter both dates above before creating jobs.</p>}
          <button onClick={discard} disabled={busy}
            className="w-full border border-gray-300 text-gray-600 rounded-lg py-2 text-sm font-medium disabled:opacity-50">
            Discard PO</button>
        </div>
      ) : (
        <button onClick={del} disabled={busy}
          className="w-full border border-red-300 text-red-700 rounded-lg py-2 text-sm font-medium disabled:opacity-50">
          {busy ? 'Working…' : 'Delete PO + jobs'}</button>
      )}
    </div>
  )
}
