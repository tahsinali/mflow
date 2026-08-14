import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiErrorMessage } from '../api/client'

// Milling Yield tab: grain-level + aggregate byproduct/extraction-yield over a date range. All three
// mass-balance figures (grain in, flour out, choker out) already exist per-run on SubLot — this is
// reporting only. Data comes from GET /plan/yield.

type RangeKey = 'today' | 'yesterday' | 'last7' | 'last30' | 'custom'
interface Row {
  variety: string
  grainInKg: number; flourOutKg: number; chokerOutKg: number
  yieldPct: number; byproductPct: number
  runs: number; avgKgPerRun: number
  yieldTrendBps: number | null; byproductTrendBps: number | null
}
interface YieldResponse { range: RangeKey; days: string[]; rows: Row[]; aggregate: Row }

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN')
const pct = (n: number) => `${n.toFixed(1)}%`
const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'custom', label: 'Custom' },
]

function Trend({ bps }: { bps: number | null }) {
  if (bps == null) return <span className="text-gray-300 text-xs">—</span>
  if (bps === 0) return <span className="text-gray-400 text-xs">0bps</span>
  const up = bps > 0
  return (
    <span className={`text-xs font-medium tabular-nums ${up ? 'text-emerald-600' : 'text-red-600'}`}>
      {up ? '▲' : '▼'} {Math.abs(bps)}bps
    </span>
  )
}

type SortKey = 'variety' | 'grainInKg' | 'flourOutKg' | 'chokerOutKg' | 'yieldPct' | 'byproductPct' | 'runs' | 'avgKgPerRun'

export default function PlanYield() {
  const [range, setRange] = useState<RangeKey>('last7')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [data, setData] = useState<YieldResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('variety')
  const [sortDir, setSortDir] = useState<1 | -1>(1)

  const load = async () => {
    if (range === 'custom' && (!customFrom || !customTo)) return
    setLoading(true)
    setError(null)
    try {
      const qs = range === 'custom' ? `range=custom&from=${customFrom}&to=${customTo}` : `range=${range}`
      setData(await apiGet<YieldResponse>(`/plan/yield?${qs}`))
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [range, customFrom, customTo]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setSortDir(d => (d === 1 ? -1 : 1))
    else { setSortKey(key); setSortDir(1) }
  }

  const rows = useMemo(() => {
    if (!data) return []
    const sorted = [...data.rows]
    sorted.sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey]
      if (typeof av === 'string' || typeof bv === 'string') return String(av).localeCompare(String(bv)) * sortDir
      return ((av as number) - (bv as number)) * sortDir
    })
    return sorted
  }, [data, sortKey, sortDir])

  const Th = ({ label, sk, right }: { label: string; sk: SortKey; right?: boolean }) => (
    <th className={`font-semibold px-4 py-3 cursor-pointer select-none ${right ? 'text-right' : 'text-left'}`} onClick={() => toggleSort(sk)}>
      {label}{sortKey === sk ? (sortDir === 1 ? ' ▲' : ' ▼') : ''}
    </th>
  )

  const Row = ({ r, bold }: { r: Row; bold?: boolean }) => (
    <tr className={`border-t border-gray-100 ${bold ? 'bg-gray-50 font-semibold' : ''}`}>
      <td className="px-4 py-3 text-gray-800">{r.variety}</td>
      <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.grainInKg)}</td>
      <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.flourOutKg)}</td>
      <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.chokerOutKg)}</td>
      <td className="px-4 py-3 text-right">
        <div className="tabular-nums text-gray-800">{pct(r.yieldPct)}</div>
        <Trend bps={r.yieldTrendBps} />
      </td>
      <td className="px-4 py-3 text-right">
        <div className="tabular-nums text-gray-800">{pct(r.byproductPct)}</div>
        <Trend bps={r.byproductTrendBps} />
      </td>
      <td className="px-4 py-3 text-right tabular-nums text-gray-600">{r.runs}</td>
      <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.avgKgPerRun)}</td>
    </tr>
  )

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-5xl mx-auto pb-24">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-gray-900 text-lg">Yield</h1>
          <p className="text-xs text-gray-400 mt-0.5">Extraction yield and byproduct % per grain — trend vs the preceding period of equal length</p>
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          {RANGES.map(r => (
            <button key={r.key} onClick={() => setRange(r.key)}
              className={`text-xs font-semibold px-3 py-1.5 rounded-full ring-1 ${
                range === r.key ? 'bg-gray-900 text-white ring-gray-900' : 'bg-white text-gray-600 ring-gray-200'
              }`}>
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {range === 'custom' && (
        <div className="bg-white rounded-lg p-3 shadow-sm flex items-center gap-2 text-sm">
          <span className="text-gray-500">From</span>
          <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
            className="border border-gray-200 rounded px-2 py-1.5" />
          <span className="text-gray-500">to</span>
          <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
            className="border border-gray-200 rounded px-2 py-1.5" />
        </div>
      )}

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}
      {loading && <div className="p-6 text-gray-500 text-sm">Loading…</div>}

      {!loading && data && data.rows.length === 0 && (
        <div className="bg-white rounded-lg p-6 text-sm text-gray-400 text-center shadow-sm">No milling recorded for this period.</div>
      )}

      {!loading && data && data.rows.length > 0 && (
        <div className="bg-white rounded-lg shadow-sm overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 text-[11px] uppercase tracking-wide text-gray-400">
                <Th label="Grain" sk="variety" />
                <Th label="Grain In" sk="grainInKg" right />
                <Th label="Flour Out" sk="flourOutKg" right />
                <Th label="Choker Out" sk="chokerOutKg" right />
                <Th label="Yield%" sk="yieldPct" right />
                <Th label="Byproduct%" sk="byproductPct" right />
                <Th label="Runs" sk="runs" right />
                <Th label="Avg kg/run" sk="avgKgPerRun" right />
              </tr>
            </thead>
            <tbody>
              {rows.map(r => <Row key={r.variety} r={r} />)}
              {data.rows.length > 1 && <Row r={data.aggregate} bold />}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
