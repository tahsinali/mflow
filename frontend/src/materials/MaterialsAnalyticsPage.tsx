import { Fragment, useEffect, useMemo, useState } from 'react'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import {
  fetchMaterialsWaste, fetchMaterialTrend,
  type MaterialsWasteReport, type MaterialWasteRow, type MaterialTrend, type WasteFlagType,
} from './analyticsApi'

type Category = 'all' | 'grain' | 'additive' | 'packing' | 'consumable'

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const num = (n: number) => n.toLocaleString('en-IN')
// Compact ₹ for headline tiles: ₹2.1L / ₹93.6k.
const rupeesShort = (n: number) => {
  if (n >= 1e5) return `₹${(n / 1e5).toFixed(n >= 1e6 ? 0 : 1)}L`
  if (n >= 1e3) return `₹${(n / 1e3).toFixed(1)}k`
  return rupees(n)
}

const CAT_LABEL: Record<Category, string> = {
  all: 'All', grain: 'Grain', additive: 'Additives', packing: 'Packing', consumable: 'Consumables',
}
const FLAG_LABEL: Record<WasteFlagType, string> = { overbuy: 'Overbuy', overconsume: 'Over-consume', stale: 'Stale' }
const FLAG_CHIP: Record<WasteFlagType, string> = {
  overbuy: 'bg-amber-100 text-amber-800', overconsume: 'bg-orange-100 text-orange-800', stale: 'bg-rose-100 text-rose-800',
}
const FLAG_DOT: Record<WasteFlagType, string> = {
  overbuy: 'bg-amber-500', overconsume: 'bg-orange-500', stale: 'bg-rose-500',
}

