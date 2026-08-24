import { useEffect, useState } from 'react'
import { getStock, getFlags, resolveFlag, type StockResponse, type StockFlag } from './api'
import { getRawStock } from '../rawmaterials/api'
import type { RawMaterialStock } from '../rawmaterials/api'
import { toCsv, downloadCsv, csvStamp, kg1, kg2, CsvButton } from '../lib/csv'
import { ReconcilePanel } from './ReconcilePanel'
import type { ReconcileItem } from './reconcile'

// On-hand list for a group of lot-based materials (repack items / additives).
function MaterialList({ items }: { items: RawMaterialStock[] }) {
  if (items.length === 0) return <p className="text-sm text-ink-faint">None in stock yet.</p>
  return (
    <div className="bg-surface rounded-lg p-4 shadow-sm space-y-0.5">
      {items.map(m => (
        <div key={m._id} className="flex justify-between text-sm border-b border-line-soft last:border-0 py-1">
          <span className="capitalize">{m.name}</span>
          <span className={`tabular-nums ${m.onHand <= 0 ? 'text-bad' : 'text-ink-soft'}`}>{kg1(m.onHand)} {m.unit || 'kg'}</span>
        </div>
      ))}
    </div>
  )
}

export default function StockView() {
  const [data, setData] = useState<StockResponse | null>(null)
  const [flags, setFlags] = useState<StockFlag[]>([])
  // Purchased intermediate materials (additives + non-grain 'other'), lot-based on-hand.
  const [mats, setMats] = useState<RawMaterialStock[]>([])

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

  if (loadErr) return <div className="p-4 text-sm text-bad">{loadErr}</div>
  if (!data) return <div className="p-4 text-sm text-ink-soft">Loading stock…</div>
  const varieties = Object.keys(data.stock).sort()
  // Split purchased intermediate materials + their lots into repack items ('other') vs additives.
  const repackMats = mats.filter(m => m.category !== 'additive')
  const additiveMats = mats.filter(m => m.category === 'additive')

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-md mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Intermediate-Goods Stock</h1>
        <div className="flex items-center gap-2">
          <span className="text-xs text-ink-faint">horizon {data.horizonDays}d</span>
          <CsvButton onClick={exportCsv} disabled={varieties.length === 0} />
        </div>
      </div>

      {flags.length > 0 && (
        <div className="bg-bad-soft border border-bad rounded-lg p-3 space-y-2">
          <p className="text-sm font-semibold text-bad">Declared-empty flags ({flags.length})</p>
          {flags.map(f => (
            <div key={f._id} className="flex items-center gap-2 text-sm">
              <span className="capitalize">{f.grainVariety}</span>
              <span className="text-xs text-ink-soft">{f.declaredByName || 'packer'} declared empty · ledger ~{Math.round(f.systemOnHandKg)} kg</span>
              <button onClick={() => resolve(f._id)} className="ml-auto text-xs text-accent">Resolve</button>
            </div>
          ))}
          <p className="text-[11px] text-bad">Verify on the floor, then record an adjustment below (found → +kg, gone → write-off).</p>
        </div>
      )}

      {/* ── Section 1: Milled flour (produced) ── */}
      <h2 className="text-sm font-bold text-ink uppercase tracking-wide">Milled Flour (Produced)</h2>
      {varieties.length === 0 && <p className="text-sm text-ink-faint">No milled flour in stock yet.</p>}

      {varieties.map(v => {
        const s = data.stock[v]
        const proj = data.projection[v]
        const short = proj?.shortfallDay
        return (
          <div key={v} className={`bg-surface rounded-lg p-4 shadow-sm border-l-4 ${short ? 'border-l-bad' : 'border-l-good'}`}>
            <div className="flex justify-between items-baseline">
              <p className="font-semibold capitalize">{v}</p>
              {short
                ? <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-bad-soft text-bad">short {short}</span>
                : <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-good-soft text-good">covered</span>}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className={`text-2xl font-bold ${s.onHand < 0 ? 'text-bad' : ''}`}>{kg1(s.onHand)}</span><span className="text-xs text-ink-faint">kg on hand</span>
            </div>
            {Math.round(s.onHand - s.qcPassedOnHand) > 0 && (() => {
              // The not-drawable remainder splits into pending-QC and EXPIRED (lot-expiry). Show them
              // distinctly so expired flour isn't silently read as "still awaiting QC".
              const expired = s.expiredKg ?? 0
              const pendingQc = Math.max(0, (s.onHand - s.qcPassedOnHand) - expired)
              return (
                <p className="text-[11px] mt-0.5">
                  <span className="text-good font-medium">{kg1(s.qcPassedOnHand)} kg QC-passed</span>
                  {pendingQc > 0.05 && <span className="text-warn"> · {kg1(pendingQc)} kg pending QC</span>}
                  {expired > 0.05 && <span className="text-bad font-medium"> · {kg1(expired)} kg expired</span>}
                  <span className="text-ink-faint"> (only QC-passed is drawable for fill)</span>
                </p>
              )
            })()}
            <p className="text-[11px] text-ink-faint mt-0.5">produced {Math.round(s.produced)} · packed {Math.round(s.consumed)} · adj {Math.round(s.adjustments)}{proj && proj.minStockKg > 0 ? ` · min ${Math.round(proj.minStockKg)} kg` : ''}</p>
            {proj?.points?.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {proj.points.map(p => (
                  <span key={p.day} className={`text-[11px] rounded px-2 py-0.5 border ${p.balance < 0 ? 'bg-bad-soft border-bad text-bad' : 'bg-surface-alt border-line text-ink-soft'}`}>
                    {p.day.slice(5)} · {Math.round(p.balance)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )
      })}

      <ReconcilePanel category="flour" title="Reconcile milled flour to physical count"
        items={(data.knownVarieties ?? varieties).map((v): ReconcileItem => ({ itemId: v, label: v, unit: 'kg', bookOnHand: data.stock[v]?.onHand ?? 0 }))}
        onDone={load} />

      {/* ── Section 2: Repack items (non-additive intermediate materials) ── */}
      <hr className="border-t-2 border-line mt-2" />
      <h2 className="text-sm font-bold text-ink uppercase tracking-wide">Repack Items Stock</h2>
      <MaterialList items={repackMats} />
      <ReconcilePanel category="raw" title="Reconcile repack items to physical count"
        items={repackMats.map((m): ReconcileItem => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
        onDone={load} />

      {/* ── Section 3: Additives ── */}
      <hr className="border-t-2 border-line mt-2" />
      <h2 className="text-sm font-bold text-ink uppercase tracking-wide">Additives Stock</h2>
      <MaterialList items={additiveMats} />
      <ReconcilePanel category="raw" title="Reconcile additives to physical count"
        items={additiveMats.map((m): ReconcileItem => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
        onDone={load} />
    </div>
  )
}
