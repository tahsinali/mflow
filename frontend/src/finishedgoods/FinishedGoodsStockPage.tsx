import { useEffect, useState } from 'react'
import { getFinishedGoods, type FinishedGoodsLot } from './api'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'
import { ReconcilePanel } from '../stock/ReconcilePanel'
import type { ReconcileItem } from '../stock/reconcile'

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

  const load = async () => {
    try { setItems((await getFinishedGoods(inStock)).items) }
    catch { setErr("Couldn't load finished-goods stock.") }
  }
  useEffect(() => { load() }, [inStock])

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
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Finished Goods Stock</h1>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-soft flex items-center gap-1">
            <input type="checkbox" checked={inStock} onChange={e => setInStock(e.target.checked)} /> in-stock only
          </label>
          <CsvButton onClick={exportStockCsv} label="Stock CSV" disabled={items.length === 0} />
          <CsvButton onClick={exportLotsCsv} label="Lots CSV" disabled={items.length === 0} />
        </div>
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}

      <div className="bg-surface rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-ink">{items.length}</p><p className="text-[11px] text-ink-faint">lots</p></div>
        <div><p className="text-lg font-semibold text-ink">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">units on hand</p></div>
        <div><p className="text-lg font-semibold text-ink">{inr(totalValue)}</p><p className="text-[11px] text-ink-faint">value @ sell</p></div>
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-4">
        <p className="text-xs font-medium text-ink-soft">Lots by product</p>
        {items.length === 0 && <p className="text-sm text-ink-faint">No finished-goods lots.</p>}
        {groups.map(g => (
          <div key={g.label}>
            <div className="flex justify-between items-baseline pb-1 border-b border-line">
              <p className="text-sm font-semibold text-ink truncate">{g.label}</p>
              <p className="text-[11px] text-ink-faint shrink-0 ml-2">
                {g.lots.length} lot{g.lots.length === 1 ? '' : 's'} · <span className="font-semibold text-ink-soft">{g.onHand.toLocaleString('en-IN')}</span> on hand · {inr(g.value)}
              </p>
            </div>
            {g.lots.map(l => {
              const dte = daysToExpiry(l.expiryDate)
              const expCls = dte == null ? 'text-ink-faint' : dte < 0 ? 'text-bad font-semibold' : dte <= 30 ? 'text-warn' : 'text-ink-faint'
              return (
                <div key={l._id} className="flex justify-between items-center py-2 border-t border-line-soft first:border-t-0">
                  <div className="min-w-0">
                    <p className="text-sm text-ink-soft">
                      {l.batchCode ? `batch ${l.batchCode}` : 'lot'}
                      {l.packSizeGrams ? <span className="text-xs text-ink-faint"> · {l.packSizeGrams}g</span> : null}
                    </p>
                    <p className="text-[11px] text-ink-faint">
                      produced {l.producedQty} · dispatched {l.dispatched}
                      {l.expiryDate ? <span className={expCls}> · exp {dateVal(l.expiryDate)}{dte != null && dte < 0 ? ' (EXPIRED)' : ''}</span> : ''}
                    </p>
                  </div>
                  <div className="text-right shrink-0 ml-2">
                    <p className={`text-lg font-bold leading-none ${l.onHand < 0 ? 'text-bad' : ''}`}>{l.onHand}</p>
                    <p className="text-[11px] text-ink-faint">{inr(l.value)}</p>
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>

      <ReconcilePanel category="finished_goods" title="Reconcile finished goods to physical count"
        items={items.filter(i => i.onHand > 0).map((l): ReconcileItem => ({ itemId: l._id, label: `${l.productLabel ?? l.clientSku ?? ''}${l.batchCode ? ` · ${l.batchCode}` : ''}`, unit: 'units', bookOnHand: l.onHand }))}
        onDone={load} />
    </div>
  )
}
