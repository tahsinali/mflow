import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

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

// ── GRN reconciliation overview (every dispatched PO, with or without a GRN) ────
type GrnStatus = 'missing' | 'discrepancy' | 'reconciled'
interface OverviewRow {
  poNumber: string; clientGstin: string; clientName: string | null
  poStatus: 'open' | 'closed'; closeReason: string | null
  dispatchedValue: number; receivedValue: number | null; variance: number
  grnStatus: GrnStatus; grnReceiptId: string | null; grnCount: number
  receivedUnits: number; damagedUnits: number; rejectedUnits: number
  acceptedValue: number; damagedValue: number; rejectedValue: number
  dispatchedAt: string | null; dispatchTargetDate: string
}
interface Counts { all: number; missing: number; discrepancy: number; reconciled: number }
interface ParsedLine { clientSku: string; batchCode: string | null; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface DetailGrn {
  uploadedAt: string; uploadedByName: string | null; fileUrl: string | null; parsedPoNumber: string | null
  source: 'upload' | 'inbound_email'; sourceEmailFrom: string | null; parsedLines: ParsedLine[]
}
interface Detail { _id: string; grns: DetailGrn[] }

const grnBadge: Record<GrnStatus, { cls: string; label: string }> = {
  missing: { cls: 'bg-amber-100 text-amber-700', label: 'pending' },
  discrepancy: { cls: 'bg-red-100 text-red-700', label: 'discrepancy' },
  reconciled: { cls: 'bg-green-100 text-green-700', label: 'reconciled' },
}
type StatusFilter = 'all' | GrnStatus
type SortKey = 'dispatchedAt' | 'dispatchedValue' | 'receivedValue' | 'variance'
const PAGE_SIZE = 50
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const units = (n: number) => n.toLocaleString('en-IN')
const pct = (r: number | null) => r == null ? '—' : `${(r * 100).toFixed(2)}%`
const fmtDate = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'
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

  // Overview list state.
  const [overview, setOverview] = useState<OverviewRow[]>([])
  const [counts, setCounts] = useState<Counts>({ all: 0, missing: 0, discrepancy: 0, reconciled: 0 })
  const [loaded, setLoaded] = useState(false)
  const [listErr, setListErr] = useState('')
  const [status, setStatus] = useStickyState('grn.status', 'all') as [StatusFilter, (v: StatusFilter) => void]
  const [clientFilter, setClientFilter] = useStickyState('grn.client')
  const [q, setQ] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('variance')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [basis, setBasis] = useState<'units' | 'value'>('units')   // quality card: count vs ₹ value
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState<Record<string, Detail | 'loading'>>({})

  const loadOverview = useCallback(async () => {
    setListErr('')
    try {
      const r = await apiGet<{ rows: OverviewRow[]; counts: Counts }>('/challans/grn-overview')
      setOverview(r.rows); setCounts(r.counts)
    } catch (e) { setListErr(String((e as Error).message ?? e)) } finally { setLoaded(true) }
  }, [])
  useEffect(() => { loadOverview() }, [loadOverview])

  async function toggleDetail(row: OverviewRow) {
    if (!row.grnReceiptId) return
    const id = row.grnReceiptId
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

  function sortBy(k: SortKey) {
    if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortKey(k); setSortDir('desc') }
    setPage(1)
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
      // A commit moves a PO from pending → reconciled/discrepancy — refresh the overview.
      await loadOverview()
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
  }

  // Distinct clients for the dropdown (≥2 gate), pruned if a stale sticky value no longer applies.
  const clients = useMemo(() => {
    const s = new Set<string>()
    for (const r of overview) { const c = (r.clientName ?? '').trim(); if (c) s.add(c) }
    return [...s].sort((a, b) => a.localeCompare(b))
  }, [overview])
  usePruneStaleFilter(clientFilter, setClientFilter, clients, loaded)

