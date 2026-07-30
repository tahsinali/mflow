import { useCallback, useEffect, useState } from 'react'
import { fetchIncomeStatement, type MisLine } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const ROWS: [keyof MisLine, string, boolean][] = [
  ['netRevenue', 'Net Revenue', true], ['rawMaterial', 'Raw material', false], ['packing', 'Packing', false],
  ['labour', 'Direct labour', false], ['cm1', 'CM1', true], ['channelDirect', 'Channel costs', false],
  ['cm2', 'CM2', true], ['overhead', 'Overheads', false], ['ebitda', 'EBITDA', true],
]

export default function IncomeStatementPage() {
  const [month, setMonth] = useState(thisMonth())
  const [row, setRow] = useState<MisLine | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setErr(''); setRow((await fetchIncomeStatement(month)).company) }
    catch (e: any) { setErr(/403|forbidden/i.test(e.message) ? 'Visible to the plant manager only.' : 'Failed to load.') }
  }, [month])
  useEffect(() => { load() }, [load])

  return (
    <div className="p-4 max-w-md">
      <div className="flex items-center gap-3 mb-4">
        <h1 className="text-xl font-semibold">Monthly Income Statement</h1>
        <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" />
      </div>
      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3">{err}</div>}
      {row && (
        <table className="min-w-full text-sm">
          <tbody>
            {ROWS.map(([k, label, strong]) => (
              <tr key={k} className={strong ? 'font-semibold border-t' : ''}>
                <td className="p-2">{label}</td>
                <td className="text-right p-2">{rupees(row[k] as number)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
