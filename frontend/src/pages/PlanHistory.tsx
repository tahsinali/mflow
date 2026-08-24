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
// Totals come from the server, not summed here — the Δ% verdict needs the org's variance threshold
// (which isn't sent to the client) to match the per-row badges and the EOD alert email.
interface Totals { demandKg?: number; stockKg?: number; targetKg: number; actualKg: number; deltaPct: number | null; status: Status }
interface HistoryResponse { range: RangeKey; days: string[]; isSingleDay: boolean; rows: Row[]; totals?: Totals }

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN')
const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'custom', label: 'Custom' },
]
const STATUS_STYLE: Record<Status, string> = {
  shortfall: 'bg-bad-soft text-bad ring-bad',
  excess: 'bg-good-soft text-good ring-good',
  on_target: 'bg-surface-alt text-ink-soft ring-line',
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
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-4xl mx-auto pb-24">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-ink text-lg">History</h1>
          <p className="text-xs text-ink-faint mt-0.5">
            {data?.isSingleDay ? 'Plan vs actual for one day' : 'Target and Actual Milled summed across the range'}
          </p>
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          {RANGES.map(r => (
            <button key={r.key} onClick={() => setRange(r.key)}
              className={`text-xs font-semibold px-3 py-1.5 rounded-full ring-1 ${
                range === r.key ? 'bg-ink text-canvas ring-ink' : 'bg-surface text-ink-soft ring-line'
              }`}>
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {range === 'custom' && (
        <div className="bg-surface rounded-lg p-3 shadow-sm flex items-center gap-2 text-sm">
          <span className="text-ink-soft">From</span>
          <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
            className="border border-line rounded px-2 py-1.5" />
          <span className="text-ink-soft">to</span>
          <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
            className="border border-line rounded px-2 py-1.5" />
        </div>
      )}

      {error && <div className="bg-bad-soft text-bad text-sm rounded-lg px-3 py-2">{error}</div>}
      {loading && <div className="p-6 text-ink-soft text-sm">Loading…</div>}

      {!loading && data && data.rows.length === 0 && (
        <div className="bg-surface rounded-lg p-6 text-sm text-ink-faint text-center shadow-sm">No milling recorded for this period.</div>
      )}

      {!loading && data && data.rows.length > 0 && (
        <div className="bg-surface rounded-lg shadow-sm overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-alt text-[11px] uppercase tracking-wide text-ink-faint">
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
                <tr key={r.variety} className="border-t border-line-soft">
                  <td className="px-4 py-3 font-medium text-ink">{r.variety}</td>
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(r.demandKg ?? 0)}</td>}
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(r.stockKg ?? 0)}</td>}
                  <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(r.targetKg)}</td>
                  <td className="px-4 py-3 text-right tabular-nums font-semibold text-ink">{fmt(r.actualKg)}</td>
                  <td className="px-4 py-3 text-right">
                    {r.deltaPct == null ? (
                      <span className="text-ink-faint">—</span>
                    ) : (
                      <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ring-1 tabular-nums ${STATUS_STYLE[r.status]}`}>
                        {r.deltaPct > 0 ? '+' : ''}{r.deltaPct.toFixed(1)}%
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            {data.totals && (
              // Sticky so the total stays visible while scrolling a long variety list.
              <tfoot className="sticky bottom-0">
                <tr className="border-t-2 border-line bg-surface-alt font-semibold">
                  <td className="px-4 py-3 text-ink">Total</td>
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(data.totals.demandKg ?? 0)}</td>}
                  {data.isSingleDay && <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(data.totals.stockKg ?? 0)}</td>}
                  <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(data.totals.targetKg)}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-ink">{fmt(data.totals.actualKg)}</td>
                  <td className="px-4 py-3 text-right">
                    {data.totals.deltaPct == null ? (
                      <span className="text-ink-faint">—</span>
                    ) : (
                      <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ring-1 tabular-nums ${STATUS_STYLE[data.totals.status]}`}>
                        {data.totals.deltaPct > 0 ? '+' : ''}{data.totals.deltaPct.toFixed(1)}%
                      </span>
                    )}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
  )
}