export default function MaterialsAnalyticsPage() {
  const [windowDays, setWindowDays] = useState(30)
  const [category, setCategory] = useState<Category>('all')
  const [report, setReport] = useState<MaterialsWasteReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [openId, setOpenId] = useState<string | null>(null)
  const [trends, setTrends] = useState<Record<string, MaterialTrend | 'loading' | 'error'>>({})

  useEffect(() => {
    setLoading(true); setError(null); setOpenId(null)
    fetchMaterialsWaste(windowDays, category)
      .then(setReport)
      .catch(e => setError(String(e)))
      .finally(() => setLoading(false))
  }, [windowDays, category])

  const money = report?.moneyVisible ?? false
  const k = report?.kpis
  // Consumables have no auto-deduction → a purchases summary, not a waste report.
  const purchases = report?.view === 'purchases'

  const toggle = (row: MaterialWasteRow) => {
    const next = openId === row.materialId ? null : row.materialId
    setOpenId(next)
    if (next && !trends[next]) {
      setTrends(t => ({ ...t, [next]: 'loading' }))
      fetchMaterialTrend(next)
        .then(tr => setTrends(t => ({ ...t, [next]: tr })))
        .catch(() => setTrends(t => ({ ...t, [next]: 'error' })))
    }
  }

  const tiles = useMemo(() => {
    if (!k) return []
    if (purchases) return [
      {
        label: 'Total purchased', dot: 'bg-sky-500',
        value: money ? rupeesShort(k.totalPurchasedValue ?? 0) : `${k.purchasedCount}`,
        sub: `${k.purchasedCount} item${k.purchasedCount !== 1 ? 's' : ''} purchased in window`,
      },
      {
        label: 'On order (pipeline)', dot: 'bg-blue-500',
        value: money ? rupeesShort(k.onOrderValue ?? 0) : `${num(k.onOrderQty)}`,
        sub: 'arriving on top of on-hand',
      },
    ]
    return [
      {
        label: 'Excess purchasing', dot: 'bg-amber-500',
        value: money ? rupeesShort(k.excessPurchasingValue ?? 0) : `${k.excessPurchasingCount}`,
        sub: `${k.excessPurchasingCount} item${k.excessPurchasingCount !== 1 ? 's' : ''} bought past run-rate`,
      },
      {
        label: 'Dead stock', dot: 'bg-rose-500',
        value: money ? rupeesShort(k.deadStockValue ?? 0) : `${k.staleCount}`,
        sub: `${k.staleCount} item${k.staleCount !== 1 ? 's' : ''} · no movement in window`,
      },
      {
        label: 'Over-consumption', dot: 'bg-orange-500',
        value: `${k.overConsumeCount}`,
        sub: money && k.overConsumeValue ? `${rupeesShort(k.overConsumeValue)} scrap / over-BOM` : 'scrap & discrepancy flags',
      },
      {
        label: 'On order (pipeline)', dot: 'bg-sky-500',
        value: money ? rupeesShort(k.onOrderValue ?? 0) : `${num(k.onOrderQty)}`,
        sub: 'arriving on top of on-hand',
      },
    ]
  }, [k, money, purchases])

  const inp = 'border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white'
  const catTabs: Category[] = ['all', 'grain', 'additive', 'packing', 'consumable']

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-6xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-gray-900">Materials Waste</h1>
        <a href="/stock-alerts" className="text-sm text-blue-600">← Back</a>
      </div>
      <p className="text-xs text-gray-500 -mt-2">
        {purchases
          ? 'Consumables have no auto-deduction, so this is a purchase summary — spend & what’s on order over the window. Tap a row for the purchase trend.'
          : 'Purchase vs consumption over the selected window — flags overbuying, over-consumption & dead stock. Tap a row to see its purchase-vs-consumption trend.'}
        {money ? '' : ' ₹ figures are shown to the plant manager only.'}
      </p>

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs font-medium text-gray-500">Window
          <select className={`${inp} block mt-0.5`} value={windowDays} onChange={e => setWindowDays(Number(e.target.value))}>
            <option value={30}>Last 30 days</option>
            <option value={60}>Last 60 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        </label>
        <div className="flex flex-wrap gap-1">
          {catTabs.map(c => (
            <button key={c} onClick={() => setCategory(c)}
              className={`text-xs px-3 py-1.5 rounded-full border ${category === c ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
              {CAT_LABEL[c]}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-sm text-red-600">Couldn’t load materials analytics. {error}</p>}

      {/* KPI tiles */}
      {k && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {tiles.map(t => (
            <div key={t.label} className="bg-white rounded-xl border border-gray-200 p-3">
              <div className="text-[11px] text-gray-500 flex items-center gap-1.5">
                <span className={`h-2 w-2 rounded-full ${t.dot}`} />{t.label}
              </div>
              <div className="text-2xl font-semibold text-gray-900 mt-1.5">{t.value}</div>
              <div className="text-[11px] text-gray-400 mt-0.5">{t.sub}</div>
            </div>
          ))}
        </div>
      )}

      {/* Table */}
      {loading ? (
        <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>
      ) : !report || report.rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-8 text-center">
          {purchases
            ? 'No consumable purchases in this window.'
            : `No waste flagged in this window${category !== 'all' ? ` for ${CAT_LABEL[category].toLowerCase()}` : ''}. ${report ? `${report.scanned} materials scanned.` : ''}`}
        </p>
      ) : (
        <div className="overflow-x-auto bg-white rounded-lg border border-gray-200">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-100">
                <th className="px-3 py-2 font-medium">Material</th>
                <th className="px-3 py-2 font-medium text-right">Purchased</th>
                {!purchases && <th className="px-3 py-2 font-medium text-right">Consumed</th>}
                {!purchases && <th className="px-3 py-2 font-medium text-right">On hand</th>}
                <th className="px-3 py-2 font-medium text-right">On order</th>
                {!purchases && <th className="px-3 py-2 font-medium text-right">Days cover</th>}
                {!purchases && <th className="px-3 py-2 font-medium">Flags</th>}
                {money && <th className="px-3 py-2 font-medium text-right">{purchases ? '₹ purchased ▾' : '₹ impact ▾'}</th>}
              </tr>
            </thead>
            <tbody>
              {report.rows.map(r => {
                const open = openId === r.materialId
                const colSpan = purchases ? (money ? 4 : 3) : (money ? 8 : 7)
                return (
                  <Fragment key={r.materialId}>
                    <tr onClick={() => toggle(r)}
                      className="border-b border-gray-50 last:border-0 cursor-pointer hover:bg-gray-50">
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className={`text-gray-400 transition-transform ${open ? 'rotate-90' : ''}`}>▸</span>
                          <div>
                            <div className="font-medium text-gray-800">{r.name}</div>
                            <div className="text-[11px] text-gray-400 capitalize">{r.category} · {r.unit}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-600">{num(r.purchased)}</td>
                      {!purchases && <td className="px-3 py-2 text-right tabular-nums text-gray-600">{num(r.consumed)}</td>}
                      {!purchases && <td className="px-3 py-2 text-right tabular-nums text-gray-600">{num(r.onHand)}</td>}
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500">{r.onOrder ? num(r.onOrder) : '—'}</td>
                      {!purchases && <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.daysOfCover != null ? `${r.daysOfCover}d` : '∞'}</td>}
                      {!purchases && (
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1">
                            {r.flags.map(f => (
                              <span key={f.type} title={f.detail} className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full ${FLAG_CHIP[f.type]}`}>
                                <span className={`h-1.5 w-1.5 rounded-full ${FLAG_DOT[f.type]}`} />{FLAG_LABEL[f.type]}
                              </span>
                            ))}
                          </div>
                        </td>
                      )}
                      {money && <td className="px-3 py-2 text-right font-medium text-gray-900 tabular-nums">{(purchases ? r.purchaseValue : r.wasteValue) ? rupees((purchases ? r.purchaseValue : r.wasteValue) as number) : '—'}</td>}
                    </tr>
                    {open && (
                      <tr className="bg-gray-50/70">
                        <td colSpan={colSpan} className="px-4 py-4">
                          <TrendPanel row={r} trend={trends[r.materialId]} purchases={purchases} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {report && !purchases && (
        <p className="text-[11px] text-gray-400">
          <span className="inline-flex items-center gap-1 mr-3"><span className="h-2 w-2 rounded-full bg-amber-500" />Overbuy — bought past the run-rate</span>
          <span className="inline-flex items-center gap-1 mr-3"><span className="h-2 w-2 rounded-full bg-orange-500" />Over-consume — scrap/misprint (packing) or discrepancy flags (grain)</span>
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-rose-500" />Stale — on-hand, no use in window</span>
        </p>
      )}
    </div>
  )
}

