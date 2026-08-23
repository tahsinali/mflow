import { Fragment, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

interface Row {
  poNumber: string; clientName: string | null; clientShortName: string | null; clientGstin: string; status: 'open' | 'closed'
  closeReason: 'all_dispatched' | 'expired' | null
  // orderedValue/dispatchedValue/receivedValue/mlotTotal are the PO's LIFETIME totals — kept on the same
  // basis so a row never looks internally inconsistent (e.g. a fully-shipped PO reading as "partially
  // delivered" just because part of it shipped outside the selected window). dispatchedInWindow is the
  // one period-scoped figure — used only for the totals strip, not shown per row.
  orderedValue: number; dispatchedValue: number; receivedValue: number | null; dispatchedInWindow: number | null
  mlotTotal: number | null; mlotProvisional: boolean; grnUploaded: boolean
  dispatchTargetDate: string; dispatchedAt: string | null; dispatchDays: string[]; challanIds: string[]
}
type RangeKey = 'today' | 'yesterday' | 'last7' | 'last30' | 'mtd' | 'custom'
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', yesterday: 'Yesterday', last7: 'Last 7 days', last30: 'Last 30 days', mtd: 'Month to date', custom: 'Custom' }
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' })
const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
const td = 'px-3 py-2 text-sm'

export default function DispatchHistoryPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Client filter is client-side (the whole fetched page is small enough); the dispatch-date range is
  // server-side (range/from/to query params, same preset pattern as the Demand Dashboard / SKU Profit
  // pages) so a wide "Last 30 days" doesn't drag in the org's entire dispatch history unfiltered.
  const [clientFilter, setClientFilter] = useStickyState('dispatch.history.client')
  const [range, setRange] = useStickyState('dispatch.history.range', 'last7')
  const [customFrom, setCustomFrom] = useStickyState('dispatch.history.from', '')
  const [customTo, setCustomTo] = useStickyState('dispatch.history.to', '')
  const customReady = range !== 'custom' || (!!customFrom && !!customTo)
  const [closingKey, setClosingKey] = useState<string | null>(null)
  const [closeReasonKey, setCloseReasonKey] = useState<string | null>(null)   // row whose reason-entry is open
  const [closeReason, setCloseReason] = useState('')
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
      const q = new URLSearchParams({ range })
      if (range === 'custom' && customFrom && customTo) { q.set('from', customFrom); q.set('to', customTo) }
      const r = await apiGet<{ rows: Row[] }>(`/po/dispatch-history?${q.toString()}`)
      setRows(r.rows)
    } catch {
      setErr('Dispatch history is available to the plant manager only.')
    } finally { setLoading(false); setLoaded(true) }
  }
  // Reload on preset change; for custom, only once both dates are picked (avoids a pointless fallback fetch).
  useEffect(() => { if (customReady) load() }, [range, customFrom, customTo]) // eslint-disable-line react-hooks/exhaustive-deps

  // User-owned close: a fully-dispatched PO drops off Prepare Dispatch but stays 'open' here until closed.
  // Reason is required — surfaced inline (same pattern as job-cancel) rather than a bare confirm, since
  // "why" matters more once short-closes get common (units left undispatched become MLOT either way).
  const closePo = async (r: Row) => {
    const reason = closeReason.trim()
    if (!reason) return
    const k = rowKey(r)
    setClosingKey(k); setErr(null)
    try {
      await apiPost('/challans/close-po', { poNumber: r.poNumber, clientGstin: r.clientGstin, reason })
      setCloseReasonKey(null); setCloseReason('')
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

  // Distinct clients (by name — a no-GSTIN PO still filters cleanly) across the fetched (already
  // date-windowed) rows, for the ≥2 gate on the client dropdown.
  const clientSet = new Set<string>()
  for (const r of rows) { const c = (r.clientName ?? '').trim(); if (c) clientSet.add(c) }
  const clients = [...clientSet].sort((a, b) => a.localeCompare(b))

  usePruneStaleFilter(clientFilter, setClientFilter, clients, loaded)

  const visible = rows.filter(r => !clientFilter || (r.clientName ?? '').trim() === clientFilter)

  // Totals across exactly what's on screen. GRN/MLOT are null on POs with no GRN / still open — summed as 0.
  // Ordered/GRN/MLOT are whole-PO lifetime sums (matching the table's per-row basis). Dispatched is the
  // one exception: it sums dispatchedInWindow (₹ that actually shipped in the selected period) — a PO
  // that also shipped outside the window doesn't inflate this figure, even though its row still shows its
  // full lifetime "Dispatched" for internal consistency with "Ordered".
  const sum = (f: (r: Row) => number | null) => visible.reduce((a, r) => a + (f(r) ?? 0), 0)
  const totals = [
    { label: 'Ordered', value: sum(r => r.orderedValue) },
    { label: 'Dispatched (period)', value: sum(r => r.dispatchedInWindow ?? r.dispatchedValue) },
    { label: 'GRN', value: sum(r => r.receivedValue) },
    { label: 'MLOT', value: sum(r => r.mlotTotal), warn: true },
  ]

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-3">Dispatch History</h1>

      {/* Totals — Ordered / Dispatched / GRN / MLOT across the filtered POs. Ordered/GRN/MLOT are lifetime
          PO totals; only Dispatched is scoped to the selected date range (see title on that tile). */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
        {totals.map(t => (
          <div key={t.label} className="border border-gray-100 rounded px-3 py-2 bg-gray-50"
            title={t.label === 'Dispatched (period)' ? 'Only the ₹ dispatched within the selected date range — other tiles and the table below show each PO\'s full lifetime totals.' : undefined}>
            <p className="text-[11px] uppercase tracking-wide text-gray-500">{t.label}</p>
            <p className={`text-lg font-semibold ${t.warn && t.value ? 'text-red-600' : 'text-gray-900'}`}>{inr(t.value)}</p>
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 flex-wrap mb-3">
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Dispatched
          <select value={range} onChange={e => setRange(e.target.value)}
            aria-label="Dispatch date range"
            className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white">
            {(Object.keys(RANGE_LABELS) as RangeKey[]).map(k => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
          </select>
        </label>
        {range === 'custom' && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={e => setCustomFrom(e.target.value)}
              aria-label="Custom range start" className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
            <span className="text-gray-400">→</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)}
              aria-label="Custom range end" className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
          </label>
        )}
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
      </div>
      {range === 'custom' && !customReady && <p className="text-[11px] text-amber-500 -mt-2 mb-2">Pick both dates.</p>}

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
                  <td className={td} title={r.clientShortName ? (r.clientName ?? undefined) : undefined}>{r.clientShortName ?? r.clientName ?? '—'}</td>
                  <td className={td}>
                    <span className={`px-2 py-0.5 rounded text-xs ${r.status === 'closed' ? 'bg-gray-200 text-gray-700' : 'bg-green-100 text-green-700'}`}>{r.status}{r.closeReason === 'expired' ? ' · expired' : ''}</span>
                    {r.status === 'open' && (
                      <button type="button" className="ml-2 text-xs text-red-600 hover:underline disabled:opacity-50 disabled:no-underline"
                        disabled={closingKey === k}
                        onClick={() => { const opening = closeReasonKey !== k; setCloseReasonKey(opening ? k : null); setCloseReason('') }}>
                        {closingKey === k ? '…' : closeReasonKey === k ? 'close' : 'Close'}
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
                {closeReasonKey === k && (
                  <tr className="border-t border-gray-50 bg-red-50/50">
                    <td className={td} colSpan={10}>
                      <p className="text-xs text-gray-600 mb-1">Close {r.poNumber}? Any undispatched balance becomes MLOT. A reason is required.</p>
                      <div className="flex items-center gap-2">
                        <input value={closeReason} onChange={e => setCloseReason(e.target.value)} placeholder="Reason (e.g. client cancelled the balance)"
                          className="flex-1 max-w-sm border border-gray-200 rounded px-2 py-1 text-sm" autoFocus />
                        <button type="button" disabled={!closeReason.trim() || closingKey === k} onClick={() => closePo(r)}
                          className="bg-red-600 text-white rounded px-3 py-1 text-xs font-semibold disabled:opacity-40">
                          {closingKey === k ? 'Closing…' : 'Confirm close'}
                        </button>
                        <button type="button" onClick={() => { setCloseReasonKey(null); setCloseReason('') }} className="text-xs text-gray-500">Cancel</button>
                      </div>
                    </td>
                  </tr>
                )}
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
