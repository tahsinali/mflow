import { useEffect, useState, useCallback, useRef } from 'react'
import { apiGet, apiErrorMessage } from '../api/client'

interface Summary {
  dueCount: number; doneCount: number; completionPct: number | null
  notDone: number; awaiting: number; awaitingStale: number
  failed: number; repeatFailed: number
  incidents: { total: number; byType: Record<string, number> }
}
interface AttentionRow { logId?: string; label: string; who: string; state: string; ageHours: number }
interface PersonRow { uid: string; name: string; assigned: number; done: number; failed: number; notDone: number }

const WINDOWS = [{ d: 1, label: 'Today' }, { d: 7, label: 'Last 7 days' }, { d: 30, label: 'Last 30 days' }]
const STATE_PILL: Record<string, string> = {
  repeat_fail: 'bg-red-100 text-red-700', failed: 'bg-red-100 text-red-700',
  awaiting: 'bg-amber-100 text-amber-700', not_done: 'bg-red-100 text-red-700',
}
const STATE_LABEL: Record<string, string> = {
  repeat_fail: 'Failed twice+', failed: 'Failed', awaiting: 'Awaiting verify', not_done: 'Not done',
}
const age = (h: number) => (h < 48 ? `${h}h` : `${Math.round(h / 24)}d`)

export default function ComplianceDashboardPage() {
  const [days, setDays] = useState(7)
  const [data, setData] = useState<{ summary: Summary; attention: AttentionRow[]; people: PersonRow[] } | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  // Generation counter, not just a boolean flag: switching windows twice quickly must let only the
  // LAST request's result apply, even if an earlier request's response arrives after it.
  const requestId = useRef(0)

  const load = useCallback(async () => {
    const id = ++requestId.current
    setLoading(true)
    setErr(null)
    try {
      const result = await apiGet<{ summary: Summary; attention: AttentionRow[]; people: PersonRow[] }>(`/compliance/dashboard?days=${days}`)
      if (id !== requestId.current) return // a newer window was selected before this resolved
      setData(result)
    } catch (e) {
      if (id !== requestId.current) return
      setErr(apiErrorMessage(e))
    } finally {
      if (id === requestId.current) setLoading(false)
    }
  }, [days])
  useEffect(() => { load() }, [load])

  const s = data?.summary

  return (
    <div className="max-w-5xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Compliance</h1>
      <p className="text-sm text-gray-500 mb-4">Completion, sign-off and incidents across the window.</p>

      <div className="flex flex-wrap gap-1.5 mb-5">
        {WINDOWS.map(w => (
          <button key={w.d} onClick={() => setDays(w.d)}
            className={`text-[12.5px] px-3 py-1.5 rounded-full border ${
              days === w.d ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-600'}`}>
            {w.label}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-gray-400">Loading…</div>}

      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}

      {!loading && !err && s && (
        <>
          <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(168px,1fr))' }}>
            <div className="bg-white border border-gray-200 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Completed</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">
                {s.completionPct ?? '—'}<span className="text-base text-gray-400">%</span>
              </div>
              <div className="text-xs text-gray-400">{s.doneCount} of {s.dueCount} due</div>
              <div className="h-1.5 rounded-full bg-gray-100 mt-2.5 overflow-hidden">
                <div className="h-full bg-emerald-600" style={{ width: `${s.completionPct ?? 0}%` }} />
              </div>
            </div>

            {/* Not done and Failed stay SEPARATE: one person skipped the work, the other did it
                badly. Those are different conversations. */}
            <div className="bg-white border border-red-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Not done</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{s.notDone}</div>
              <div className="text-xs text-gray-400">overdue schedules</div>
            </div>

            <div className="bg-white border border-amber-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Awaiting verification</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-amber-600">{s.awaiting}</div>
              <div className="text-xs text-gray-400">{s.awaitingStale} over 24h old</div>
            </div>

            <div className="bg-white border border-red-500 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Failed → rework</div>
              <div className="text-3xl font-bold mt-1 tabular-nums text-red-600">{s.failed}</div>
              <div className="text-xs text-gray-400">{s.repeatFailed} failed twice+</div>
            </div>

            <div className="bg-white border border-gray-200 rounded-lg p-3.5">
              <div className="text-[11px] uppercase tracking-wide text-gray-400 font-semibold">Incidents</div>
              <div className="text-3xl font-bold mt-1 tabular-nums">{s.incidents.total}</div>
              <div className="text-xs text-gray-400">
                {s.incidents.byType.maintenance} repair · {s.incidents.byType.hygiene} spill · {s.incidents.byType.pest} pest
              </div>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden mb-4">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center">
              <h3 className="text-sm font-semibold">Needs your attention</h3>
              <span className="ml-auto text-xs text-gray-400">Oldest first</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 520 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="text-left px-4 py-2.5 font-semibold">Item</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Who</th>
                    <th className="text-left px-4 py-2.5 font-semibold">State</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Age</th>
                  </tr>
                </thead>
                <tbody>
                  {data.attention.length === 0 && (
                    <tr><td colSpan={4} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing outstanding.</td></tr>
                  )}
                  {data.attention.map((r, i) => (
                    <tr key={i} className="border-t border-gray-100">
                      <td className="px-4 py-2.5">{r.label}</td>
                      <td className="px-4 py-2.5 text-gray-500">{r.who}</td>
                      <td className="px-4 py-2.5">
                        <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATE_PILL[r.state]}`}>{STATE_LABEL[r.state]}</span>
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-gray-500">{age(r.ageHours)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center">
              <h3 className="text-sm font-semibold">By person</h3>
              <span className="ml-auto text-xs text-gray-400">Within the window</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[13.5px]" style={{ minWidth: 600 }}>
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="text-left px-4 py-2.5 font-semibold">Person</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Recorded</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Done</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Not done</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.people.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-6 text-center text-gray-400 text-sm">Nothing recorded.</td></tr>
                  )}
                  {data.people.map(p => (
                    <tr key={p.uid} className="border-t border-gray-100">
                      <td className="px-4 py-2.5">{p.name}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.assigned}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.done}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.notDone}</td>
                      <td className="px-4 py-2.5 tabular-nums">{p.failed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
