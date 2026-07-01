import { useEffect, useState } from 'react'
import { fetchRateReport, type RateReport, type RateRow } from './api'

const fmtRate = (v: number | null) => (v == null ? '—' : v.toFixed(3))

export default function RateReportPage() {
  const [report, setReport] = useState<RateReport | null>(null)
  const [win, setWin] = useState('today')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')

  const load = (f?: string, t?: string) => fetchRateReport(f, t).then(setReport)
  useEffect(() => { load() }, [])
  const applyCustom = () => { if (from && to) { load(from, to); setWin('custom') } }

  if (!report) return <div className="p-6 text-gray-500">Loading…</div>
  const sel = report.windows.find(w => w.key === win) ?? report.windows[0]

  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-1">Observed Task Rates</h1>
      <p className="text-sm text-gray-500 mb-4">
        Actual time per unit of work from completed tasks, vs. your configured estimate. Volume tasks show
        per-unit rate (min/kg or min/pouch); fixed tasks show median duration. Windows are IST calendar days.
      </p>

      <div className="flex flex-wrap gap-2 items-center mb-4">
        {report.windows.map(w => (
          <button key={w.key} onClick={() => setWin(w.key)}
            className={`px-3 py-1 rounded text-sm border ${win === w.key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700'}`}>
            {w.label}
          </button>
        ))}
        <span className="mx-2 text-gray-300">|</span>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="border rounded px-2 py-1 text-sm" />
        <span className="text-gray-400">→</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="border rounded px-2 py-1 text-sm" />
        <button onClick={applyCustom} className="px-3 py-1 rounded text-sm border bg-white">Apply</button>
      </div>

      {sel.rows.length === 0 ? (
        <p className="text-sm text-gray-400">No completed tasks in {sel.label.toLowerCase()}.</p>
      ) : (
        <table className="text-sm w-full max-w-3xl">
          <thead><tr className="text-left text-gray-500 border-b">
            <th className="py-1">Task</th><th>Basis</th><th className="text-right">n</th>
            <th className="text-right">Configured /u</th><th className="text-right">Observed /u</th>
            <th className="text-right">Median dur (m)</th><th className="text-right">Total vol</th>
          </tr></thead>
          <tbody>
            {sel.rows.map((r: RateRow) => {
              const drift = r.observedPerUnit != null && r.configuredPerUnitMinutes > 0
                ? r.observedPerUnit / r.configuredPerUnitMinutes : null
              const hot = drift != null && drift > 1.25
              return (
                <tr key={r.taskType} className="border-b">
                  <td className="py-1 pr-2 font-mono text-xs">{r.taskType}</td>
                  <td className="text-gray-500">{r.basis === 'none' ? 'fixed' : r.basis}</td>
                  <td className="text-right">{r.n}</td>
                  <td className="text-right text-gray-500">{r.basis === 'none' ? '—' : fmtRate(r.configuredPerUnitMinutes)}</td>
                  <td className={`text-right ${hot ? 'text-red-600 font-medium' : ''}`}>{fmtRate(r.observedPerUnit)}</td>
                  <td className="text-right">{r.medianDurationMinutes}</td>
                  <td className="text-right text-gray-500">{r.basis === 'none' ? '—' : r.totalVolume}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
