import { useEffect, useState } from 'react'
import { getStock, addAdjustment, getFlags, resolveFlag, type StockResponse, type StockFlag } from './api'
import { getRawStock, getLots, adjustLot } from '../rawmaterials/api'
import type { RawMaterialStock, GrainLot } from '../rawmaterials/api'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { toCsv, downloadCsv, csvStamp, kg2, CsvButton } from '../lib/csv'

// On-hand list for a group of lot-based materials (repack items / additives).
function MaterialList({ items }: { items: RawMaterialStock[] }) {
  if (items.length === 0) return <p className="text-sm text-gray-400">None in stock yet.</p>
  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-0.5">
      {items.map(m => (
        <div key={m._id} className="flex justify-between text-sm border-b border-gray-100 last:border-0 py-1">
          <span className="capitalize">{m.name}</span>
          <span className={`tabular-nums ${m.onHand <= 0 ? 'text-red-600' : 'text-gray-700'}`}>{Math.round(m.onHand).toLocaleString('en-IN')} {m.unit || 'kg'}</span>
        </div>
      ))}
    </div>
  )
}

// Lot-based physical-count adjustment for a group of materials (mirrors the raw-materials lot adjust).
function MaterialAdjustForm({ title, lots, onDone }: { title: string; lots: GrainLot[]; onDone: () => void }) {
  const [adj, setAdj] = useState({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [err, setErr] = useState<string | null>(null)
  const submit = async () => {
    setErr(null)
    const d = Number(adj.delta)
    if (!adj.lotId || !Number.isFinite(d) || d === 0) { setErr('Pick a lot and a non-zero ± qty.'); return }
    try { await adjustLot(adj.lotId, d, adj.reason); setAdj({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key }); onDone() }
    catch { setErr("Couldn't save — check your permissions.") }
  }
  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">{title}</p>
      {lots.length === 0 ? (
        <p className="text-xs text-gray-400">No lots to adjust — take stock in via a PO first.</p>
      ) : (
        <>
          <select value={adj.lotId} onChange={e => setAdj(a => ({ ...a, lotId: e.target.value }))} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">Select lot…</option>
            {lots.map(l => <option key={l._id} value={l.lotId}>{l.materialName} · {l.lotId} (rem {Math.round(l.remaining)}{l.status === 'exhausted' ? ', empty' : ''})</option>)}
          </select>
          <div className="flex gap-2">
            <input type="number" value={adj.delta} onChange={e => setAdj(a => ({ ...a, delta: e.target.value }))} placeholder="± qty" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            <select value={adj.reason} onChange={e => setAdj(a => ({ ...a, reason: e.target.value }))} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </div>
          {err && <p className="text-xs text-red-600">{err}</p>}
          <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
        </>
      )}
    </div>
  )
}

export default function StockView() {
  const [data, setData] = useState<StockResponse | null>(null)
  const [flags, setFlags] = useState<StockFlag[]>([])
  // Purchased intermediate materials (additives + non-grain 'other'), lot-based on-hand.
  const [mats, setMats] = useState<RawMaterialStock[]>([])
  const [matLots, setMatLots] = useState<GrainLot[]>([])
  const [variety, setVariety] = useState('')
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState<string>('found_stock')
  const [err, setErr] = useState<string | null>(null)

  const [loadErr, setLoadErr] = useState<string | null>(null)
  const load = async () => {
    setLoadErr(null)
    try { setData(await getStock()) }
    catch { setLoadErr("Couldn't load stock — check your access (Intermediate-Goods stock needs a manager or inventory role) or the connection."); return }
    try { setMats((await getRawStock('exclude=grain')).items) } catch { /* ignore */ }
    // open + exhausted: an over-drawn lot goes exhausted (possibly negative) and must stay adjustable.
    try { setMatLots((await getLots('open,exhausted', 'exclude=grain')).items) } catch { /* ignore */ }
    try { setFlags(await getFlags()) } catch { /* ignore */ }
  }
  useEffect(() => { load() }, [])

  const resolve = async (id: string) => { await resolveFlag(id); await load() }

  const submit = async () => {
    setErr(null)
    const d = Number(delta)
    if (!variety || !Number.isFinite(d) || d === 0) { setErr('Pick a variety and a non-zero kg.'); return }
    try { await addAdjustment(variety, d, reason); setDelta(''); await load() }
    catch { setErr("Couldn't save — check your permissions.") }
  }


  const exportCsv = () => {
    if (!data) return
    const rows = Object.keys(data.stock).sort().map(v => ({ v, s: data.stock[v], p: data.projection[v] }))
    const csv = toCsv(rows, [
      { header: 'Grain Variety', value: r => r.v },
      { header: 'On-hand (kg)', value: r => kg2(r.s.onHand) },
      { header: 'QC-passed on-hand (kg)', value: r => kg2(r.s.qcPassedOnHand) },
      { header: 'Shortfall Day', value: r => r.p?.shortfallDay ?? '' },
    ])
    downloadCsv(`intermediate-goods-stock-${csvStamp()}.csv`, csv)
  }

  if (loadErr) return <div className="p-4 text-sm text-red-600">{loadErr}</div>
  if (!data) return <div className="p-4 text-sm text-gray-500">Loading stock…</div>
  const varieties = Object.keys(data.stock).sort()
  // Split purchased intermediate materials + their lots into repack items ('other') vs additives.
  const repackMats = mats.filter(m => m.category !== 'additive')
  const additiveMats = mats.filter(m => m.category === 'additive')
  const catByMatId = new Map(mats.map(m => [String(m._id), m.category]))
  const repackLots = matLots.filter(l => catByMatId.get(String(l.rawMaterialId)) !== 'additive')
  const additiveLots = matLots.filter(l => catByMatId.get(String(l.rawMaterialId)) === 'additive')

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Intermediate-Goods Stock</h1>
        <div className="flex items-center gap-2">
          <span className="text-xs text-gray-400">horizon {data.horizonDays}d</span>
          <CsvButton onClick={exportCsv} disabled={varieties.length === 0} />
        </div>
      </div>

      {flags.length > 0 && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 space-y-2">
          <p className="text-sm font-semibold text-red-800">Declared-empty flags ({flags.length})</p>
          {flags.map(f => (
            <div key={f._id} className="flex items-center gap-2 text-sm">
              <span className="capitalize">{f.grainVariety}</span>
              <span className="text-xs text-gray-500">{f.declaredByName || 'packer'} declared empty · ledger ~{Math.round(f.systemOnHandKg)} kg</span>
              <button onClick={() => resolve(f._id)} className="ml-auto text-xs text-blue-600">Resolve</button>
            </div>
          ))}
          <p className="text-[11px] text-red-700">Verify on the floor, then record an adjustment below (found → +kg, gone → write-off).</p>
        </div>
      )}

      {/* ── Section 1: Milled flour (produced) ── */}
      <h2 className="text-sm font-bold text-gray-800 uppercase tracking-wide">Milled Flour (Produced)</h2>
      {varieties.length === 0 && <p className="text-sm text-gray-400">No milled flour in stock yet.</p>}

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
              <span className={`text-2xl font-bold ${s.onHand < 0 ? 'text-red-600' : ''}`}>{Math.round(s.onHand)}</span><span className="text-xs text-gray-400">kg on hand</span>
            </div>
            {Math.round(s.onHand - s.qcPassedOnHand) > 0 && (
              <p className="text-[11px] mt-0.5">
                <span className="text-green-700 font-medium">{Math.round(s.qcPassedOnHand)} kg QC-passed</span>
                <span className="text-amber-600"> · {Math.round(s.onHand - s.qcPassedOnHand)} kg pending QC</span>
                <span className="text-gray-400"> (only QC-passed is drawable for fill)</span>
              </p>
            )}
            <p className="text-[11px] text-gray-400 mt-0.5">produced {Math.round(s.produced)} · packed {Math.round(s.consumed)} · adj {Math.round(s.adjustments)}{proj && proj.minStockKg > 0 ? ` · min ${Math.round(proj.minStockKg)} kg` : ''}</p>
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
        <p className="font-semibold text-sm">Adjust Milled Flour Stock (Physical Count)</p>
        <select value={variety} onChange={e => setVariety(e.target.value)} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select variety…</option>
          {varieties.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <div className="flex gap-2">
          <input type="number" value={delta} onChange={e => setDelta(e.target.value)} placeholder="± kg" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={reason} onChange={e => setReason(e.target.value)} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
      </div>

      {/* ── Section 2: Repack items (non-additive intermediate materials) ── */}
      <hr className="border-t-2 border-gray-300 mt-2" />
      <h2 className="text-sm font-bold text-gray-800 uppercase tracking-wide">Repack Items Stock</h2>
      <MaterialList items={repackMats} />
      <MaterialAdjustForm title="Adjust Repack Items Stock (Physical Count)" lots={repackLots} onDone={load} />

      {/* ── Section 3: Additives ── */}
      <hr className="border-t-2 border-gray-300 mt-2" />
      <h2 className="text-sm font-bold text-gray-800 uppercase tracking-wide">Additives Stock</h2>
      <MaterialList items={additiveMats} />
      <MaterialAdjustForm title="Adjust Additives Stock (Physical Count)" lots={additiveLots} onDone={load} />
    </div>
  )
}
