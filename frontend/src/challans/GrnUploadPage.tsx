import { Fragment, useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'

type Resolution = 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
interface Candidate { poNumber: string; clientGstin: string; clientName: string | null }
interface Row {
  fileName?: string; fileHash: string; parsedPoNumber: string | null
  resolution: Resolution; matchedPo?: Candidate; candidatePos?: Candidate[]
  error?: string
  // operator edits:
  poNumber: string; clientGstin: string
  committed?: 'ok' | string    // 'ok' or an error code
}

const badge: Record<Resolution, string> = {
  matched: 'bg-green-100 text-green-700', no_po: 'bg-amber-100 text-amber-700',
  ambiguous: 'bg-amber-100 text-amber-700', duplicate: 'bg-gray-200 text-gray-600',
}

// ── Ingested-GRN list (already-committed receipts) ─────────────────────────────
interface ListRow {
  _id: string; poNumber: string; clientGstin: string; clientName: string | null
  status: 'awaiting' | 'reconciled' | 'discrepancy'; grnCount: number
  grnValue: number | null; dispatchedValue: number | null; variance: number | null; updatedAt: string
}
interface ParsedLine { clientSku: string; batchCode: string | null; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface DetailGrn {
  uploadedAt: string; uploadedByName: string | null; fileUrl: string | null; parsedPoNumber: string | null
  source: 'upload' | 'inbound_email'; sourceEmailFrom: string | null; parsedLines: ParsedLine[]
}
interface Detail { _id: string; grns: DetailGrn[] }

const statusBadge: Record<ListRow['status'], string> = {
  awaiting: 'bg-amber-100 text-amber-700', reconciled: 'bg-green-100 text-green-700', discrepancy: 'bg-red-100 text-red-700',
}
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDateTime = (s: string) => new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

async function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const rd = new FileReader()
    rd.onload = () => resolve(String(rd.result).split(',')[1] ?? '')
    rd.onerror = () => reject(new Error('file_read_failed'))
    rd.readAsDataURL(file)
  })
}

