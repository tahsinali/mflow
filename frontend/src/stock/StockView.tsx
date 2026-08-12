import { useEffect, useState } from 'react'
import { getStock, addAdjustment, getFlags, resolveFlag, reconcilePreview, reconcileCommit, type StockResponse, type StockFlag, type ReconcilePlan } from './api'
import { getRawStock, adjustMaterial } from '../rawmaterials/api'
import type { RawMaterialStock } from '../rawmaterials/api'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { toCsv, downloadCsv, csvStamp, kg1, kg2, CsvButton } from '../lib/csv'

// On-hand list for a group of lot-based materials (repack items / additives).
function MaterialList({ items }: { items: RawMaterialStock[] }) {
  if (items.length === 0) return <p className="text-sm text-gray-400">None in stock yet.</p>
  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-0.5">
      {items.map(m => (
        <div key={m._id} className="flex justify-between text-sm border-b border-gray-100 last:border-0 py-1">
          <span className="capitalize">{m.name}</span>
          <span className={`tabular-nums ${m.onHand <= 0 ? 'text-red-600' : 'text-gray-700'}`}>{kg1(m.onHand)} {m.unit || 'kg'}</span>
        </div>
      ))}
    </div>
  )
}

// Item-level physical-count adjustment for a group of materials. Adjusts the MATERIAL (not a lot), so
// it works even for an item with no lot / zero stock — the backend seeds a per-material adjustment lot.
function MaterialAdjustForm({ title, materials, onDone }: { title: string; materials: RawMaterialStock[]; onDone: () => void }) {
  const [adj, setAdj] = useState({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const submit = async () => {
    setErr(null); setOk(null)
    const d = Number(adj.delta)
    if (!adj.materialId || !Number.isFinite(d) || d === 0) { setErr('Pick an item and a non-zero ± qty.'); return }
    const name = materials.find(m => m._id === adj.materialId)?.name ?? 'item'
    try {
      await adjustMaterial(adj.materialId, d, adj.reason)
      setOk(`Recorded ${d > 0 ? '+' : ''}${kg1(d)} to ${name}.`)
      setAdj({ materialId: '', delta: '', reason: ADJUST_REASONS[0].key }); onDone()
    }
    catch { setErr("Couldn't save — check your permissions.") }
  }
  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">{title}</p>
      {materials.length === 0 ? (
        <p className="text-xs text-gray-400">No items defined yet.</p>
      ) : (
        <>
          <select value={adj.materialId} onChange={e => setAdj(a => ({ ...a, materialId: e.target.value }))} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">Select item…</option>
            {materials.map(m => <option key={m._id} value={m._id}>{m.name} (on hand {kg1(m.onHand)}{m.unit ? ` ${m.unit}` : ''})</option>)}
          </select>
          <div className="flex gap-2">
            <input type="number" value={adj.delta} onChange={e => { setAdj(a => ({ ...a, delta: e.target.value })); setOk(null) }} placeholder="± qty" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            <select value={adj.reason} onChange={e => setAdj(a => ({ ...a, reason: e.target.value }))} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
              {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </div>
          {err && <p className="text-xs text-red-600">{err}</p>}
          {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
          <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
        </>
      )}
    </div>
  )
}

// Manager write-down to a physical count: preview the plan (oldest lots first), then a separate
// explicit Commit applies it. Nothing writes until Commit is clicked.
function ReconcilePanel({ varieties, onDone }: { varieties: string[]; onDone: () => void }) {
  const [variety, setVariety] = useState('')
  const [physical, setPhysical] = useState('')
  const [plan, setPlan] = useState<ReconcilePlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)

  const preview = async () => {
    setErr(null); setOk(null); setPlan(null)
    const kg = Number(physical)
    if (!variety || !Number.isFinite(kg) || kg < 0) { setErr('Pick a variety and a physical count (kg ≥ 0).'); return }
    try { setPlan(await reconcilePreview(variety, kg)) }
    catch { setErr("Couldn't preview — check your permissions.") }
  }
  const commit = async () => {
    if (!plan || busy) return
    setErr(null); setBusy(true)
    try {
      await reconcileCommit(plan.variety, plan.physicalKg)
      setOk(`Wrote down ${kg1(plan.gap)} kg of ${plan.variety}. On-hand is now ${kg1(plan.resultingOnHand)} kg.`)
      setPlan(null); setPhysical(''); onDone()
    }
    catch { setErr("Couldn't commit — check your permissions.") }
    finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">Reconcile to physical count</p>
      <p className="text-xs text-gray-500">Count the flour in storage, enter it, and write the book down against the oldest lots. Never touches fresh stock.</p>
      <div className="flex gap-2">
        <select value={variety} onChange={e => { setVariety(e.target.value); setPlan(null) }} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select variety…</option>
          {varieties.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <input type="number" value={physical} onChange={e => { setPhysical(e.target.value); setPlan(null) }} placeholder="physical kg" className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={preview} className="bg-gray-200 rounded-lg px-3 py-2 text-sm font-semibold">Preview</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
      {plan && (
        <div className="border border-gray-200 rounded-lg p-3 text-sm space-y-1">
          <div className="flex justify-between"><span>Book on-hand</span><span className="tabular-nums">{kg1(plan.onHand)} kg</span></div>
          <div className="flex justify-between"><span>Physical count</span><span className="tabular-nums">{kg1(plan.physicalKg)} kg</span></div>
          {plan.gap > 0 ? (
            <>
              <p className="text-xs text-gray-500 pt-1">Writing off {kg1(plan.gap)} kg from {plan.writeOffs.length} lot(s), oldest first:</p>
              {plan.writeOffs.map(w => (
                <div key={w.subLotId} className="flex justify-between text-xs text-gray-600">
                  <span>Lot …{w.subLotId.slice(-6)}{w.expired ? ' (expired)' : ''}</span>
                  <span className="tabular-nums">−{kg1(w.kg)} kg</span>
                </div>
              ))}
              {plan.residual > 0 && <p className="text-xs text-amber-600">{kg1(plan.residual)} kg couldn't be tied to a lot (adjust manually).</p>}
              <div className="flex justify-between font-semibold pt-1"><span>Resulting on-hand</span><span className="tabular-nums">{kg1(plan.resultingOnHand)} kg</span></div>
              <button onClick={commit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold mt-1 disabled:opacity-50">{busy ? 'Committing…' : 'Commit write-down'}</button>
            </>
          ) : (
            <p className="text-xs text-gray-500 pt-1">Physical count is at/above book ({kg1(plan.shortfall)} kg higher). Nothing to write off — add stock via a manual adjustment if needed.</p>
          )}
        </div>
      )}
    </div>
  )
}

export default function StockView() {
  const [data, setData] = useState<StockResponse | null>(null)
  const [flags, setFlags] = useState<StockFlag[]>([])
  // Purchased intermediate materials (additives + non-grain 'other'), lot-based on-hand.
  const [mats, setMats] = useState<RawMaterialStock[]>([])
  const [variety, setVariety] = useState('')
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState<string>('found_stock')
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)

  const [loadErr, setLoadErr] = useState<string | null>(null)
  const load = async () => {
    setLoadErr(null)
    try { setData(await getStock()) }
    catch { setLoadErr("Couldn't load stock — check your access (Intermediate-Goods stock needs a manager or inventory role) or the connection."); return }
    try { setMats((await getRawStock('exclude=grain')).items) } catch { /* ignore */ }
    try { setFlags(await getFlags()) } catch { /* ignore */ }
  }
  useEffect(() => { load() }, [])

  const resolve = async (id: string) => { await resolveFlag(id); await load() }

  const submit = async () => {
    setErr(null); setOk(null)
    const d = Number(delta)
    if (!variety || !Number.isFinite(d) || d === 0) { setErr('Pick a variety and a non-zero kg.'); return }
    try {
      await addAdjustment(variety, d, reason)
      setOk(`Recorded ${d > 0 ? '+' : ''}${kg1(d)} kg to ${variety} — new on-hand shown above.`)
      setDelta(''); await load()
    }
    catch { setErr("Couldn't save — check your permissions.") }
  }


  const exportCsv = () => {
    if (!data) return
    const rows = Object.keys(data.stock).sort().map(v => ({ v, s: data.stock[v], p: data.projection[v] }))
    const csv = toCsv(rows, [
      { header: 'Grain Variety', value: r => r.v },
      { header: 'On-hand (kg)', value: r => kg2(r.s.onHand) },
      { header: 'QC-passed on-hand (kg)', value: r => kg2(r.s.qcPassedOnHand) },
      { header: 'Expired (kg)', value: r => kg2(r.s.expiredKg ?? 0) },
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
              <span className={`text-2xl font-bold ${s.onHand < 0 ? 'text-red-600' : ''}`}>{kg1(s.onHand)}</span><span className="text-xs text-gray-400">kg on hand</span>
            </div>
            {Math.round(s.onHand - s.qcPassedOnHand) > 0 && (() => {
              // The not-drawable remainder splits into pending-QC and EXPIRED (lot-expiry). Show them
              // distinctly so expired flour isn't silently read as "still awaiting QC".
              const expired = s.expiredKg ?? 0
              const pendingQc = Math.max(0, (s.onHand - s.qcPassedOnHand) - expired)
              return (
                <p className="text-[11px] mt-0.5">
                  <span className="text-green-700 font-medium">{kg1(s.qcPassedOnHand)} kg QC-passed</span>
                  {pendingQc > 0.05 && <span className="text-amber-600"> · {kg1(pendingQc)} kg pending QC</span>}
                  {expired > 0.05 && <span className="text-red-600 font-medium"> · {kg1(expired)} kg expired</span>}
                  <span className="text-gray-400"> (only QC-passed is drawable for fill)</span>
                </p>
              )
            })()}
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
        <input
          list="known-varieties"
          value={variety}
          onChange={e => setVariety(e.target.value)}
          placeholder="Pick or type a variety…"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
        <datalist id="known-varieties">
          {(data.knownVarieties ?? varieties).map(v => <option key={v} value={v} />)}
        </datalist>
        <p className="text-[11px] text-gray-400">Any variety can be adjusted — including ones with no stock yet (they'll appear once adjusted).</p>
        <div className="flex gap-2">
          <input type="number" value={delta} onChange={e => { setDelta(e.target.value); setOk(null) }} placeholder="± kg" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={reason} onChange={e => setReason(e.target.value)} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
        <button onClick={submit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold">Record adjustment</button>
      </div>

      <ReconcilePanel varieties={data.knownVarieties ?? varieties} onDone={load} />

      {/* ── Section 2: Repack items (non-additive intermediate materials) ── */}
      <hr className="border-t-2 border-gray-300 mt-2" />
      <h2 className="text-sm font-bold text-gray-800 uppercase tracking-wide">Repack Items Stock</h2>
      <MaterialList items={repackMats} />
      <MaterialAdjustForm title="Adjust Repack Items Stock (Physical Count)" materials={repackMats} onDone={load} />

      {/* ── Section 3: Additives ── */}
      <hr className="border-t-2 border-gray-300 mt-2" />
      <h2 className="text-sm font-bold text-gray-800 uppercase tracking-wide">Additives Stock</h2>
      <MaterialList items={additiveMats} />
      <MaterialAdjustForm title="Adjust Additives Stock (Physical Count)" materials={additiveMats} onDone={load} />
    </div>
  )
}
