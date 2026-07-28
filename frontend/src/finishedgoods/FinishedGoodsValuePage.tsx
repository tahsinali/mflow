import { useEffect, useState } from 'react'
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts'
import { getFgValueReport, type FgValueReport, type FlowValue } from './api'

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 })
const rupee = (n: number) => `₹${inr.format(Math.round(n))}`
const COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#0d9488', '#9333ea', '#ca8a04']

type GstMode = 'ex' | 'incl'

// Mobile-friendly donut: chart with no overflowing slice labels + a compact legend below.
function NlcPieCard({ title, empty, data }: { title: string; empty: string; data: { name: string; value: number }[] }) {
  const total = data.reduce((s, d) => s + d.value, 0)
  return (
    <div className="bg-white rounded-lg shadow-sm p-4">
      <div className="flex justify-between items-baseline gap-2">
        <h2 className="font-semibold text-gray-900 text-sm">{title}</h2>
        <span className="text-xs text-gray-400 shrink-0">at NLC · {rupee(total)}</span>
      </div>
      {data.length === 0 ? (
        <p className="text-xs text-gray-400 py-8 text-center">{empty}</p>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={220}>
            <PieChart>
              <Pie data={data} dataKey="value" nameKey="name" innerRadius={50} outerRadius={85} paddingAngle={1} isAnimationActive={false}>
                {data.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Pie>
              <Tooltip formatter={(v) => rupee(Number(v))} />
            </PieChart>
          </ResponsiveContainer>
          <ul className="mt-2 space-y-1">
            {data.map((d, i) => (
              <li key={d.name} className="flex items-center gap-2 text-xs">
                <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: COLORS[i % COLORS.length] }} />
                <span className="text-gray-700 truncate">{d.name}</span>
                <span className="ml-auto tabular-nums text-gray-500 shrink-0">{rupee(d.value)}</span>
                <span className="tabular-nums text-gray-400 w-9 text-right shrink-0">{total > 0 ? `${Math.round((d.value / total) * 100)}%` : '—'}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

export default function FinishedGoodsValuePage() {
  const [report, setReport] = useState<FgValueReport | null>(null)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [gstMode, setGstMode] = useState<GstMode>('incl')
  const [pieWin, setPieWin] = useState('today') // which window drives the sealed/dispatched pies
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  const load = async (f?: string, t?: string) => {
    setLoading(true); setErr(null)
    try { setReport(await getFgValueReport(f, t)) }
    catch { setErr("Couldn't load the value report — check the backend connection.") }
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])
  const applyCustom = () => { if (from && to) { load(from, to); setPieWin('custom') } }

  // Value at a basis, toggled ex- vs incl-GST.
  const at = (base: number, gst: number) => (gstMode === 'incl' ? base + gst : base)

  // The window driving the sealed/dispatched distribution pies (falls back to the first / Today).
  const selWin = report?.windows.find(w => w.key === pieWin) ?? report?.windows[0]
  const pieData = (rows: { product: string; nlc: number }[] = []) =>
    rows.filter(p => p.nlc > 0).map(p => ({ name: p.product, value: p.nlc }))

  const flowTable = (title: string, subtitle: string, pick: (w: FgValueReport['windows'][number]) => FlowValue) => (
    <div className="bg-white rounded-lg shadow-sm overflow-hidden">
      <div className="px-4 pt-3 pb-2 border-b border-gray-100">
        <h2 className="font-semibold text-gray-900 text-sm">{title}</h2>
        <p className="text-xs text-gray-400">{subtitle}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-gray-400 text-right">
              <th className="text-left font-medium px-4 py-2">Period</th>
              <th className="font-medium px-3 py-2">Units</th>
              <th className="font-medium px-3 py-2">NLC</th>
              <th className="font-medium px-3 py-2">Selling</th>
              <th className="font-medium px-3 py-2">MRP</th>
              <th className="font-medium px-4 py-2">GST</th>
            </tr>
          </thead>
          <tbody>
            {report!.windows.map(w => {
              const f = pick(w)
              return (
                <tr key={w.key} className="border-t border-gray-50 text-right">
                  <td className="text-left px-4 py-2 text-gray-700">{w.label}</td>
                  <td className="px-3 py-2 tabular-nums text-gray-500">{inr.format(f.units)}</td>
                  <td className="px-3 py-2 tabular-nums">{rupee(at(f.nlc, f.gstNlc))}</td>
                  <td className="px-3 py-2 tabular-nums font-medium text-gray-900">{rupee(at(f.selling, f.gstSelling))}</td>
                  <td className="px-3 py-2 tabular-nums">{rupee(at(f.mrp, f.gstMrp))}</td>
                  <td className="px-4 py-2 tabular-nums text-gray-500">{rupee(f.gstSelling)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto space-y-4">
      <div className="flex justify-between items-start gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-gray-900 text-lg">Finished Goods Value</h1>
          <p className="text-xs text-gray-400">Value sealed (produced) and dispatched, at NLC / MRP / Selling. Prices are GST-exclusive.</p>
        </div>
        {/* Ex- vs incl-GST toggle */}
        <div className="inline-flex rounded-md border border-gray-200 overflow-hidden text-xs">
          {(['ex', 'incl'] as const).map(mode => (
            <button key={mode} onClick={() => setGstMode(mode)}
              className={`px-3 py-1.5 font-medium ${gstMode === mode ? 'bg-blue-600 text-white' : 'bg-white text-gray-600'}`}>
              {mode === 'ex' ? 'Ex-GST' : 'Incl. GST'}</button>
          ))}
        </div>
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}
      {loading && !report && <p className="text-sm text-gray-400">Loading…</p>}

      {report && (
        <>
          {/* On-hand snapshot */}
          <div className="bg-white rounded-lg shadow-sm p-4">
            <div className="flex justify-between items-baseline">
              <h2 className="font-semibold text-gray-900 text-sm">On hand now (sealed, not dispatched)</h2>
              <span className="text-xs text-gray-400">{inr.format(report.onHand.units)} units</span>
            </div>
            <div className="grid grid-cols-3 gap-3 mt-3">
              {([['NLC', report.onHand.nlc, report.onHand.gstNlc], ['Selling', report.onHand.selling, report.onHand.gstSelling], ['MRP', report.onHand.mrp, report.onHand.gstMrp]] as const).map(([lbl, base, gst]) => (
                <div key={lbl} className="bg-gray-50 rounded-md p-3">
                  <p className="text-[11px] uppercase tracking-wide text-gray-400">{lbl}</p>
                  <p className="text-lg font-semibold text-gray-900 tabular-nums">{rupee(at(base, gst))}</p>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-gray-400 mt-2">Output GST (5%) on selling value: {rupee(report.onHand.gstSelling)}</p>
          </div>

          {/* On-hand value distribution by product (NLC) */}
          <NlcPieCard title="On-hand value by product" empty="No on-hand stock with an NLC price yet."
            data={(report.onHandByProduct ?? []).filter(p => p.nlc > 0).map(p => ({ name: p.product, value: p.nlc }))} />

          {/* Sealed & dispatched distribution by product — driven by a clickable period selector
              with an inline custom date range. */}
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5 items-center">
              {report.windows.map(w => (
                <button key={w.key} onClick={() => setPieWin(w.key)}
                  className={`px-2.5 py-1 rounded-full text-xs font-medium border ${selWin?.key === w.key
                    ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-200'}`}>
                  {w.label}</button>
              ))}
              <span className="mx-1 h-5 w-px bg-gray-200 shrink-0" />
              <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="From date"
                className="border border-gray-200 rounded px-2 py-1 text-xs" />
              <span className="text-xs text-gray-400">–</span>
              <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label="To date"
                className="border border-gray-200 rounded px-2 py-1 text-xs" />
              <button onClick={applyCustom} disabled={!from || !to || loading}
                className="px-2.5 py-1 rounded-full text-xs font-semibold text-white bg-blue-600 disabled:opacity-40">
                {loading ? '…' : 'Apply'}</button>
            </div>
            <p className="text-[11px] text-gray-400">Windows are IST calendar days; “Today” runs from midnight, “Last 7 days” covers today plus the previous 6. A custom range is inclusive of both end days. Charts value stock at NLC; the GST column in the tables below is output GST on the selling value.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <NlcPieCard title={`Value sealed · ${selWin?.label ?? ''}`} empty="Nothing sealed in this period (with an NLC price)."
                data={pieData(selWin?.sealedByProduct)} />
              <NlcPieCard title={`Value dispatched · ${selWin?.label ?? ''}`} empty="Nothing dispatched in this period (with an NLC price)."
                data={pieData(selWin?.dispatchedByProduct)} />
            </div>
          </div>

          {flowTable('Value sealed', 'Goods produced at Pack & Carton in each window', w => w.sealed)}
          {flowTable('Value dispatched', 'Goods shipped on challans in each window', w => w.dispatched)}

          {report.missingPrices.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
              <p className="text-xs font-semibold text-amber-800">Missing prices — set these in Finished Goods Config so values are complete:</p>
              <ul className="mt-1 space-y-0.5">
                {report.missingPrices.map(m => (
                  <li key={m.clientSku} className="text-xs text-amber-700">
                    <span className="font-mono">{m.clientSku}</span> · {m.productLabel} — missing {m.missing.map(x => x.toUpperCase()).join(', ')}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}
