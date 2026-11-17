import { useEffect, useMemo, useState } from 'react'
import { getFinishedGoods, type FinishedGoodsLot } from './api'
import RecordGrid, { type GridCol } from '../inventory/RecordGrid'
import { countCol, withCount } from '../inventory/columns'

const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')
const day = (d?: string | null) => (d ? d.slice(0, 10) : '')

// Days until expiry; null if no expiry. Negative = already expired.
const daysToExpiry = (iso?: string | null) => {
  if (!iso) return null
  return Math.round((new Date(iso.slice(0, 10) + 'T00:00:00Z').getTime() - Date.now()) / 86_400_000)
}

// Finished-goods stock, one row per batch, in the same grid as the other Stock Levels & Config pages: On hand is typed in
// as the physical count of that batch (Tahsin 2026-11-17). FG is counted per batch, so it cannot sit on the SKU Catalog,
// whose rows are per client SKU. What's real here now is bought-in goods: received on a white-label PO, taken off at
// dispatch. In-house batches were only ever added by jobs, which no longer run inventory.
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
  const atCost = items.reduce((s, i) => s + i.onHand * (i.unitCost ?? 0), 0)

  const cols = useMemo<GridCol<FinishedGoodsLot>[]>(() => [
    { key: 'productLabel', label: 'Product', kind: 'readonly', width: 'min-w-[15rem]', get: l => l.productLabel ?? l.clientSku ?? '—' },
    { key: 'clientSku', label: 'Client SKU', kind: 'readonly', width: 'min-w-[7rem]' },
    { key: 'source', label: 'Source', kind: 'readonly', width: 'min-w-[6rem]', get: l => (l.source === 'white_label' ? 'Bought-in' : 'Made') },
    { key: 'batchCode', label: 'Batch', kind: 'readonly', width: 'min-w-[7rem]' },
    { key: 'receivedAt', label: 'Received', kind: 'readonly', width: 'min-w-[6rem]', get: l => day(l.receivedAt) },
    { key: 'expiryDate', label: 'Expiry', kind: 'readonly', width: 'min-w-[6.5rem]', get: l => day(l.expiryDate),
      render: l => {
        const d = daysToExpiry(l.expiryDate)
        const cls = d == null ? 'text-ink-faint' : d < 0 ? 'text-bad font-semibold' : d <= 30 ? 'text-warn' : ''
        return <span className={cls}>{day(l.expiryDate) || '—'}{d != null && d < 0 ? ' (expired)' : ''}</span>
      } },
    { ...countCol<FinishedGoodsLot>(), label: 'On hand (units)' },
    { key: 'unitCost', label: 'Cost ₹/unit', kind: 'readonly', width: 'min-w-[6rem]' },
    { key: 'unitSellPrice', label: 'Sell ₹/unit', kind: 'readonly', width: 'min-w-[6rem]' },
  ], [])

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-[1600px] mx-auto">
      <div className="flex flex-wrap justify-between items-baseline gap-2">
        <h1 className="font-semibold text-ink">Finished Goods — Stock Levels</h1>
        <label className="text-xs text-ink-soft flex items-center gap-1">
          <input type="checkbox" checked={inStock} onChange={e => setInStock(e.target.checked)} /> in-stock only
        </label>
      </div>
      <p className="text-xs text-ink-soft">One row per batch. Bought-in goods come in by receiving a white-label PO and go out when invoiced. Type a batch's physical count into On hand to correct it.</p>
      {err && <p className="text-xs text-bad">{err}</p>}

      <div className="bg-surface rounded-lg p-3 shadow-sm flex justify-around text-center max-w-xl">
        <div><p className="text-lg font-semibold text-ink">{items.length}</p><p className="text-[11px] text-ink-faint">batches</p></div>
        <div><p className="text-lg font-semibold text-ink">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">units on hand</p></div>
        <div><p className="text-lg font-semibold text-ink">{inr(atCost)}</p><p className="text-[11px] text-ink-faint">value @ cost</p></div>
      </div>

      {items.length === 0
        ? <p className="text-sm text-ink-faint">No finished-goods batches{inStock ? ' in stock' : ''}.</p>
        : <RecordGrid<FinishedGoodsLot> rows={items} cols={cols} noun="batch" csvName="finished-goods-batches"
            nameOf={l => `${l.productLabel ?? l.clientSku ?? 'FG'}${l.batchCode ? ` · ${l.batchCode}` : ''}`}
            patch={withCount('finished_goods', async () => undefined)}
            onSaved={(id, ch) => setItems(xs => xs.map(x => (x._id === id ? { ...x, ...ch } as FinishedGoodsLot : x)))} />}
    </div>
  )
}
