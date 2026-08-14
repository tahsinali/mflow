import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiErrorMessage } from '../api/client'

// Milling Plan History tab: date-filtered plan-vs-actual. A single day (today/yesterday/a single
// custom date) shows Demand+Stock alongside Target/Actual — a range (last7/last30/multi-day custom)
// drops Demand/Stock entirely, since those are point-in-time state, not something that sums
// meaningfully across days (see backend services/planHistory.ts). Data comes from GET /plan/history.

type RangeKey = 'today' | 'yesterday' | 'last7' | 'last30' | 'custom'
type Status = 'shortfall' | 'excess' | 'on_target'
interface Row {
  variety: string
  demandKg?: number
  stockKg?: number
  targetKg: number
  actualKg: number
  deltaPct: number | null
  status: Status
}
interface HistoryResponse { range: RangeKey; days: string[]; isSingleDay: boolean; rows: Row[] }

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN')
const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'custom', label: 'Custom' },
]
const STATUS_STYLE: Record<Status, string> = {
  shortfall: 'bg-red-50 text-red-700 ring-red-200',
  excess: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  on_target: 'bg-gray-100 text-gray-500 ring-gray-200',
}

type SortKey = 'variety' | 'demandKg' | 'stockKg' | 'targetKg' | 'actualKg' | 'deltaPct'

export default function PlanHistory() {
  const [range, setRange] = useState<RangeKey>('yesterday')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [data, setData] = useState<HistoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('variety')
  const [sortDir, setSortDir] = useState<1 | -1>(1)

  const load = async () => {
    if (range === 'custom' && (!customFrom || !customTo)) return
    setLoading(true)
    setError(null)
    try {
      const qs = range === 'custom'
        ? `range=custom&from=${customFrom}&to=${customTo}`
        : `range=${range}`
      setData(await apiGet<HistoryResponse>(`/plan/history?${qs}`))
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
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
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

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-4xl mx-auto pb-24">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-gray-900 text-lg">History</h1>
          <p className="text-xs text-gray-400 mt-0.5">
            {data?.isSingleDay ? 'Plan vs actual for one day' : 'Target and Actual Milled summed across the range'}
          </p>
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
                <Th label="Variety" sk="variety" />
                {data.isSingleDay && <Th label="Demand" sk="demandKg" right />}
                {data.isSingleDay && <Th label="Stock" sk="stockKg" right />}
                <Th label="Target" sk="targetKg" right />
                <Th label="Actual Milled" sk="actualKg" right />
                <Th label="Δ%" sk="deltaPct" right />
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.variety} className="border-t border-gray-100">
                  <td className="px-4 py-3 font-medium text-gray-800">{r.variety}</td>
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.demandKg ?? 0)}</td>}
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.stockKg ?? 0)}</td>}
                  <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(r.targetKg)}</td>
                  <td className="px-4 py-3 text-right tabular-nums font-semibold text-gray-800">{fmt(r.actualKg)}</td>
                  <td className="px-4 py-3 text-right">
                    {r.deltaPct == null ? (
                      <span className="text-gray-300">—</span>
                    ) : (
                      <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ring-1 tabular-nums ${STATUS_STYLE[r.status]}`}>
                        {r.deltaPct > 0 ? '+' : ''}{r.deltaPct.toFixed(1)}%
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
