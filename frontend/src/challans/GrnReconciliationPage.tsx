import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

// #5: persistent GRN reconciliation — every dispatched challan, paginated + searchable, with a per-row
// GRN upload. Replaces the ephemeral on-challan-screen-only GRN (which vanished after dispatch).
interface Row {
  _id: string; challanNo?: string; poNumbers: string[]; dispatchedAt?: string; status: string
  dispatchedValue: number; grnValue: number | null; discrepancy: number | null; grnUploaded: boolean; grnCount: number
}
interface ListResp { rows: Row[]; page: number; pageSize: number; total: number; totalPages: number }

const inr = (n?: number | null) => n == null ? '—' : `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
const dateVal = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—'

export default function GrnReconciliationPage() {
  const [data, setData] = useState<ListResp | null>(null)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(1)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [err, setErr] = useState('')

  const load = () => apiGet<ListResp>(`/challans/grn-list?page=${page}&q=${encodeURIComponent(q)}`)
    .then(setData).catch(e => setErr(String(e.message ?? e)))
  useEffect(() => { load() }, [page]) // eslint-disable-line react-hooks/exhaustive-deps
  // Reset to page 1 on a new search.
  const search = () => { setPage(1); apiGet<ListResp>(`/challans/grn-list?page=1&q=${encodeURIComponent(q)}`).then(setData).catch(e => setErr(String(e.message ?? e))) }

  const upload = async (row: Row, file: File) => {
    setBusyId(row._id); setErr('')
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
        r.onerror = () => reject(new Error('file_read_failed'))
        r.readAsDataURL(file)
      })
      await apiPost(`/challans/${row._id}/grn`, { dataBase64 })
      await load()
    } catch (e: any) {
      let msg = String(e.message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'po_mismatch') msg = `PO mismatch — GRN names ${j.grnPo}, challan is for ${(j.challanPos ?? []).join(', ') || '—'}`
        else if (j.error === 'duplicate_grn') msg = 'That GRN file is already on this challan.'
        else if (j.error === 'grn_exists') msg = 'This PO already has a GRN — only one GRN per PO is allowed.'
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setBusyId(null) }
  }

  const th = 'text-left font-semibold text-gray-500 px-2 py-1.5 whitespace-nowrap'
  const td = 'px-2 py-1.5 whitespace-nowrap'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-6xl mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">GRN Reconciliation</h1>
      <div className="flex gap-2">
        <input value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()}
          placeholder="Search challan no / PO number…" className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={search} className="bg-blue-600 text-white rounded-lg px-4 text-sm font-medium">Search</button>
      </div>
      {err && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{err}</p>}

      <div className="bg-white rounded-lg shadow-sm overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="border-b border-gray-100">
            <tr>
              <th className={th}>Challan</th><th className={th}>PO</th><th className={th}>Dispatched</th>
              <th className={`${th} text-right`}>Disp. value</th><th className={th}>GRN</th>
              <th className={`${th} text-right`}>GRN value</th><th className={`${th} text-right`}>Discrepancy</th>
            </tr>
          </thead>
          <tbody>
            {data?.rows.map(r => (
              <tr key={r._id} className="border-b border-gray-50 last:border-0">
                <td className={`${td} font-medium text-gray-900`}>{r.challanNo || '—'}</td>
                <td className={`${td} text-gray-600`}>{r.poNumbers.join(', ') || '—'}</td>
                <td className={`${td} text-gray-500`}>{dateVal(r.dispatchedAt)}</td>
                <td className={`${td} text-right tabular-nums`}>{inr(r.dispatchedValue)}</td>
                <td className={td}>
                  {r.grnUploaded ? (
                    // One GRN per PO — once uploaded, no more.
                    <span className="text-green-700 font-medium">✓ GRN uploaded</span>
                  ) : (
                    <label className="text-blue-600 cursor-pointer font-medium">
                      {busyId === r._id ? '…' : 'Upload GRN'}
                      <input type="file" accept="application/pdf" className="hidden" disabled={busyId === r._id}
                        onChange={e => { const f = e.target.files?.[0]; if (f) upload(r, f) }} />
                    </label>
                  )}
                </td>
                <td className={`${td} text-right tabular-nums`}>{inr(r.grnValue)}</td>
                <td className={`${td} text-right tabular-nums font-medium ${r.discrepancy ? 'text-red-600' : 'text-gray-400'}`}>
                  {r.discrepancy == null ? '—' : inr(r.discrepancy)}
                </td>
              </tr>
            ))}
            {data && data.rows.length === 0 && (
              <tr><td colSpan={7} className="px-2 py-6 text-center text-gray-400">No dispatched challans match.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {data && data.totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}
            className="text-blue-600 disabled:text-gray-300 font-medium">← Prev</button>
          <span className="text-gray-500">Page {data.page} of {data.totalPages} · {data.total} challans</span>
          <button onClick={() => setPage(p => Math.min(data.totalPages, p + 1))} disabled={page >= data.totalPages}
            className="text-blue-600 disabled:text-gray-300 font-medium">Next →</button>
        </div>
      )}
    </div>
  )
}
