import { useEffect, useState } from 'react'
import { getFinishedGoods, adjustFinishedGoodsLot, type FinishedGoodsLot } from './api'
import { ADJUST_REASONS } from '../lib/adjustReasons'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'

const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')

// Days until expiry; null if no expiry. Negative = already expired.
const daysToExpiry = (iso?: string | null) => {
  if (!iso) return null
  return Math.round((new Date(iso.slice(0, 10) + 'T00:00:00Z').getTime() - Date.now()) / 86_400_000)
}

export default function FinishedGoodsStockPage() {
  const [items, setItems] = useState<FinishedGoodsLot[]>([])
  const [inStock, setInStock] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [adj, setAdj] = useState({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key as string })
  const [saving, setSaving] = useState(false)

  const load = async () => {
    try { setItems((await getFinishedGoods(inStock)).items) }
    catch { setErr("Couldn't load finished-goods stock.") }
  }
  useEffect(() => { load() }, [inStock])

  const submitAdjust = async () => {
    setErr(null)
    const d = Number(adj.delta)
    if (!adj.lotId || !Number.isFinite(d) || d === 0) { setErr('Pick a lot and a non-zero ± qty.'); return }
    setSaving(true)
    try {
      await adjustFinishedGoodsLot(adj.lotId, d, adj.reason)
      setAdj({ lotId: '', delta: '', reason: ADJUST_REASONS[0].key })
      await load()
    } catch { setErr("Couldn't adjust — check your permissions.") } finally { setSaving(false) }
  }

  const totalUnits = items.reduce((s, i) => s + i.onHand, 0)
  const totalValue = items.reduce((s, i) => s + i.value, 0)

  // Group lots by product so all of a product's batch lots sit together. Key on the product label
  // (fall back to SKU) — the per-lot row still shows pack size, so mixed-size lots read fine.
  const groups = (() => {
    const by = new Map<string, { label: string; lots: FinishedGoodsLot[]; onHand: number; value: number }>()
    for (const l of items) {
      const label = l.productLabel || l.clientSku || '—'
      const g = by.get(label) ?? { label, lots: [], onHand: 0, value: 0 }
      g.lots.push(l); g.onHand += l.onHand; g.value += l.value
      by.set(label, g)
    }
    return [...by.values()].sort((a, b) => a.label.localeCompare(b.label))
  })()

  const exportLotsCsv = () => {
    const csv = toCsv(items, [
      { header: 'SKU', value: l => l.clientSku ?? '' },
      { header: 'Product', value: l => l.productLabel ?? '' },
      { header: 'Grain Variety', value: l => l.grainVariety ?? '' },
      { header: 'Pack Size (g)', value: l => l.packSizeGrams ?? '' },
      { header: 'Pack Form', value: l => l.packForm ?? '' },
      { header: 'Batch Code', value: l => l.batchCode ?? '' },
      { header: 'Produced', value: l => l.producedQty },
      { header: 'On-hand', value: l => l.onHand },
      { header: 'Dispatched', value: l => l.dispatched },
      { header: 'Expiry Date', value: l => l.expiryDate?.slice(0, 10) ?? '' },
    ])
    downloadCsv(`finished-goods-lots-${csvStamp()}.csv`, csv)
  }
  // Summary = on-hand rolled up per SKU + pack size (a SKU is a product at one pack size), across its
  // batch lots. Mirrors the same filtered set the lots export uses.
  const exportStockCsv = () => {
    const by = new Map<string, { sku: string; label: string; size: number | null; lots: number; onHand: number; produced: number; dispatched: number }>()
    for (const l of items) {
      const key = `${l.clientSku ?? ''}|${l.packSizeGrams ?? ''}`
      const g = by.get(key) ?? { sku: l.clientSku ?? '', label: l.productLabel ?? '', size: l.packSizeGrams, lots: 0, onHand: 0, produced: 0, dispatched: 0 }
      g.lots++; g.onHand += l.onHand; g.produced += l.producedQty; g.dispatched += l.dispatched
      if (!g.label && l.productLabel) g.label = l.productLabel
      by.set(key, g)
    }
    const csv = toCsv([...by.values()], [
      { header: 'SKU', value: g => g.sku },
      { header: 'Product', value: g => g.label },
      { header: 'Pack Size (g)', value: g => g.size ?? '' },
      { header: 'Lots', value: g => g.lots },
      { header: 'On-hand', value: g => g.onHand },
      { header: 'Produced', value: g => g.produced },
      { header: 'Dispatched', value: g => g.dispatched },
    ])
    downloadCsv(`finished-goods-stock-${csvStamp()}.csv`, csv)
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Finished Goods Stock</h1>
        <div className="flex items-center gap-2">
          <label className="text-xs text-gray-500 flex items-center gap-1">
            <input type="checkbox" checked={inStock} onChange={e => setInStock(e.target.checked)} /> in-stock only
          </label>
          <CsvButton onClick={exportStockCsv} label="Stock CSV" disabled={items.length === 0} />
          <CsvButton onClick={exportLotsCsv} label="Lots CSV" disabled={items.length === 0} />
        </div>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-gray-900">{items.length}</p><p className="text-[11px] text-gray-400">lots</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-gray-400">units on hand</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{inr(totalValue)}</p><p className="text-[11px] text-gray-400">value @ sell</p></div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-4">
        <p className="text-xs font-medium text-gray-500">Lots by product</p>
        {items.length === 0 && <p className="text-sm text-gray-400">No finished-goods lots.</p>}
        {groups.map(g => (
          <div key={g.label}>
            <div className="flex justify-between items-baseline pb-1 border-b border-gray-200">
              <p className="text-sm font-semibold text-gray-900 truncate">{g.label}</p>
              <p className="text-[11px] text-gray-400 shrink-0 ml-2">
                {g.lots.length} lot{g.lots.length === 1 ? '' : 's'} · <span className="font-semibold text-gray-600">{g.onHand.toLocaleString('en-IN')}</span> on hand · {inr(g.value)}
              </p>
            </div>
            {g.lots.map(l => {
              const dte = daysToExpiry(l.expiryDate)
              const expCls = dte == null ? 'text-gray-400' : dte < 0 ? 'text-red-600 font-semibold' : dte <= 30 ? 'text-amber-600' : 'text-gray-400'
              return (
                <div key={l._id} className="flex justify-between items-center py-2 border-t border-gray-100 first:border-t-0">
                  <div className="min-w-0">
                    <p className="text-sm text-gray-700">
                      {l.batchCode ? `batch ${l.batchCode}` : 'lot'}
                      {l.packSizeGrams ? <span className="text-xs text-gray-400"> · {l.packSizeGrams}g</span> : null}
                    </p>
                    <p className="text-[11px] text-gray-400">
                      produced {l.producedQty} · dispatched {l.dispatched}
                      {l.expiryDate ? <span className={expCls}> · exp {dateVal(l.expiryDate)}{dte != null && dte < 0 ? ' (EXPIRED)' : ''}</span> : ''}
                    </p>
                  </div>
                  <div className="text-right shrink-0 ml-2">
                    <p className={`text-lg font-bold leading-none ${l.onHand < 0 ? 'text-red-600' : ''}`}>{l.onHand}</p>
                    <p className="text-[11px] text-gray-400">{inr(l.value)}</p>
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Adjust finished-goods stock</p>
        <select value={adj.lotId} onChange={e => setAdj(a => ({ ...a, lotId: e.target.value }))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select lot…</option>
          {items.filter(i => i.onHand > 0).map(l => (
            <option key={l._id} value={l._id}>{l.productLabel || l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''} (on-hand {l.onHand})</option>
          ))}
        </select>
        <div className="flex gap-2">
          <input type="number" value={adj.delta} onChange={e => setAdj(a => ({ ...a, delta: e.target.value }))}
            placeholder="± units" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          <select value={adj.reason} onChange={e => setAdj(a => ({ ...a, reason: e.target.value }))}
            className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
            {ADJUST_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          </select>
        </div>
        <button onClick={submitAdjust} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Record adjustment'}</button>
      </div>
    </div>
  )
}
