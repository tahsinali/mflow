import { useEffect, useState } from 'react'
import { getStock, addAdjustment, type StockResponse } from './api'

const REASONS = ['found_stock', 'spillage', 'write_off', 'correction'] as const

export default function StockView() {
  const [data, setData] = useState<StockResponse | null>(null)
  const [variety, setVariety] = useState('')
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState<string>('found_stock')
  const [err, setErr] = useState<string | null>(null)

  const load = async () => setData(await getStock())
  useEffect(() => { load() }, [])

  const submit = async () => {
    setErr(null)
    const d = Number(delta)
    if (!variety || !Number.isFinite(d) || d === 0) { setErr('Pick a variety and a non-zero kg.'); return }
    try { await addAdjustment(variety, d, reason); setDelta(''); await load() }
    catch { setErr("Couldn't save — check your permissions.") }
  }

  if (!data) return <div className="p-4 text-sm text-gray-500">Loading stock…</div>
  const varieties = Object.keys(data.stock).sort()

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Intermediate-Goods Stock</h1>
        <span className="text-xs text-gray-400">horizon {data.horizonDays}d</span>
      </div>

      {varieties.length === 0 && <p className="text-sm text-gray-400">No stock yet.</p>}

      {varieties.map(v => {
        const s = data.stock[v]
        const proj = data.projection[v]
        const short = proj?.shortfallDay
        return (
          <div key={v} className={`bg-white rounded-lg p-4 shadow-sm border-l-4 ${short ? 'border-l-red-500' : 'border-l-green-500'}`}>
            <div className="flex justify-between items-baseline">
              <p className="font-semibold capitalize">{v}</p>
              {short
                ? <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">short {short}</span>
                : <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">covered</span>}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-2xl font-bold">{Math.round(s.onHand)}</span><span className="text-xs text-gray-400">kg on hand</span>
            </div>
            <p className="text-[11px] text-gray-400 mt-0.5">produced {Math.round(s.produced)} · packed {Math.round(s.consumed)} · adj {Math.round(s.adjustments)}</p>
            {proj?.points?.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {proj.points.map(p => (
                  <span key={p.day} className={`text-[11px] rounded px-2 py-0.5 border ${p.balance < 0 ? 'bg-red-50 border-red-200 text-red-600' : 'bg-gray-50 border-gray-200 text-gray-600'}`}>
                    {p.day.slice(5)} · {Math.round(p.balance)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )
      })}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust stock (physical count)</p>
        <select value={variety} onChange={e => setVariety(e.target.value)} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select variety…</option>
          {varieties.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <div className="flex gap-2">
          <input type="number" value={delta} onChange={e => setDelta(e.target.value)} placeholder="± kg" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={reason} onChange={e => setReason(e.target.value)} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {REASONS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
      </div>
    </div>
  )
}
