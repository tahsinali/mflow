import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import PsdSpecEditor from './PsdSpecEditor'
import LotSizeEditor from './LotSizeEditor'
import type { PsdSpec } from '../tasks/fields/psdFields'

interface Cfg { _id: string; productKey: string; kgPerDrum: number; minStockKg?: number; updatedBy: string; psdSpec?: PsdSpec; lotSizeDrums?: number; needsReview?: boolean }
interface Audit { _id: string; param?: string; oldValue: unknown; newValue: unknown; changedBy: string; createdAt: string }

export default function ProductConfigPage() {
  const [configs, setConfigs] = useState<Cfg[]>([])
  const [productKey, setProductKey] = useState('')
  const [kg, setKg] = useState<number | ''>('')
  const [min, setMin] = useState<number | ''>('')
  const [pending, setPending] = useState<{ key: string; kgPerDrum: number; minStockKg: number } | null>(null)
  const [audit, setAudit] = useState<Audit[]>([])

  const load = async () => setConfigs(await apiGet<Cfg[]>('/product-config'))
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!pending) return
    await apiPost(`/product-config/${pending.key}`, { kgPerDrum: pending.kgPerDrum, minStockKg: pending.minStockKg })
    setPending(null); setProductKey(''); setKg(''); setMin(''); load()
  }
  const showAudit = async (key: string) => setAudit(await apiGet<Audit[]>(`/product-config/${key}/audit`))

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Intermediate Goods Config — Kg per drum</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <input value={productKey} onChange={e => setProductKey(e.target.value)} placeholder="Intermediate goods (e.g. ragi)"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <input type="number" value={kg} onChange={e => setKg(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="kg per full drum" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <input type="number" min={0} value={min} onChange={e => setMin(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="min stock (kg) — safety floor for shortfall alerts" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={() => productKey && kg !== '' && setPending({ key: productKey, kgPerDrum: Number(kg), minStockKg: min === '' ? 0 : Number(min) })}
          className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">Save change</button>
        {pending && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm">
            <p className="text-amber-800">Set {pending.key} → {pending.kgPerDrum} kg/drum, min {pending.minStockKg} kg? Affects future drum→kg calcs and stock alerts.</p>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <button onClick={save} className="bg-amber-600 text-white rounded-lg py-2 text-sm">Yes, change it</button>
              <button onClick={() => setPending(null)} className="border rounded-lg py-2 text-sm">Cancel</button>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm">
        <p className="text-xs font-medium text-gray-500 mb-2">Configured products</p>
        {configs.map(c => (
          <div key={c._id} className="py-2 text-sm border-t first:border-t-0">
            <div className="flex justify-between items-center">
              <span>
                {c.productKey} · <b>{c.kgPerDrum} kg/drum</b> · min {c.minStockKg ?? 0} kg
                {c.needsReview && (
                  <span className="ml-2 inline-block rounded bg-amber-100 text-amber-800 text-[10px] font-medium px-1.5 py-0.5 align-middle">
                    Needs review
                  </span>
                )}
              </span>
              <button onClick={() => showAudit(c.productKey)} className="text-xs text-blue-600">history</button>
            </div>
            {c.psdSpec && <div><PsdSpecEditor productKey={c.productKey} spec={c.psdSpec} onSaved={load} /></div>}
            {typeof c.lotSizeDrums === 'number' && <div className="mt-1"><LotSizeEditor productKey={c.productKey} value={c.lotSizeDrums} onSaved={load} /></div>}
          </div>
        ))}
        {configs.length === 0 && <p className="text-sm text-gray-400">None yet.</p>}
      </div>

      {audit.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-500 mb-2">Change history</p>
          <ul className="text-xs text-gray-500 space-y-1">
            {audit.map(a => (
              <li key={a._id}>
                {a.param === 'psdSpec' ? 'PSD ranges updated' : a.param === 'lotSizeDrums' ? `Lot size → ${String(a.newValue)} drums` : `${String(a.newValue)} kg/drum`} · by {a.changedBy} · {new Date(a.createdAt).toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
