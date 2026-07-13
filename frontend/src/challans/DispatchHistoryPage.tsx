import { Fragment, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { DATE_PRESETS, rangeFor, type Preset } from '../lib/dateRange'

interface Row {
  poNumber: string; clientName: string | null; clientGstin: string; status: 'open' | 'closed'
  closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; grnUploaded: boolean; dispatchTargetDate: string; dispatchedAt: string | null; challanIds: string[]
}
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit' })
const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
const td = 'px-3 py-2 text-sm'

export default function DispatchHistoryPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [preset, setPreset] = useState<Preset>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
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
      const { from, to } = rangeFor(preset, customFrom, customTo)
      const q = new URLSearchParams()
      if (from) q.set('from', from); if (to) q.set('to', to)
      const r = await apiGet<{ rows: Row[] }>(`/po/dispatch-history${q.toString() ? `?${q}` : ''}`)
      setRows(r.rows)
    } catch (e) { setErr((e as Error).message) } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [preset, customFrom, customTo])   // eslint-disable-line

  // Upload the client's GRN against a specific challan; reconciles received vs dispatched. Multiple GRNs per PO are allowed.
  const uploadGrn = async (challanId: string, file: File, rowKeyToRefresh?: string) => {
    setBusyId(challanId); setErr(null)
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const rd = new FileReader()
        rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
        rd.onerror = () => reject(new Error('file_read_failed'))
        rd.readAsDataURL(file)
      })
      await apiPost(`/challans/${challanId}/grn`, { dataBase64 })
      if (rowKeyToRefresh) {
        setKids(p => { const { [rowKeyToRefresh]: _drop, ...rest } = p; return rest })
        if (open[rowKeyToRefresh]) await fetchKids(rowKeyToRefresh)
      }
      await load()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'po_mismatch') msg = `PO mismatch — GRN names ${j.grnPo}, challan is for ${(j.challanPos ?? []).join(', ') || '—'}`
        else if (j.error === 'duplicate_grn') msg = 'That GRN file is already uploaded.'
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setBusyId(null) }
  }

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

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-3">Dispatch History</h1>
      <div className="flex gap-2 flex-wrap mb-3">
        {DATE_PRESETS.map(p => (
          <button key={p.key} onClick={() => setPreset(p.key)}
            className={`px-2 py-1 rounded text-sm ${preset === p.key ? 'bg-gray-800 text-white' : 'bg-gray-100 text-gray-700'}`}>{p.label}</button>
        ))}
      </div>
      {preset === 'custom' && (
        <div className="flex gap-2 mb-3">
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customTo} onChange={e => setCustomTo(e.target.value)} />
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
            <th className={th}>Upload GRN</th>
            <th className={`${th} text-right`}>MLOT</th>
            <th className={th}>Dispatched On</th>
            <th className={th}>Target Date</th>
          </tr></thead>
          <tbody>
            {rows.map(r => {
              const k = rowKey(r)
              const lastChallanId = r.challanIds[r.challanIds.length - 1]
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
                  <td className={td}>{
                    lastChallanId
                      ? <label className="text-xs text-blue-600 cursor-pointer whitespace-nowrap">
                          {busyId === lastChallanId ? '…' : 'Upload GRN'}
                          <input type="file" accept="application/pdf" className="hidden" disabled={busyId === lastChallanId}
                            onChange={e => { const f = e.target.files?.[0]; if (f) uploadGrn(lastChallanId, f, k) }} />
                        </label>
                      : <span className="text-gray-400">—</span>
                  }</td>
                  <td className={`${td} text-right ${r.mlotTotal ? 'text-red-600' : ''}`}>{inr(r.mlotTotal)}</td>
                  <td className={`${td} font-medium`}>{r.dispatchedAt ? fmtDate(r.dispatchedAt) : '—'}</td>
                  <td className={`${td} text-gray-500`}>{fmtDate(r.dispatchTargetDate)}</td>
                </tr>
                {open[k] && (
                  kids[k] == null
                    ? <tr key={`${k}-loading`} className="border-t border-gray-50 bg-gray-50/50"><td className={td} colSpan={11}>Loading…</td></tr>
                    : kids[k].length === 0
                      ? <tr key={`${k}-empty`} className="border-t border-gray-50 bg-gray-50/50"><td className={td} colSpan={11}>No dispatch events.</td></tr>
                      : kids[k].map(d => (
                        <tr key={d.challanId} className="border-t border-gray-50 bg-gray-50/50">
                          <td className={td}></td>
                          <td className={td}><Link className="text-blue-600" to={`/dispatch/${d.challanId}`}>{d.challanNo ?? d.invoiceNo ?? '—'}</Link></td>
                          <td className={td} colSpan={3}></td>
                          <td className={`${td} text-right`}>{inr(d.dispatchedValue)}</td>
                          <td className={`${td} text-right`}>{inr(d.receivedValue)}</td>
                          <td className={td}>{
                            <label className="text-xs text-blue-600 cursor-pointer whitespace-nowrap">
                              {busyId === d.challanId ? '…' : 'Upload GRN'}
                              <input type="file" accept="application/pdf" className="hidden" disabled={busyId === d.challanId}
                                onChange={e => { const f = e.target.files?.[0]; if (f) uploadGrn(d.challanId, f, k) }} />
                            </label>
                          }</td>
                          <td className={td}></td>
                          <td className={`${td} font-medium`}>{d.dispatchedAt ? fmtDate(d.dispatchedAt) : '—'}</td>
                          <td className={td}></td>
                        </tr>
                      ))
                )}
              </Fragment>
              )
            })}
            {!loading && rows.length === 0 && <tr><td className={td} colSpan={11}>No POs in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
