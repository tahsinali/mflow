import { Fragment, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

interface Row {
  poNumber: string; clientName: string | null; clientGstin: string; status: 'open' | 'closed'
  closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; mlotProvisional: boolean; grnUploaded: boolean
  dispatchTargetDate: string; dispatchedAt: string | null; dispatchDays: string[]; challanIds: string[]
}
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' })
const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
const td = 'px-3 py-2 text-sm'

export default function DispatchHistoryPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Client + dispatch-day filters — mirror the All Tasks board. Both survive a refresh (sessionStorage)
  // and stack; the whole PO list is fetched once and filtered client-side. The date presets are gone.
  const [clientFilter, setClientFilter] = useStickyState('dispatch.history.client')
  const [dateFilter, setDateFilter] = useStickyState('dispatch.history.date')
  const [closingKey, setClosingKey] = useState<string | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [kids, setKids] = useState<Record<string, any[]>>({})
  const rowKey = (r: Row) => `${r.poNumber}|${r.clientGstin}`

  async function fetchKids(k: string) {
    const [poNumber, clientGstin] = k.split('|')
    try {
      const { dispatches } = await apiGet<{ dispatches: any[] }>(`/challans/by-po?poNumber=${encodeURIComponent(poNumber)}&clientGstin=${encodeURIComponent(clientGstin)}`)
      setKids(p => ({ ...p, [k]: dispatches }))
    } catch (e) { setErr(String((e as Error).message ?? e)) }
  }

  async function toggle(r: Row) {
    const k = rowKey(r); setOpen(o => ({ ...o, [k]: !o[k] }))
    if (!kids[k]) await fetchKids(k)
  }

  const load = async () => {
    setLoading(true); setErr(null)
    try {
      const r = await apiGet<{ rows: Row[] }>('/po/dispatch-history')
      setRows(r.rows)
    } catch {
      setErr('Dispatch history is available to the plant manager only.')
    } finally { setLoading(false); setLoaded(true) }
  }
  useEffect(() => { load() }, [])

  // User-owned close: a fully-dispatched PO drops off Prepare Dispatch but stays 'open' here until closed.
  const closePo = async (r: Row) => {
    if (!window.confirm(`Close PO ${r.poNumber}? Any undispatched balance becomes MLOT.`)) return
    const k = rowKey(r)
    setClosingKey(k); setErr(null)
    try {
      await apiPost('/challans/close-po', { poNumber: r.poNumber, clientGstin: r.clientGstin })
      setKids(p => { const { [k]: _drop, ...rest } = p; return rest })
      await load()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'po_closed') msg = 'That PO is already closed.'
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setClosingKey(null) }
  }

  // Distinct clients (by name — a no-GSTIN PO still filters cleanly) + dispatch days across the whole
  // list, for the ≥2 gate on the client dropdown and the date input's min/max clamp.
  const clientSet = new Set<string>()
  for (const r of rows) { const c = (r.clientName ?? '').trim(); if (c) clientSet.add(c) }
  const clients = [...clientSet].sort((a, b) => a.localeCompare(b))
  const daySet = new Set<string>()
  for (const r of rows) for (const d of r.dispatchDays) daySet.add(d)
  const days = [...daySet].sort()

  usePruneStaleFilter(clientFilter, setClientFilter, clients, loaded)

  // Client narrows by name; date matches ANY day the PO shipped on (partial loads across days each count).
  const visible = rows.filter(r =>
    (!clientFilter || (r.clientName ?? '').trim() === clientFilter) &&
    (!dateFilter || r.dispatchDays.includes(dateFilter)),
  )

  // Totals across exactly what's on screen. GRN/MLOT are null on POs with no GRN / still open — summed as 0.
  const sum = (f: (r: Row) => number | null) => visible.reduce((a, r) => a + (f(r) ?? 0), 0)
  const totals = [
    { label: 'Ordered', value: sum(r => r.orderedValue) },
    { label: 'Dispatched', value: sum(r => r.dispatchedValue) },
    { label: 'GRN', value: sum(r => r.receivedValue) },
    { label: 'MLOT', value: sum(r => r.mlotTotal), warn: true },
  ]

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-3">Dispatch History</h1>

      {/* Totals — Ordered / Dispatched / GRN / MLOT across the filtered POs. */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
        {totals.map(t => (
          <div key={t.label} className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">{t.label}</p>
            <p className={`text-lg font-semibold ${t.warn && t.value ? 'text-red-600' : 'text-gray-900'}`}>{inr(t.value)}</p>
          </div>
        ))}
      </div>

      {(clients.length >= 2 || days.length > 0 || dateFilter) && (
        <div className="flex items-center gap-2 flex-wrap mb-3">
          {clients.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Client
              <select value={clientFilter} onChange={e => setClientFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[11rem]">
                <option value="">All clients</option>
                {clients.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}
          {(days.length > 0 || dateFilter) && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Dispatched
              <input type="date" value={dateFilter}
                min={days[0]} max={days[days.length - 1]}
                onChange={e => setDateFilter(e.target.value)}
                aria-label="Filter by dispatch date"
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white text-gray-700" />
              {dateFilter && (
                <button onClick={() => setDateFilter('')} aria-label="Clear dispatch date"
                  className="text-gray-400 hover:text-gray-600 px-1 leading-none">✕</button>
              )}
            </label>
          )}
        </div>
      )}

      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      <div className="overflow-x-auto border border-gray-100 rounded">
        <table className="w-full">
          <thead className="bg-gray-50"><tr>
            <th className={th}></th>
            <th className={th}>PO</th><th className={th}>Client</th><th className={th}>Status</th>
            <th className={`${th} text-right`}>Ordered</th><th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`}>Received (GRN)</th>
            <th className={`${th} text-right`}>MLOT</th>
            <th className={th}>Dispatched On</th>
            <th className={th}>Target Date</th>
          </tr></thead>
          <tbody>
            {visible.map(r => {
              const k = rowKey(r)
              return (
              <Fragment key={k}>
                <tr className="border-t border-gray-100">
                  <td className={td}>
                    <button type="button" className="text-gray-500 hover:text-gray-800 w-4" onClick={() => toggle(r)}>
                      {open[k] ? '▾' : '▸'}
                    </button>
                  </td>
                  <td className={td}>{r.challanIds[0] ? <Link className="text-blue-600" to={`/dispatch/${r.challanIds[0]}`}>{r.poNumber}</Link> : r.poNumber}</td>
                  <td className={td}>{r.clientName ?? '—'}</td>
                  <td className={td}>
                    <span className={`px-2 py-0.5 rounded text-xs ${r.status === 'closed' ? 'bg-gray-200 text-gray-700' : 'bg-green-100 text-green-700'}`}>{r.status}{r.closeReason === 'expired' ? ' · expired' : ''}</span>
                    {r.status === 'open' && (
                      <button type="button" className="ml-2 text-xs text-red-600 hover:underline disabled:opacity-50 disabled:no-underline"
                        disabled={closingKey === k} onClick={() => closePo(r)}>
                        {closingKey === k ? '…' : 'Close'}
                      </button>
                    )}
                  </td>
                  <td className={`${td} text-right`}>{inr(r.orderedValue)}</td>
                  <td className={`${td} text-right`}>{inr(r.dispatchedValue)}</td>
                  <td className={`${td} text-right`}>{inr(r.receivedValue)}</td>
                  <td className={`${td} text-right ${r.mlotTotal ? (r.mlotProvisional ? 'text-amber-600' : 'text-red-600') : ''}`}
                    title={r.mlotProvisional ? 'Provisional — reconciliation gap so far on an open PO (dispatched − received). May change as more ships; finalises when the PO closes.' : undefined}>
                    {r.mlotProvisional && r.mlotTotal != null ? '~' : ''}{inr(r.mlotTotal)}{r.mlotProvisional && r.mlotTotal != null ? '*' : ''}
                  </td>
                  <td className={`${td} font-medium`}>{r.dispatchedAt ? fmtDate(r.dispatchedAt) : '—'}</td>
                  <td className={`${td} text-gray-500`}>{fmtDate(r.dispatchTargetDate)}</td>
                </tr>
                {open[k] && (
                  kids[k] == null
                    ? <tr key={`${k}-loading`} className="border-t border-gray-50 bg-gray-50/50"><td className={td} colSpan={10}>Loading…</td></tr>
                    : kids[k].length === 0
                      ? <tr key={`${k}-empty`} className="border-t border-gray-50 bg-gray-50/50"><td className={td} colSpan={10}>No dispatch events.</td></tr>
                      : kids[k].map(d => (
                        <tr key={d.challanId} className="border-t border-gray-50 bg-gray-50/50">
                          <td className={td}></td>
                          <td className={td}><Link className="text-blue-600" to={`/dispatch/${d.challanId}`}>{d.challanNo ?? d.invoiceNo ?? '—'}</Link></td>
                          <td className={td} colSpan={3}></td>
                          <td className={`${td} text-right`}>{inr(d.dispatchedValue)}</td>
                          <td className={td}></td>{/* received (GRN) is PO-level — shown on the parent row */}
                          <td className={td}></td>
                          <td className={`${td} font-medium`}>{d.dispatchedAt ? fmtDate(d.dispatchedAt) : '—'}</td>
                          <td className={td}></td>
                        </tr>
                      ))
                )}
              </Fragment>
              )
            })}
            {!loading && visible.length === 0 && <tr><td className={td} colSpan={10}>{rows.length === 0 ? 'No POs yet.' : 'No POs match the current filters.'}</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-gray-400 mt-2">
        <span className="text-amber-600">~₹ *</span> = provisional MLOT — the reconciliation gap so far on an <b>open</b> PO
        (dispatched − received). It excludes any undispatched balance and finalises when the PO is closed.
      </p>
    </div>
  )
}
