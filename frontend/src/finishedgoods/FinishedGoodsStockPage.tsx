import { useEffect, useMemo, useState } from 'react'
import { getFinishedGoods, type FinishedGoodsLot } from './api'
import RecordGrid, { type GridCol } from '../inventory/RecordGrid'
import { countCol, withCount } from '../inventory/columns'

const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')

// One row per product (client SKU). Batches stay behind the scenes (each receipt is one, dispatch draws them oldest
// first) — Tahsin 2026-11-17: "i dont want to deal with batches at all. just at product level." On hand is the
// product's total, typed in as its physical count; the server spreads the difference over its batches.
interface ProductRow {
  _id: string               // clientSku — what the count endpoint takes
  productLabel: string
  source: string
  onHand: number
  unitCost: number | null   // latest batch's cost
  unitSellPrice: number | null
  value: number             // on hand × cost
}

function byProduct(lots: FinishedGoodsLot[]): ProductRow[] {
  const by = new Map<string, ProductRow & { latest: string }>()
  for (const l of lots) {
    if (!l.clientSku) continue
    const at = l.receivedAt ?? ''
    const r = by.get(l.clientSku) ?? { _id: l.clientSku, productLabel: l.productLabel ?? l.clientSku, source: '', onHand: 0, unitCost: null, unitSellPrice: null, value: 0, latest: '' }
    r.onHand += l.onHand
    r.value += l.onHand * (l.unitCost ?? 0)
    const src = l.source === 'white_label' ? 'Bought-in' : 'Made'
    r.source = r.source && r.source !== src ? 'Mixed' : src
    if (at >= r.latest) { r.latest = at; r.unitCost = l.unitCost ?? r.unitCost; r.unitSellPrice = l.unitSellPrice ?? r.unitSellPrice; if (l.productLabel) r.productLabel = l.productLabel }
    by.set(l.clientSku, r)
  }
  return [...by.values()].map(({ latest: _, ...r }) => r).sort((a, b) => a.productLabel.localeCompare(b.productLabel))
}

export default function FinishedGoodsStockPage() {
  const [rows, setRows] = useState<ProductRow[]>([])
  const [inStock, setInStock] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  const load = async () => {
    try { setRows(byProduct((await getFinishedGoods(false)).items)) }
    catch { setErr("Couldn't load finished-goods stock.") }
  }
  useEffect(() => { load() }, [])

  const shown = inStock ? rows.filter(r => r.onHand !== 0) : rows
  const totalUnits = shown.reduce((s, r) => s + r.onHand, 0)
  const atCost = shown.reduce((s, r) => s + r.value, 0)

  const cols = useMemo<GridCol<ProductRow>[]>(() => [
    { key: 'productLabel', label: 'Product', kind: 'readonly', width: 'min-w-[16rem]' },
    { key: '_id', label: 'Client SKU', kind: 'readonly', width: 'min-w-[7rem]' },
    { key: 'source', label: 'Source', kind: 'readonly', width: 'min-w-[6rem]' },
    { ...countCol<ProductRow>(), label: 'On hand (units)' },
    { key: 'unitCost', label: 'Cost ₹/unit', kind: 'readonly', width: 'min-w-[6rem]' },
    { key: 'value', label: 'Value @ cost', kind: 'readonly', width: 'min-w-[7rem]', get: r => Math.round(r.value) },
  ], [])

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-[1600px] mx-auto">
      <div className="flex flex-wrap justify-between items-baseline gap-2">
        <h1 className="font-semibold text-ink">Finished Goods — Stock Levels</h1>
        <label className="text-xs text-ink-soft flex items-center gap-1">
          <input type="checkbox" checked={inStock} onChange={e => setInStock(e.target.checked)} /> in-stock only
        </label>
      </div>
      <p className="text-xs text-ink-soft">Bought-in goods come in by receiving a white-label PO and go out when invoiced. Type a product's physical count into On hand to correct it.</p>
      {err && <p className="text-xs text-bad">{err}</p>}

      <div className="bg-surface rounded-lg p-3 shadow-sm flex justify-around text-center max-w-xl">
        <div><p className="text-lg font-semibold text-ink">{shown.length}</p><p className="text-[11px] text-ink-faint">products</p></div>
        <div><p className="text-lg font-semibold text-ink">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">units on hand</p></div>
        <div><p className="text-lg font-semibold text-ink">{inr(atCost)}</p><p className="text-[11px] text-ink-faint">value @ cost</p></div>
      </div>

      {shown.length === 0
        ? <p className="text-sm text-ink-faint">No finished goods{inStock ? ' in stock' : ''}.</p>
        : <RecordGrid<ProductRow> rows={shown} cols={cols} noun="product" csvName="finished-goods-stock" nameOf={r => r.productLabel}
            patch={withCount('finished_goods_sku', async () => undefined)}
            onSaved={(id, ch) => setRows(xs => xs.map(x => (x._id === id ? { ...x, ...ch, value: Number(ch.onHand ?? x.onHand) * (x.unitCost ?? 0) } as ProductRow : x)))} />}
    </div>
  )
}