function TrendPanel({ row, trend, purchases }: { row: MaterialWasteRow; trend: MaterialTrend | 'loading' | 'error' | undefined; purchases: boolean }) {
  const why = row.flags.map(f => {
    if (f.type === 'overbuy') return `Overbuy: bought ${num(row.purchased)} vs ${num(row.consumed)} used${row.onOrder ? `, ${num(row.onOrder)} more on order` : ''} — ${f.detail}.`
    if (f.type === 'stale') return `Stale: ${num(row.onHand)} ${row.unit} on hand with no consumption in the window (${f.detail}).`
    if (f.type === 'overconsume') return row.category === 'grain' || row.category === 'additive'
      ? `Over-consumption: ${f.detail} raised on milling — declared lots over-drawn.`
      : `Over-consumption: ${num(f.qty)} ${row.unit} of scrap/misprint above what went into product${f.value ? ` (${rupees(f.value)})` : ''}.`
    return ''
  })

  const chart = trend && trend !== 'loading' && trend !== 'error'
    ? trend.buckets.map((b, i) => ({
        wk: i === trend.buckets.length - 1 ? 'now' : `-${trend.buckets.length - 1 - i}w`,
        purchased: b.cumPurchased, consumed: b.cumConsumed,
      }))
    : []

  const chartBlock = (
    <div>
      <div className="text-xs font-semibold text-gray-700">
        {purchases ? `Cumulative purchases — ${row.name}` : `Cumulative purchased vs consumed — ${row.name}`}
      </div>
      <div className="text-[11px] text-gray-400 mb-1">last 12 weeks · {row.unit}</div>
      {trend === 'loading' && <p className="text-xs text-gray-400 py-10 text-center">Loading trend…</p>}
      {trend === 'error' && <p className="text-xs text-red-500 py-10 text-center">Couldn’t load the trend.</p>}
      {chart.length > 0 && (
        <>
          <div className="flex gap-4 text-[11px] text-gray-500 mb-1">
            <span className="inline-flex items-center gap-1.5"><span className="inline-block w-3.5 h-[3px] rounded bg-blue-600" />Purchased (cumulative)</span>
            {!purchases && <span className="inline-flex items-center gap-1.5"><span className="inline-block w-3.5 h-[3px] rounded bg-orange-500" />Consumed (cumulative)</span>}
          </div>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={chart} margin={{ top: 6, right: 10, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#eee" vertical={false} />
              <XAxis dataKey="wk" tick={{ fontSize: 10, fill: '#9ca3af' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval={2} />
              <YAxis tick={{ fontSize: 10, fill: '#9ca3af' }} tickLine={false} axisLine={false} width={44}
                tickFormatter={(v) => v >= 1000 ? `${(v / 1000).toFixed(0)}k` : String(v)} />
              <Tooltip formatter={(v) => num(Number(v))} labelStyle={{ fontSize: 11 }} contentStyle={{ fontSize: 11, borderRadius: 8 }} />
              <Line type="monotone" name="Purchased" dataKey="purchased" stroke="#2563eb" strokeWidth={2} dot={false} isAnimationActive={false} />
              {!purchases && <Line type="monotone" name="Consumed" dataKey="consumed" stroke="#f97316" strokeWidth={2} dot={false} isAnimationActive={false} />}
            </LineChart>
          </ResponsiveContainer>
        </>
      )}
    </div>
  )

  if (purchases) return chartBlock

  return (
    <div className="grid md:grid-cols-[1.5fr_1fr] gap-5">
      {chartBlock}
      <div className="text-[13px] text-gray-600 leading-relaxed">
        <div className="font-semibold text-gray-700 mb-1">Why it’s flagged</div>
        <ul className="list-disc pl-4 space-y-1.5">
          {why.map((w, i) => <li key={i}>{w}</li>)}
        </ul>
      </div>
    </div>
  )
}
