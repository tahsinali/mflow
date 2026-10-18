import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet } from '../api/client'
import { fmtDayMonth } from './dates'

// Open POs whose expiry date cannot be right — before the PO was entered, or over 30 days after (most are read off
// emailed PDFs, unconfirmed). They are never closed automatically (Tahsin 2026-10-18); fix the date or close them.
interface Row { draftId: string; client: string; poNumbers: string[]; entered: string; target: string | null; expiry: string }

export default function PoDatesToCheck() {
  const [rows, setRows] = useState<Row[] | null>(null)
  useEffect(() => { let live = true; apiGet<Row[]>('/planner/po-dates-to-check').then(r => { if (live) setRows(r) }, () => {}); return () => { live = false } }, [])
  if (!rows?.length) return null
  return (
    <details className="rounded-2xl border border-warn bg-warn-soft/40 px-3.5 py-2.5 text-sm">
      <summary className="cursor-pointer font-bold">
        {rows.length} open PO{rows.length === 1 ? '' : 's'} with an expiry date to check
        <span className="ml-2 font-normal text-ink-soft">— not closed automatically until the date is right</span>
      </summary>
      <p className="mt-1 text-xs text-ink-soft">
        A PO closes 2 days after its expiry. These have an expiry before they were entered into MFlow (or over 30 days after), so the date is
        probably wrong — often a PO forwarded or added late. Fix the expiry, or close the PO, in <Link to="/po/list" className="font-bold text-accent-ink underline">Sales Orders</Link>.
      </p>
      <table className="mt-2 w-full text-xs tabular-nums">
        <thead><tr className="text-left text-ink-faint"><th className="py-1">Client</th><th>PO</th><th>Entered</th><th>Target</th><th>Expiry on the PO</th></tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.draftId} className="border-t border-line-soft">
              <td className="py-1 pr-2">{r.client}</td>
              <td className="pr-2 font-mono">{r.poNumbers.slice(0, 3).join(', ')}{r.poNumbers.length > 3 ? ` +${r.poNumbers.length - 3}` : ''}</td>
              <td className="pr-2">{fmtDayMonth(r.entered)}</td>
              <td className="pr-2">{r.target ? fmtDayMonth(r.target) : '—'}</td>
              <td className="font-bold text-bad">{fmtDayMonth(r.expiry)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}
