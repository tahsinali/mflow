import { useEffect, useState } from 'react'
import { getAllAlerts, type StockAlert, type MaterialAlert, type CoverageShortRow } from './api'
import { packCatLabel } from '../lib/packingCategory'

// Dedicated all-stock alerts view (open to every role). Sections: milled flour to produce, then each
// purchased-material type to reorder. Polls in-app like the floor banner.
const statusPill = (s: string) =>
  s === 'out' ? 'bg-red-100 text-red-700 font-bold' : s === 'red' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
const statusLabel = (s: string) => s === 'out' ? 'out' : s === 'red' ? 'low' : 'getting low'

function MaterialSection({ title, items, showCat }: { title: string; items: MaterialAlert[]; showCat?: boolean }) {
  if (items.length === 0) return null
  return (
    <section className="bg-white rounded-lg shadow-sm">
      <p className="text-xs font-bold text-gray-700 uppercase tracking-wide px-4 pt-3 pb-1">{title} ({items.length})</p>
      <div className="divide-y divide-gray-100">
        {items.map((m, i) => (
          <div key={`${m.name}-${i}`} className="flex items-center justify-between px-4 py-2.5">
            <span className="text-sm text-gray-800">
              <span className="capitalize">{m.name}</span>
              {showCat && m.category && <span className="text-gray-400"> — {packCatLabel(m.category)}</span>}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs tabular-nums text-gray-500">{m.status === 'out' ? '0' : Math.round(m.onHand)} {m.unit || ''}</span>
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${statusPill(m.status)}`}>{statusLabel(m.status)}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

const num = (n: number) => Math.round(n).toLocaleString()

// Materials that can't fill firm open-order demand from stock — the "you don't have enough to fulfil
// this order" warning, shown regardless of threshold status.
function CoverageSection({ items }: { items: CoverageShortRow[] }) {
  if (items.length === 0) return null
  return (
    <section className="bg-white rounded-lg shadow-sm border border-red-200">
      <p className="text-xs font-bold text-red-700 uppercase tracking-wide px-4 pt-3 pb-1">Can't Fulfil Open Orders ({items.length})</p>
      <div className="divide-y divide-gray-100">
        {items.map(m => {
          const unit = m.category === 'packing' ? 'units' : 'kg'
          return (
            <div key={m.inputId} className="px-4 py-2.5">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-800"><span className="capitalize">{m.name}</span>
                  {m.typeLabel && <span className="text-gray-400"> — {m.typeLabel}</span>}
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700 shrink-0">short {num(m.shortfall)} {unit}</span>
              </div>
              <div className="text-xs text-gray-500 mt-0.5">
                {num(m.onHand)} on hand · needs {num(m.committed)}
                {m.shortedPos.length > 0 && <> · {m.shortedPos.join(', ')}</>}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

export default function StockAlertsPage() {
  const [flour, setFlour] = useState<StockAlert[]>([])
  const [raw, setRaw] = useState<MaterialAlert[]>([])
  const [packing, setPacking] = useState<MaterialAlert[]>([])
  const [coverageShort, setCoverageShort] = useState<CoverageShortRow[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const a = await getAllAlerts()
        if (!active) return
        setFlour(a.flour ?? []); setRaw(a.rawMaterials ?? []); setPacking(a.packingMaterials ?? []); setCoverageShort(a.coverageShort ?? []); setErr(null)
      } catch { if (active) setErr("Couldn't load stock alerts.") }
      finally { if (active) setLoading(false) }
    }
    load()
    const id = setInterval(load, 60_000)
    return () => { active = false; clearInterval(id) }
  }, [])

  const grain = raw.filter(m => m.category === 'grain')
  const repack = raw.filter(m => m.category === 'other')
  const additive = raw.filter(m => m.category === 'additive')
  const total = flour.length + raw.length + packing.length + coverageShort.length

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Stock Alerts</h1>
      <p className="text-xs text-gray-400">Everything running low across the plant. Milled flour to produce, and purchased materials to reorder.</p>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {loading && <p className="text-sm text-gray-400">Loading…</p>}

      {!loading && total === 0 && !err && (
        <div className="bg-white rounded-lg shadow-sm px-4 py-8 text-center">
          <p className="text-sm text-gray-500">✓ All stock is above its threshold.</p>
        </div>
      )}

      {/* Firm orders that stock can't fill → the "not enough to fulfil this order" warning. */}
      <CoverageSection items={coverageShort} />

      {/* Milled flour projected short → produce more. */}
      {flour.length > 0 && (
        <section className="bg-white rounded-lg shadow-sm">
          <p className="text-xs font-bold text-gray-700 uppercase tracking-wide px-4 pt-3 pb-1">Milled Flour — Produce More ({flour.length})</p>
          <div className="divide-y divide-gray-100">
            {flour.map(f => (
              <div key={f.grainVariety} className="flex items-center justify-between px-4 py-2.5">
                <span className="text-sm capitalize text-gray-800">{f.grainVariety}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-xs tabular-nums text-gray-500">{Math.round(f.onHand)} kg on hand</span>
                  {f.shortfallDay && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">short {f.shortfallDay.slice(5)}</span>}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <MaterialSection title="Raw Materials — Reorder" items={grain} />
      <MaterialSection title="Repack Items — Reorder" items={repack} />
      <MaterialSection title="Additives — Reorder" items={additive} />
      <MaterialSection title="Packing Materials — Reorder" items={packing} showCat />
    </div>
  )
}