  // Filter → sort → paginate, all client-side for instant response.
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const dir = sortDir === 'asc' ? 1 : -1
    const num = (v: number | null) => v == null ? -Infinity : v
    return overview
      .filter(r => status === 'all' || r.grnStatus === status)
      .filter(r => !clientFilter || (r.clientName ?? '').trim() === clientFilter)
      .filter(r => !needle || r.poNumber.toLowerCase().includes(needle) || (r.clientName ?? '').toLowerCase().includes(needle) || r.clientGstin.toLowerCase().includes(needle))
      .sort((a, b) => {
        if (sortKey === 'dispatchedAt') return dir * ((a.dispatchedAt ? Date.parse(a.dispatchedAt) : -Infinity) - (b.dispatchedAt ? Date.parse(b.dispatchedAt) : -Infinity))
        return dir * (num(a[sortKey] as number | null) - num(b[sortKey] as number | null))
      })
  }, [overview, status, clientFilter, q, sortKey, sortDir])

  // Quality rollup across exactly the filtered set — so the rates track the client/status/search filters
  // (e.g. one client's damage rate). receivedUnits are accepted good units; damaged + rejected are
  // separate, so delivered = accepted + damaged + rejected and each rate is that column over delivered.
  const quality = useMemo(() => {
    let aU = 0, dU = 0, jU = 0, aV = 0, dV = 0, jV = 0
    for (const r of filtered) {
      aU += r.receivedUnits; dU += r.damagedUnits; jU += r.rejectedUnits
      aV += r.acceptedValue; dV += r.damagedValue; jV += r.rejectedValue
    }
    const byValue = basis === 'value'
    const accepted = byValue ? aV : aU, damaged = byValue ? dV : dU, rejected = byValue ? jV : jU
    const delivered = accepted + damaged + rejected
    const fmt = (n: number) => byValue ? inr(n) : units(n)
    return { byValue, fmt, accepted, damaged, rejected, delivered,
      dmgRate: delivered ? damaged / delivered : null, rejRate: delivered ? rejected / delivered : null,
      acceptedRate: delivered ? accepted / delivered : null }
  }, [filtered, basis])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const pageClamped = Math.min(page, totalPages)
  const visible = filtered.slice((pageClamped - 1) * PAGE_SIZE, pageClamped * PAGE_SIZE)

  const chips: { key: StatusFilter; label: string; n: number }[] = [
    { key: 'all', label: 'All', n: counts.all },
    { key: 'missing', label: 'Pending', n: counts.missing },
    { key: 'discrepancy', label: 'Discrepancy', n: counts.discrepancy },
    { key: 'reconciled', label: 'Reconciled', n: counts.reconciled },
  ]
  const sortArrow = (k: SortKey) => sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''
  const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
  const thNum = 'text-right text-xs font-medium text-gray-500 px-3 py-2 cursor-pointer select-none hover:text-gray-800'
  const td = 'px-3 py-2 text-sm'

  return (
    <div className="p-4 max-w-5xl mx-auto">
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

      {/* ── GRN reconciliation ────────────────────────────────────────────────── */}
      <div className="mt-8">
        <h2 className="text-base font-semibold mb-1">GRN reconciliation</h2>
        <p className="text-xs text-gray-400 mb-3">Every dispatched PO and where its GRN stands. <b>Pending</b> = shipped but no GRN received yet — chase these. Expand a received PO to see the lines parsed off each document and open the source PDF to cross-check the parse.</p>

        {/* Status chips */}
        <div className="flex flex-wrap gap-2 mb-3">
          {chips.map(c => (
            <button key={c.key} type="button" onClick={() => { setStatus(c.key); setPage(1) }}
              className={`px-3 py-1 rounded-full text-xs border ${status === c.key ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-400'}`}>
              {c.label} <span className={status === c.key ? 'text-gray-300' : 'text-gray-400'}>{c.n}</span>
            </button>
          ))}
        </div>

        {/* Client + search filters */}
        <div className="flex items-center gap-2 flex-wrap mb-3">
          {clients.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Client
              <select value={clientFilter} onChange={e => { setClientFilter(e.target.value); setPage(1) }}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[11rem]">
                <option value="">All clients</option>
                {clients.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}
          <label className="flex items-center gap-1 text-xs text-gray-500">
            Search
            <input value={q} onChange={e => { setQ(e.target.value); setPage(1) }} placeholder="PO / client"
              className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white w-40" />
          </label>
        </div>

        {/* Quality rollup — reflects the filters above (client / status / search). Toggle Units vs ₹. */}
        <div className="flex items-center justify-between mb-1">
          <p className="text-[11px] uppercase tracking-wide text-gray-400">Quality of receipts in view</p>
          <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs">
            {(['units', 'value'] as const).map(b => (
              <button key={b} type="button" onClick={() => setBasis(b)}
                className={`px-2.5 py-1 ${basis === b ? 'bg-gray-800 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                {b === 'units' ? 'Units' : '₹ Value'}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Delivered</p>
            <p className="text-lg font-semibold text-gray-900">{quality.fmt(quality.delivered)}</p>
            <p className="text-[11px] text-gray-400">{quality.byValue ? '₹ on GRNs in view' : 'units on GRNs in view'}</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Accepted</p>
            <p className="text-lg font-semibold text-green-700">{quality.fmt(quality.accepted)}</p>
            <p className="text-[11px] text-gray-400">{pct(quality.acceptedRate)} of delivered</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Damaged</p>
            <p className={`text-lg font-semibold ${quality.damaged ? 'text-amber-600' : 'text-gray-900'}`}>{quality.fmt(quality.damaged)}</p>
            <p className="text-[11px] text-gray-400">damage rate {pct(quality.dmgRate)}</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Rejected</p>
            <p className={`text-lg font-semibold ${quality.rejected ? 'text-red-600' : 'text-gray-900'}`}>{quality.fmt(quality.rejected)}</p>
            <p className="text-[11px] text-gray-400">rejection rate {pct(quality.rejRate)}</p>
          </div>
        </div>
        {basis === 'value' && (
          <p className="text-[11px] text-gray-400 -mt-2 mb-3">₹ values each unit at its dispatch price; units on SKUs with no priced dispatch line are excluded from the ₹ rate.</p>
        )}

        {listErr && <p className="text-sm text-red-600 mb-2">{listErr}</p>}

        <div className="overflow-x-auto border border-gray-100 rounded">
          <table className="w-full">
            <thead className="bg-gray-50"><tr>
              <th className={th}></th>
              <th className={th}>PO</th>
              <th className={th}>Client</th>
              <th className={th}>GRN</th>
              <th className={thNum} onClick={() => sortBy('dispatchedValue')}>Dispatched{sortArrow('dispatchedValue')}</th>
              <th className={thNum} onClick={() => sortBy('receivedValue')}>Received{sortArrow('receivedValue')}</th>
              <th className={thNum} onClick={() => sortBy('variance')} title="Dispatched minus received — the value not yet acknowledged by a GRN.">Variance{sortArrow('variance')}</th>
              <th className={`${th} text-right cursor-pointer select-none hover:text-gray-800`} onClick={() => sortBy('dispatchedAt')}>Dispatched On{sortArrow('dispatchedAt')}</th>
            </tr></thead>
            <tbody>
              {visible.map(r => {
                const canExpand = !!r.grnReceiptId && r.grnCount > 0
                const isOpen = r.grnReceiptId ? open[r.grnReceiptId] : false
                return (
                <Fragment key={`${r.poNumber}|${r.clientGstin}`}>
                  <tr className="border-t border-gray-100">
                    <td className={td}>
                      {canExpand
                        ? <button type="button" className="text-gray-500 hover:text-gray-800 w-4" onClick={() => toggleDetail(r)}>{isOpen ? '▾' : '▸'}</button>
                        : <span className="text-gray-200 w-4 inline-block">·</span>}
                    </td>
                    <td className={`${td} font-medium`}>{r.poNumber}</td>
                    <td className={td}>{r.clientName ?? r.clientGstin}</td>
                    <td className={td}>
                      <span className={`px-2 py-0.5 rounded text-xs ${grnBadge[r.grnStatus].cls}`}>{grnBadge[r.grnStatus].label}</span>
                      {r.grnCount > 1 && <span className="text-[11px] text-gray-400 ml-1">×{r.grnCount}</span>}
                    </td>
                    <td className={`${td} text-right`}>{inr(r.dispatchedValue)}</td>
                    <td className={`${td} text-right`}>{inr(r.receivedValue)}</td>
                    <td className={`${td} text-right ${r.variance ? (r.grnStatus === 'missing' ? 'text-amber-600' : 'text-red-600') : 'text-gray-400'}`}>{inr(r.variance)}</td>
                    <td className={`${td} text-right text-gray-500`}>{fmtDate(r.dispatchedAt)}</td>
                  </tr>
                  {isOpen && r.grnReceiptId && (
                    <tr className="border-t border-gray-50 bg-gray-50/60">
                      <td></td>
                      <td colSpan={7} className="px-3 py-2">
                        {details[r.grnReceiptId] === 'loading' || !details[r.grnReceiptId]
                          ? <span className="text-sm text-gray-400">Loading…</span>
                          : (details[r.grnReceiptId] as Detail).grns.length === 0
                            ? <span className="text-sm text-gray-400">No parsed documents on this receipt.</span>
                            : <div className="space-y-3">
                                {(details[r.grnReceiptId] as Detail).grns.map((g, gi) => (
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
                )
              })}
              {loaded && visible.length === 0 && <tr><td colSpan={8} className="px-3 py-3 text-sm text-gray-400">No POs match the current filters.</td></tr>}
              {!loaded && <tr><td colSpan={8} className="px-3 py-3 text-sm text-gray-400">Loading…</td></tr>}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-center gap-3 mt-3 text-sm">
            <button disabled={pageClamped <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}
              className="px-2 py-1 rounded border border-gray-200 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">Page {pageClamped} / {totalPages} · {filtered.length} POs</span>
            <button disabled={pageClamped >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}
              className="px-2 py-1 rounded border border-gray-200 disabled:opacity-40">Next</button>
          </div>
        )}
      </div>
    </div>
  )
}
