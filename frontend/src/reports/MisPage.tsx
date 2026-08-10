import { useCallback, useEffect, useState } from 'react'
import { fetchMis, type MisReport, type MisLine } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const pct = (n: number) => `${(Number(n) || 0).toFixed(1)}%`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

const ROWS: { key: keyof MisLine; label: string; strong?: boolean }[] = [
  { key: 'netRevenue', label: 'Net Revenue', strong: true },
  { key: 'rawMaterial', label: '− Raw material' },
  { key: 'packing', label: '− Packing' },
  { key: 'labour', label: '− Direct labour' },   // actual once payroll closes — see labourSource
  { key: 'cm1', label: 'CM1', strong: true },
  { key: 'channelDirect', label: '− Channel costs' },
  { key: 'cm2', label: 'CM2', strong: true },
  { key: 'overhead', label: '− Overheads' },
  { key: 'ebitda', label: 'EBITDA', strong: true },
]

export default function MisPage() {
  const [month, setMonth] = useState(thisMonth())
  const [data, setData] = useState<MisReport | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setErr(''); setData(await fetchMis(month)) }
    catch (e: any) { setErr(/403|forbidden/i.test(e.message) ? 'MIS is visible to the plant manager only.' : 'Failed to load.') }
  }, [month])
  useEffect(() => { load() }, [load])

  const cols: MisLine[] = data ? [...data.channels, data.company] : []
  const csv = () => {
    if (!data) return
    const header = ['Line', ...cols.map(c => c.clientName)].join(',')
    const lines = ROWS.map(r => [r.label, ...cols.map(c => c[r.key])].join(','))
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `mis-${month}.csv`; a.click()
  }

  return (
    <div className="p-4">
      <div className="flex items-center gap-3 mb-4">
        <h1 className="text-xl font-semibold">MIS — Contribution Margin</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" />
        <button onClick={csv} className="ml-auto text-sm border rounded px-3 py-1">Export CSV</button>
      </div>
      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3">{err}</div>}

      {/* Direct labour is the only line here that can be a projection. Say which it is — an estimate
          and an actual differ by every absence and every approved overtime hour in the month, and a
          reader comparing two months has no other way to tell them apart. */}
      {data?.labourSource === 'estimate' && (
        <div className="mb-4 rounded border border-gray-200 bg-gray-50 p-3 text-sm text-gray-600">
          Direct labour is an <strong>estimate</strong> — the full wage register for {month}. It becomes the
          actual payable, net of absences and including approved overtime, once payroll for the month is closed.
        </div>
      )}
      {data?.labourSource === 'actual' && (
        <div className="mb-4 rounded border border-teal-200 bg-teal-50 p-3 text-sm text-teal-800">
          Direct labour is the <strong>actual payable</strong> from closed payroll for {month}.
        </div>
      )}

      {data && data.blendFlags && data.blendFlags.length > 0 && (
        <div className="text-amber-900 bg-amber-50 border border-amber-300 rounded p-3 mb-4">
          <p className="font-semibold">
            ⚠ Some blend products are excluded from CM1 — their ingredient cost isn't computed yet (coming in a later phase).
          </p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-amber-800">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">SKU</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1 text-right">Net Revenue</th>
                </tr>
              </thead>
              <tbody>
                {data.blendFlags.map((f, i) => (
                  <tr key={`${f.channel}-${f.sku}-${i}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4">{f.sku}</td>
                    <td className="p-1 pr-4 text-right">{f.units}</td>
                    <td className="p-1 text-right">{rupees(f.netRevenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && data.costGapFlags && data.costGapFlags.length > 0 && (
        <div className="text-amber-900 bg-amber-50 border border-amber-300 rounded p-3 mb-4">
          <p className="font-semibold">
            ⚠ Some lines are excluded from CM1 — missing price or cost data (complete the SKU price / product config to include them).
          </p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-amber-800">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">SKU</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1 pr-4 text-right">Net Revenue</th>
                  <th className="p-1">Reason</th>
                </tr>
              </thead>
              <tbody>
                {data.costGapFlags.map((f, i) => (
                  <tr key={`${f.channel}-${f.sku}-${i}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4">{f.sku}</td>
                    <td className="p-1 pr-4 text-right">{f.units}</td>
                    <td className="p-1 pr-4 text-right">{rupees(f.netRevenue)}</td>
                    <td className="p-1">{f.reason === 'unpriced' ? 'Missing price' : f.reason === 'zero_raw_cost' ? 'Zero material cost (unpriced)' : 'Missing cost'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && data.costWarnings && data.costWarnings.length > 0 && (
        <div className="text-sky-900 bg-sky-50 border border-sky-300 rounded p-3 mb-4">
          <p className="font-semibold">
            ⓘ Some lines are counted, but their packing cost is ₹0 — set the SKU's packing BOM / price its packing materials so COGS is complete.
          </p>
          <div className="overflow-x-auto mt-2">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-sky-800">
                  <th className="p-1 pr-4">Client</th>
                  <th className="p-1 pr-4">SKU</th>
                  <th className="p-1 pr-4 text-right">Units</th>
                  <th className="p-1">Reason</th>
                </tr>
              </thead>
              <tbody>
                {data.costWarnings.map((f, i) => (
                  <tr key={`${f.channel}-${f.sku}-${i}`}>
                    <td className="p-1 pr-4">{f.clientName}</td>
                    <td className="p-1 pr-4">{f.sku}</td>
                    <td className="p-1 pr-4 text-right">{f.units}</td>
                    <td className="p-1">Zero packing cost</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm border-collapse">
            <thead>
              <tr><th className="text-left p-2">Line</th>
                {cols.map(c => <th key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'font-bold border-l' : ''}`}>{c.clientName}</th>)}</tr>
            </thead>
            <tbody>
              {ROWS.map(r => (
                <tr key={r.key} className={r.strong ? 'font-semibold bg-gray-50' : ''}>
                  <td className="p-2">{r.label}</td>
                  {cols.map(c => <td key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'border-l' : ''}`}>{rupees(c[r.key] as number)}</td>)}
                </tr>
              ))}
              <tr className="text-xs text-gray-500">
                <td className="p-2">EBITDA %</td>
                {cols.map(c => <td key={c.channel} className={`text-right p-2 ${c.channel === '__company__' ? 'border-l' : ''}`}>{pct(c.ebitdaPct)}</td>)}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
