import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDelete } from '../api/client'

interface Mapping {
  _id: string
  clientName?: string
  clientGstin: string
  clientSku: string
  grainVariety: string | null
  productLabel: string
  shortLabel?: string
  packSizeGrams?: number
  packForm: 'pouch' | 'jar' | 'carton'
  productionMode: 'in_house' | 'outsourced' | 'repack'
  nlc?: number | null
  mrp?: number | null
  sellingPrice?: number | null
  gstRate?: number | null
  status: 'pending' | 'confirmed'
  active?: boolean
}

const MODES = ['in_house', 'outsourced', 'repack'] as const
const FORMS = ['pouch', 'jar', 'carton'] as const
const PRICE_LABEL = { nlc: 'NLC', mrp: 'MRP', sellingPrice: 'Selling' } as const

export default function SkuCatalogPage() {
  const nav = useNavigate()
  const [items, setItems] = useState<Mapping[]>([])
  const [draft, setDraft] = useState<Record<string, Partial<Mapping>>>({})
  const [busy, setBusy] = useState<{ id: string; action: 'save' | 'confirm' | 'delete' | 'reactivate' } | null>(null)
  const [savedId, setSavedId] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [deactivatedRefs, setDeactivatedRefs] = useState<Record<string, { jobs: number; fgLots: number; boms: number }>>({})
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [reactivateError, setReactivateError] = useState<string | null>(null)

  const load = async () => { setItems(await apiGet<Mapping[]>('/sku-catalog?includeInactive=1')); setDraft({}) }
  useEffect(() => { load() }, [])

  const field = (m: Mapping) => ({ ...m, ...draft[m._id] })
  const edit = (id: string, patch: Partial<Mapping>) => setDraft(d => ({ ...d, [id]: { ...d[id], ...patch } }))

  const save = async (m: Mapping) => {
    const d = draft[m._id]; if (!d) return
    setBusy({ id: m._id, action: 'save' }); setSavedId(null); setErr(null)
    try {
      await apiPatch(`/sku-catalog/${m._id}`, d); await load()
      setSavedId(m._id)
    } catch {
      setErr(`Couldn't save ${m.clientSku} — check the backend connection.`)
    } finally {
      setBusy(null)
    }
  }
  const confirm = async (m: Mapping) => {
    setBusy({ id: m._id, action: 'confirm' }); setSavedId(null); setErr(null)
    try {
      if (draft[m._id]) await apiPatch(`/sku-catalog/${m._id}`, draft[m._id])
      await apiPost(`/sku-catalog/${m._id}/confirm`); await load()
    } catch {
      setErr(`Couldn't confirm ${m.clientSku} — check the backend connection.`)
    } finally {
      setBusy(null)
    }
  }

  const deleteSku = async (m: Mapping) => {
    if (!window.confirm(`Delete "${m.clientSku}"? If it's referenced by existing data it will be deactivated (hidden but kept for records) instead.`)) return
    setDeleteError(null)
    setBusy({ id: m._id, action: 'delete' })
    try {
      const res = await apiDelete<{ deleted?: boolean; deactivated?: boolean; refs?: { jobs: number; fgLots: number; boms: number } }>(`/sku-catalog/${m._id}`)
      if (res.deactivated && res.refs) {
        setDeactivatedRefs(prev => ({ ...prev, [m._id]: res.refs! }))
      }
      if (res.deleted || res.deactivated) {
        await load()
        if (res.deleted) window.alert(`"${m.clientSku}" deleted.`)
      }
    } catch {
      setDeleteError(`Failed to delete "${m.clientSku}". Check your permissions or try again.`)
    } finally {
      setBusy(null)
    }
  }

  const reactivateSku = async (m: Mapping) => {
    setReactivateError(null)
    setBusy({ id: m._id, action: 'reactivate' })
    try {
      await apiPost(`/sku-catalog/${m._id}/reactivate`, {})
      await load()
    } catch {
      setReactivateError(`Failed to reactivate "${m.clientSku}". Check your permissions or try again.`)
    } finally {
      setBusy(null)
    }
  }

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'
  const pending = items.filter(i => i.status === 'pending' && i.active !== false)
  const confirmed = items.filter(i => i.status === 'confirmed' && i.active !== false)
  const inactive = items.filter(i => i.active === false)

  const card = (m: Mapping, isInactive = false) => {
    const v = field(m)
    return (
      <div key={m._id} className={`bg-white rounded-lg p-3 shadow-sm border-l-4 ${isInactive ? 'border-l-gray-300 opacity-60' : m.status === 'pending' ? 'border-l-amber-400' : 'border-l-green-500'}`}>
        <div className="flex justify-between items-baseline">
          <p className="text-xs text-gray-400">{m.clientName || m.clientGstin} · <span className="font-mono">{m.clientSku}</span></p>
          {isInactive
            ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-500">inactive</span>
            : m.status === 'pending'
            ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">NEW — confirm</span>
            : <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-100 text-green-700">confirmed</span>}
        </div>

        {/* Deactivated banner */}
        {isInactive && (
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            {deactivatedRefs[m._id] ? (
              <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                Deactivated — {deactivatedRefs[m._id].jobs} jobs · {deactivatedRefs[m._id].fgLots} finished-goods lots · {deactivatedRefs[m._id].boms} BOMs
              </span>
            ) : (
              <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                Deactivated — referenced by existing data
              </span>
            )}
            <button
              onClick={() => reactivateSku(m)}
              disabled={busy?.id === m._id}
              className="text-xs text-blue-600 font-medium disabled:opacity-40"
            >
              {busy?.id === m._id && busy.action === 'reactivate' ? 'Reactivating…' : 'Reactivate'}
            </button>
          </div>
        )}

        {!isInactive && (
          <>
            <input className={`${inp} w-full mt-2`} value={v.productLabel ?? ''} onChange={e => edit(m._id, { productLabel: e.target.value })} placeholder="Product label" />
            <input className={`${inp} w-full mt-2`} value={v.shortLabel ?? ''} onChange={e => edit(m._id, { shortLabel: e.target.value })} placeholder="Short label for task cards (e.g. Sharb 1kg)" />
            <div className="grid grid-cols-2 gap-2 mt-2">
              <input className={inp} value={v.grainVariety ?? ''} onChange={e => edit(m._id, { grainVariety: e.target.value || null })} placeholder="grainVariety (blank = non-milled)" />
              <input className={inp} type="number" value={v.packSizeGrams ?? ''} onChange={e => edit(m._id, { packSizeGrams: Number(e.target.value) })} placeholder="pack size (g)" />
              <select className={inp} value={v.packForm} onChange={e => edit(m._id, { packForm: e.target.value as Mapping['packForm'] })}>
                {FORMS.map(f => <option key={f} value={f}>{f}</option>)}
              </select>
              <select className={inp} value={v.productionMode} onChange={e => edit(m._id, { productionMode: e.target.value as Mapping['productionMode'] })}>
                {MODES.map(md => <option key={md} value={md}>{md}</option>)}
              </select>
            </div>
            <p className="text-[10px] uppercase tracking-wide text-gray-400 mt-3">Prices (₹/unit, GST-exclusive)</p>
            <div className="grid grid-cols-4 gap-2 mt-1">
              {(['nlc', 'sellingPrice', 'mrp'] as const).map(k => (
                <label key={k} className="flex flex-col">
                  <span className="text-[10px] text-gray-500 mb-0.5">{PRICE_LABEL[k]}</span>
                  <input className={inp} type="number" min="0" value={v[k] ?? ''}
                    onChange={e => edit(m._id, { [k]: e.target.value === '' ? null : Number(e.target.value) })} placeholder="—" />
                </label>
              ))}
              <label className="flex flex-col">
                <span className="text-[10px] text-gray-500 mb-0.5">GST %</span>
                <input className={inp} type="number" min="0" max="100" value={v.gstRate ?? ''}
                  onChange={e => edit(m._id, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="5" />
              </label>
            </div>
            <div className="flex gap-2 mt-3 items-center">
              <button onClick={() => save(m)} disabled={!draft[m._id] || busy?.id === m._id} className="text-xs text-blue-600 disabled:opacity-40">
                {busy?.id === m._id && busy.action === 'save' ? 'Saving…' : 'Save'}</button>
              {savedId === m._id && !busy && <span className="text-xs text-green-600">✓ Saved</span>}
              <button
                onClick={() => deleteSku(m)}
                disabled={busy?.id === m._id}
                className="text-xs text-red-500 disabled:opacity-40"
              >
                {busy?.id === m._id && busy.action === 'delete' ? 'Deleting…' : 'Delete'}
              </button>
              {m.status === 'pending' && (
                <button onClick={() => confirm(m)} disabled={busy?.id === m._id}
                  className="ml-auto text-xs font-semibold text-white bg-green-600 rounded px-3 py-1 disabled:opacity-50">
                  {busy?.id === m._id && busy.action === 'confirm' ? 'Confirming…' : 'Confirm'}</button>
              )}
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">SKU Catalog</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {deleteError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{deleteError}</div>
      )}
      {reactivateError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{reactivateError}</div>
      )}
      {items.length === 0 && <p className="text-sm text-gray-400">No SKU mappings yet — they appear as POs are ingested.</p>}
      {pending.length > 0 && <p className="text-xs font-medium text-amber-700 uppercase tracking-wide">Needs confirmation ({pending.length})</p>}
      {pending.map(m => card(m))}
      {confirmed.length > 0 && <p className="text-xs font-medium text-gray-400 uppercase tracking-wide pt-2">Confirmed ({confirmed.length})</p>}
      {confirmed.map(m => card(m))}
      {inactive.length > 0 && <p className="text-xs font-medium text-gray-400 uppercase tracking-wide pt-2">Inactive ({inactive.length})</p>}
      {inactive.map(m => card(m, true))}
    </div>
  )
}