export default function GrnUploadPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  // Ingested-GRN list state.
  const [list, setList] = useState<ListRow[]>([])
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [q, setQ] = useState('')
  const [listErr, setListErr] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState<Record<string, Detail | 'loading'>>({})

  const loadList = useCallback(async (p: number, query: string) => {
    setListErr('')
    try {
      const params = new URLSearchParams({ page: String(p) })
      if (query.trim()) params.set('q', query.trim())
      const r = await apiGet<{ rows: ListRow[]; totalPages: number }>(`/challans/grn-list?${params}`)
      setList(r.rows); setTotalPages(r.totalPages)
    } catch (e) { setListErr(String((e as Error).message ?? e)) }
  }, [])

  // Reload the list when the page changes; the search box drives page back to 1 on submit.
  useEffect(() => { loadList(page, q) /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [page])

  async function toggleDetail(id: string) {
    const isOpen = !open[id]
    setOpen(o => ({ ...o, [id]: isOpen }))
    if (isOpen && !details[id]) {
      setDetails(d => ({ ...d, [id]: 'loading' }))
      try {
        const detail = await apiGet<Detail>(`/challans/grn-list/${id}`)
        setDetails(d => ({ ...d, [id]: detail }))
      } catch (e) { setListErr(String((e as Error).message ?? e)); setDetails(d => { const { [id]: _drop, ...rest } = d; return rest }) }
    }
  }

  async function onFiles(files: FileList | null) {
    if (!files?.length) return
    setBusy(true); setErr('')
    try {
      const payload = await Promise.all([...files].map(async f => ({
        fileName: f.name, fileUrl: await uploadGrnPdf(f, orgId), dataBase64: await toBase64(f),
      })))
      const { results } = await apiPost<{ results: any[] }>('/grn/resolve', { files: payload })
      // Append to the table (dedupe by fileHash) so selecting a second batch of files doesn't wipe the
      // first batch's rows — including any manually-fixed or already-committed ones. An empty fileHash
      // (e.g. a no_file error) can't dedupe, so those just append.
      const mapped: Row[] = results.map(r => ({
        ...r,
        poNumber: r.matchedPo?.poNumber ?? r.parsedPoNumber ?? '',
        clientGstin: r.matchedPo?.clientGstin ?? r.candidatePos?.[0]?.clientGstin ?? '',
      }))
      setRows(prev => {
        const next = [...prev]
        for (const row of mapped) {
          const i = row.fileHash ? next.findIndex(x => x.fileHash === row.fileHash) : -1
          if (i >= 0) next[i] = row; else next.push(row)
        }
        return next
      })
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  function edit(i: number, patch: Partial<Row>) {
    setRows(rs => rs.map((r, j) => j === i ? { ...r, ...patch } : r))
  }

  const canCommit = (r: Row) => r.resolution !== 'duplicate' && !!r.poNumber.trim() && !!r.clientGstin.trim() && r.committed !== 'ok'

  async function commitAll() {
    setBusy(true); setErr('')
    try {
      const items = rows.filter(canCommit).map(r => ({ fileHash: r.fileHash, poNumber: r.poNumber.trim(), clientGstin: r.clientGstin.trim() }))
      if (!items.length) return
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string }[] }>('/grn/commit', { items })
      const byHash = new Map(results.map(x => [x.fileHash, x]))
      setRows(rs => rs.map(r => {
        const res = byHash.get(r.fileHash)
        return res ? { ...r, committed: res.ok ? 'ok' : (res.error ?? 'failed') } : r
      }))
      // A commit adds to the ingested list — refresh it so the new receipt shows up immediately.
      await loadList(page, q)
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <h1 className="text-lg font-semibold mb-1">GRNs</h1>
      <p className="text-xs text-gray-400 mb-3">Drop one or many client GRN PDFs. Each is matched to its PO by the PO number on the document. Fix any that can't be matched, then commit.</p>

      <label className="inline-block px-3 py-2 rounded bg-gray-800 text-white text-sm cursor-pointer">
        {busy ? 'Working…' : 'Choose GRN PDFs'}
        <input type="file" accept="application/pdf" multiple className="hidden" disabled={busy}
          onChange={e => onFiles(e.target.files)} />
      </label>
      {err && <p className="text-sm text-red-600 mt-2">{err}</p>}

      {rows.length > 0 && (
        <>
          <div className="overflow-x-auto border border-gray-100 rounded mt-4">
            <table className="w-full">
              <thead className="bg-gray-50"><tr>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">File</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Parsed PO</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Match</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">PO / Client</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Result</th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.fileHash || i} className="border-t border-gray-100 align-top">
                    <td className="px-3 py-2 text-sm">{r.fileName ?? '—'}</td>
                    <td className="px-3 py-2 text-sm">{r.parsedPoNumber ?? <span className="text-gray-400">none</span>}</td>
                    <td className="px-3 py-2 text-sm">
                      <span className={`px-2 py-0.5 rounded text-xs ${badge[r.resolution]}`}>{r.resolution}</span>
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.resolution === 'matched' || r.resolution === 'duplicate'
                        ? <span>{r.poNumber} · <span className="text-gray-500">{r.matchedPo?.clientName ?? r.clientGstin}</span></span>
                        : r.resolution === 'ambiguous'
                          ? <select className="border rounded px-1 py-0.5 text-sm" value={r.clientGstin}
                              onChange={e => { const c = r.candidatePos?.find(x => x.clientGstin === e.target.value); edit(i, { clientGstin: e.target.value, poNumber: c?.poNumber ?? r.poNumber }) }}>
                              {(r.candidatePos ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.poNumber} · {c.clientName ?? c.clientGstin}</option>)}
                            </select>
                          : <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.committed === 'ok' ? <span className="text-green-600">✓ committed</span>
                        : r.committed ? <span className="text-red-600">{r.committed}</span>
                        : r.resolution === 'duplicate' ? <span className="text-gray-400">already uploaded</span>
                        : r.error ? <span className="text-red-600">{r.error}</span>
                        : <span className="text-gray-400">ready</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button onClick={commitAll} disabled={busy || !rows.some(canCommit)}
            className="mt-3 px-4 py-2 rounded bg-blue-600 text-white text-sm disabled:opacity-50">
            {busy ? 'Committing…' : `Commit ${rows.filter(canCommit).length} GRN(s)`}
          </button>
        </>
      )}

      {/* ── Ingested GRNs ─────────────────────────────────────────────────────── */}
      <div className="mt-8">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-base font-semibold">Ingested GRNs</h2>
          <form onSubmit={e => { e.preventDefault(); setPage(1); loadList(1, q) }} className="flex gap-1">
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="PO / client"
              className="border rounded px-2 py-1 text-sm w-40" />
            <button type="submit" className="px-2 py-1 rounded bg-gray-800 text-white text-xs">Search</button>
          </form>
        </div>
        <p className="text-xs text-gray-400 mb-2">Every committed GRN, uploaded or auto-filed from email. Expand a PO to see the lines parsed off each document — open the source PDF to cross-check the parse.</p>
        {listErr && <p className="text-sm text-red-600 mb-2">{listErr}</p>}

        <div className="overflow-x-auto border border-gray-100 rounded">
          <table className="w-full">
            <thead className="bg-gray-50"><tr>
              <th className="text-left text-xs font-medium text-gray-500 px-3 py-2"></th>
              <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">PO</th>
              <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Client</th>
              <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Status</th>
              <th className="text-right text-xs font-medium text-gray-500 px-3 py-2">GRNs</th>
              <th className="text-right text-xs font-medium text-gray-500 px-3 py-2">Received</th>
              <th className="text-right text-xs font-medium text-gray-500 px-3 py-2">Variance</th>
            </tr></thead>
            <tbody>
              {list.map(r => (
                <Fragment key={r._id}>
                  <tr className="border-t border-gray-100">
                    <td className="px-3 py-2 text-sm">
                      <button type="button" className="text-gray-500 hover:text-gray-800 w-4" onClick={() => toggleDetail(r._id)}>
                        {open[r._id] ? '▾' : '▸'}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-sm font-medium">{r.poNumber}</td>
                    <td className="px-3 py-2 text-sm">{r.clientName ?? r.clientGstin}</td>
                    <td className="px-3 py-2 text-sm"><span className={`px-2 py-0.5 rounded text-xs ${statusBadge[r.status]}`}>{r.status}</span></td>
                    <td className="px-3 py-2 text-sm text-right">{r.grnCount}</td>
                    <td className="px-3 py-2 text-sm text-right">{inr(r.grnValue)}</td>
                    <td className={`px-3 py-2 text-sm text-right ${r.variance ? 'text-red-600' : 'text-gray-500'}`}>{inr(r.variance)}</td>
                  </tr>
                  {open[r._id] && (
                    <tr className="border-t border-gray-50 bg-gray-50/60">
                      <td></td>
                      <td colSpan={6} className="px-3 py-2">
                        {details[r._id] === 'loading' || !details[r._id]
                          ? <span className="text-sm text-gray-400">Loading…</span>
                          : (details[r._id] as Detail).grns.length === 0
                            ? <span className="text-sm text-gray-400">No parsed documents on this receipt.</span>
                            : <div className="space-y-3">
                                {(details[r._id] as Detail).grns.map((g, gi) => (
                                  <div key={gi} className="border border-gray-200 rounded bg-white p-2">
                                    <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                                      <span className="text-xs text-gray-500">
                                        <span className={`px-1.5 py-0.5 rounded text-[11px] mr-1 ${g.source === 'inbound_email' ? 'bg-blue-100 text-blue-700' : 'bg-gray-200 text-gray-600'}`}>
                                          {g.source === 'inbound_email' ? 'email' : 'upload'}
                                        </span>
                                        {fmtDateTime(g.uploadedAt)}
                                        {g.uploadedByName ? ` · ${g.uploadedByName}` : ''}
                                        {g.sourceEmailFrom ? ` · ${g.sourceEmailFrom}` : ''}
                                        {g.parsedPoNumber ? ` · parsed PO ${g.parsedPoNumber}` : ''}
                                      </span>
                                      {g.fileUrl
                                        ? <a href={g.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline">View source PDF ↗</a>
                                        : <span className="text-xs text-gray-400">no file</span>}
                                    </div>
                                    {g.parsedLines.length === 0
                                      ? <p className="text-xs text-gray-400">No lines parsed.</p>
                                      : <table className="w-full">
                                          <thead><tr>
                                            <th className="text-left text-[11px] font-medium text-gray-400 px-2 py-1">SKU</th>
                                            <th className="text-left text-[11px] font-medium text-gray-400 px-2 py-1">Batch</th>
                                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Received</th>
                                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Damaged</th>
                                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Rejected</th>
                                          </tr></thead>
                                          <tbody>
                                            {g.parsedLines.map((l, li) => (
                                              <tr key={li} className="border-t border-gray-100">
                                                <td className="px-2 py-1 text-sm">{l.clientSku}</td>
                                                <td className="px-2 py-1 text-sm text-gray-500">{l.batchCode ?? '—'}</td>
                                                <td className="px-2 py-1 text-sm text-right">{l.receivedQty}</td>
                                                <td className="px-2 py-1 text-sm text-right">{l.damagedQty ?? '—'}</td>
                                                <td className="px-2 py-1 text-sm text-right">{l.rejectedQty ?? '—'}</td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>}
                                  </div>
                                ))}
                              </div>}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {list.length === 0 && <tr><td colSpan={7} className="px-3 py-3 text-sm text-gray-400">No committed GRNs{q ? ' match this search' : ' yet'}.</td></tr>}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-center gap-3 mt-3 text-sm">
            <button disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}
              className="px-2 py-1 rounded border border-gray-200 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">Page {page} / {totalPages}</span>
            <button disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}
              className="px-2 py-1 rounded border border-gray-200 disabled:opacity-40">Next</button>
          </div>
        )}
      </div>
    </div>
  )
}
