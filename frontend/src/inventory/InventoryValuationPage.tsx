import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'

// Inventory Valuation report (manager-only) — "cash tied up in stock" by category. Raw materials at
// actual lot cost, falling back to the material's set price where a lot never recorded one; packing at
// standard catalog cost. Read-only; computed live each open.

type CostBasis = 'actual' | 'standard' | 'mixed'
interface ValuationItem { materialId: string; name: string; onHand: number; value: number; unitCost?: number; basis?: CostBasis }
interface MissingCost { category: 'raw' | 'intermediate' | 'packing' | 'finished'; name: string; onHand: number }
interface Valuation {
  asOf: string
  grandTotal: number
  categories: {
    raw: { total: number; items: ValuationItem[] }
    intermediate: { total: number; items: ValuationItem[] }
    packing: { total: number; items: ValuationItem[] }
    finished: { total: number; items: ValuationItem[] }
  }
  missingCost: MissingCost[]
}

const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')
const qty = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 })

// Today's date (YYYY-MM-DD) in IST, used as the picker default and max (no future valuation).
const IST_MS = 5.5 * 60 * 60 * 1000
const istToday = () => new Date(Date.now() + IST_MS).toISOString().slice(0, 10)

export default function InventoryValuationPage() {
  const [data, setData] = useState<Valuation | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [asOf, setAsOf] = useState(istToday())

  useEffect(() => {
    setLoading(true)
    setError('')
    apiGet<Valuation>(`/inventory/valuation?asOf=${asOf}`)
      .then(setData)
      .catch(() => setError('Could not load valuation.'))
      .finally(() => setLoading(false))
  }, [asOf])

  if (loading && !data) return <div className="p-4 text-sm text-gray-500">Loading valuation…</div>
  if (error && !data) return <div className="p-4 text-sm text-red-600">{error}</div>
  if (!data) return null

  return (
    <div className="max-w-4xl mx-auto p-4 space-y-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-lg font-semibold text-gray-900">Inventory Valuation</h1>
        <div className="flex items-center gap-2">
          <label className="text-xs text-gray-500">As of</label>
          <input
            type="date"
            value={asOf}
            max={istToday()}
            onChange={e => setAsOf(e.target.value || istToday())}
            className="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700"
          />
          {asOf !== istToday() && (
            <button onClick={() => setAsOf(istToday())} className="text-xs text-blue-600 hover:underline">Today</button>
          )}
          {loading && <span className="text-xs text-gray-400">updating…</span>}
        </div>
      </div>
      <p className="-mt-3 text-xs text-gray-400">End-of-day on-hand (IST) · {new Date(data.asOf).toLocaleString('en-IN')}</p>

      {asOf !== istToday() && (
        <div className="rounded-lg bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-800">
          Quantities are exact as of this date. Costs are not: a lot that recorded its own purchase cost keeps it,
          but everything valued at a set price — lots with no recorded cost, packing, finished goods — uses today's
          price, not the price on that date.
        </div>
      )}

      {/* Category + grand-total cards */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <Card label="Raw materials" sub="actual lot cost" value={data.categories.raw.total} />
        <Card label="Intermediate goods" sub="additives at lot cost" value={data.categories.intermediate.total} />
        <Card label="Packing materials" sub="at standard cost" value={data.categories.packing.total} />
        <Card label="Finished goods" sub="at sell price" value={data.categories.finished.total} />
        <Card label="Total on hand" sub="cash tied up" value={data.grandTotal} accent />
      </div>

      {data.missingCost.length > 0 && (
        <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
          <span className="font-medium">{data.missingCost.length} item(s) missing cost</span> — no purchase cost and no
          set price, so not counted in value:{' '}
          {data.missingCost.map(m => `${m.name} [${m.category}] (${qty(m.onHand)})`).join(', ')}.
        </div>
      )}

      <CategoryTable title="Raw materials" note="Lot purchase cost where recorded, else the material's set price." items={data.categories.raw.items} showUnitCost={false} />
      <CategoryTable title="Intermediate goods" note="Additives at lot purchase cost, else the material's set price." items={data.categories.intermediate.items} showUnitCost={false} />
      <CategoryTable title="Packing materials" note="Valued at standard catalog cost." items={data.categories.packing.items} showUnitCost />
      <CategoryTable title="Finished goods" note="On-hand units valued at unit sell price (by SKU)." items={data.categories.finished.items} showUnitCost={false} />
    </div>
  )
}

function Card({ label, sub, value, accent }: { label: string; sub: string; value: number; accent?: boolean }) {
  return (
    <div className={`rounded-xl border p-3 ${accent ? 'border-green-200 bg-green-50' : 'border-gray-200 bg-white'}`}>
      <div className="text-xs text-gray-500">{label}</div>
      <div className={`text-xl font-semibold ${accent ? 'text-green-700' : 'text-gray-900'}`}>{inr(value)}</div>
      <div className="text-[11px] text-gray-400">{sub}</div>
    </div>
  )
}

function CategoryTable({ title, note, items, showUnitCost }: { title: string; note: string; items: ValuationItem[]; showUnitCost: boolean }) {
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-1">
        <h2 className="text-sm font-medium text-gray-800">{title}</h2>
        <span className="text-[11px] text-gray-400">{note}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-gray-400">No stock on hand.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-gray-400 border-b border-gray-100">
              <th className="py-1.5 font-normal">Material</th>
              <th className="py-1.5 font-normal text-right">On hand</th>
              {showUnitCost && <th className="py-1.5 font-normal text-right">Unit cost</th>}
              <th className="py-1.5 font-normal text-right">Value</th>
            </tr>
          </thead>
          <tbody>
            {items.map(i => (
              <tr key={i.materialId} className="border-b border-gray-50">
                <td className="py-1.5 text-gray-800">
                  {i.name}
                  {/* Flag value that rests on the mutable set price rather than a recorded purchase cost. */}
                  {i.basis === 'standard' && <span className="ml-1.5 text-[10px] text-amber-600" title="No lot recorded a purchase cost — valued at the material's set price.">set price</span>}
                  {i.basis === 'mixed' && <span className="ml-1.5 text-[10px] text-amber-600" title="Some lots recorded a purchase cost; the rest use the material's set price.">part set price</span>}
                </td>
                <td className="py-1.5 text-right text-gray-600">{qty(i.onHand)}</td>
                {showUnitCost && <td className="py-1.5 text-right text-gray-600">{i.unitCost ? inr(i.unitCost) : '—'}</td>}
                <td className="py-1.5 text-right text-gray-900">{i.value ? inr(i.value) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
