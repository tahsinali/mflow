import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadGrnPdf } from '../photos/uploadPhoto'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

type Resolution = 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
interface Candidate { poNumber: string; clientGstin: string; clientName: string | null }
interface UploadLine { clientSku: string; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface Row {
  fileName?: string; fileHash: string; parsedPoNumber: string | null
  resolution: Resolution; matchedPo?: Candidate; candidatePos?: Candidate[]
  error?: string
  parsedLines?: UploadLine[]
  parsedClient?: { name: string | null; gstin: string | null }
  dispatched?: { clientSku: string; dispatchedUnits: number }[]   // units we shipped per SKU (matched PO)
  skuValidation?: { unknown: { clientSku: string; suggestion: string | null }[] }   // parsed SKUs not in the client's master (likely LLM mis-reads)
  // operator edits:
  poNumber: string; clientGstin: string
  committed?: 'ok' | string    // 'ok' or an error code
  receiptId?: string           // the GrnReceipt this committed into — lets the row offer an inline "Undo"
}

const badge: Record<Resolution, string> = {
  matched: 'bg-green-100 text-green-700', no_po: 'bg-amber-100 text-amber-700',
  ambiguous: 'bg-amber-100 text-amber-700', duplicate: 'bg-gray-200 text-gray-600',
}

// ── GRN reconciliation overview (every dispatched PO, with or without a GRN) ────
type GrnStatus = 'awaiting_dispatch' | 'awaiting_grn' | 'discrepancy' | 'reconciled'
interface Triple { units: number; kg: number; value: number }   // same metric in Units / Kg / ₹
interface OverviewRow {
  poNumber: string; clientGstin: string; clientName: string | null
  poStatus: 'open' | 'closed'; closeReason: string | null
  dispatchedValue: number; receivedValue: number | null; variance: number
  grnStatus: GrnStatus; grnReceiptId: string | null; grnCount: number
  demand: Triple; dispatched: Triple; accepted: Triple; damaged: Triple; rejected: Triple
  dispatchedAt: string | null; dispatchTargetDate: string
}
interface Counts { all: number; awaiting_dispatch: number; awaiting_grn: number; discrepancy: number; reconciled: number }
interface ParsedLine { clientSku: string; batchCode: string | null; receivedQty: number; damagedQty: number | null; rejectedQty: number | null }
interface DetailGrn {
  fileHash: string; uploadedAt: string; uploadedByName: string | null; fileUrl: string | null; parsedPoNumber: string | null
  source: 'upload' | 'inbound_email'; sourceEmailFrom: string | null; parsedLines: ParsedLine[]
}
interface Detail { _id: string; grns: DetailGrn[] }

const grnBadge: Record<GrnStatus, { cls: string; label: string }> = {
  awaiting_dispatch: { cls: 'bg-gray-200 text-gray-600', label: 'not shipped' },
  awaiting_grn: { cls: 'bg-amber-100 text-amber-700', label: 'awaiting GRN' },
  discrepancy: { cls: 'bg-red-100 text-red-700', label: 'discrepancy' },
  reconciled: { cls: 'bg-green-100 text-green-700', label: 'reconciled' },
}
type StatusFilter = 'all' | GrnStatus
type SortKey = 'dispatchedAt' | 'dispatchedValue' | 'receivedValue' | 'variance'
type Basis = 'units' | 'kg' | 'value'
type Win = 'month' | 'd30' | 'd90' | 'fy' | 'all' | 'custom'
const PAGE_SIZE = 50
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const units = (n: number) => n.toLocaleString('en-IN')
const kg = (n: number) => `${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
const fmtBasis = (b: Basis) => (n: number) => b === 'value' ? inr(n) : b === 'kg' ? kg(n) : units(n)
const tripOf = (t: Triple, b: Basis) => b === 'value' ? t.value : b === 'kg' ? t.kg : t.units
const pct = (r: number | null) => r == null ? '—' : `${(r * 100).toFixed(2)}%`
const fmtDate = (s: string | null) => s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'

// [from, to] in ms for a window preset; null bound = open-ended. Custom is handled by the caller.
function windowRange(w: Win, now: number): { from: number | null; to: number | null } {
  const d = new Date(now)
  if (w === 'all' || w === 'custom') return { from: null, to: null }
  if (w === 'month') return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: null }
  if (w === 'd30') return { from: now - 30 * 864e5, to: null }
  if (w === 'd90') return { from: now - 90 * 864e5, to: null }
  // India FY starts 1 Apr; before Apr the FY began the previous calendar year.
  const fyStartYear = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1
  return { from: new Date(fyStartYear, 3, 1).getTime(), to: null }
}
const fmtDateTime = (s: string) => new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
// Translate a commit/move error code into operator-facing text. Anything unrecognised falls back to the raw code.
function friendlyGrnError(code: string): string {
  if (code === 'po_not_found') return "That PO number doesn't match any PO for this client — check the number and GSTIN."
  if (code === 'parse_expired') return 'Parse expired — re-select this file and try again.'
  if (code === 'same_po') return 'That is already the PO this document is filed under.'
  return code
}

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
  const [openUpload, setOpenUpload] = useState<Record<string, boolean>>({})   // expanded review rows
  const [editingMatch, setEditingMatch] = useState<Record<string, boolean>>({})   // matched/ambiguous rows the operator is overriding to a different PO

  // Overview list state.
  const [overview, setOverview] = useState<OverviewRow[]>([])
  const [now] = useState(() => Date.now())   // stable clock for the time-window presets
  const [loaded, setLoaded] = useState(false)
  const [listErr, setListErr] = useState('')
  const [status, setStatus] = useStickyState('grn.status', 'all') as [StatusFilter, (v: StatusFilter) => void]
  const [clientFilter, setClientFilter] = useStickyState('grn.client')
  const [q, setQ] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('variance')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [basis, setBasis] = useStickyState('grn.basis', 'units') as [Basis, (v: Basis) => void]  // Units / Kg / ₹
  const [win, setWin] = useStickyState('grn.win', 'month') as [Win, (v: Win) => void]            // time window (dispatch date)
  const [customFrom, setCustomFrom] = useStickyState('grn.from')
  const [customTo, setCustomTo] = useStickyState('grn.to')
  const [closedOnly, setClosedOnly] = useStickyState('grn.closed')   // '1' = only closed POs (truer fill rate)
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState<Record<string, Detail | 'loading'>>({})
  const [recording, setRecording] = useState<string | null>(null)   // "po|gstin" of the row being recognised
  const [moveOpen, setMoveOpen] = useState<Record<string, { poNumber: string; clientGstin: string }>>({})   // keyed by `${receiptId}|${fileHash}` — the doc whose "move to different PO" form is open
  const [moving, setMoving] = useState<string | null>(null)   // key of the move in flight

  const loadOverview = useCallback(async () => {
    setListErr('')
    try {
      const r = await apiGet<{ rows: OverviewRow[]; counts: Counts }>('/challans/grn-overview')
      setOverview(r.rows)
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

  // Remove one ingested GRN document (undo a duplicate/accidental commit), then refresh.
  async function removeDoc(receiptId: string, fileHash: string) {
    if (!window.confirm('Remove this GRN document? Reconciliation for the PO will be recomputed.')) return
    try {
      await apiPost(`/challans/grn-list/${receiptId}/remove`, { fileHash })
      setDetails(d => { const { [receiptId]: _drop, ...rest } = d; return rest })
      setOpen(o => ({ ...o, [receiptId]: false }))
      await loadOverview()
    } catch (e) { setListErr(String((e as Error).message ?? e)) }
  }

  // Re-point an already-filed GRN document to a different PO (the system matched it wrong, or the
  // operator fat-fingered the PO at commit time). Keeps the document + its parsed lines; recomputes
  // reconciliation for both the old and new PO.
  async function moveDoc(receiptId: string, fileHash: string, poNumber: string, clientGstin: string) {
    const key = `${receiptId}|${fileHash}`
    if (!poNumber.trim() || !clientGstin.trim()) return
    setMoving(key); setListErr('')
    try {
      await apiPost(`/challans/grn-list/${receiptId}/move`, { fileHash, poNumber: poNumber.trim(), clientGstin: clientGstin.trim() })
      setDetails(d => { const { [receiptId]: _drop, ...rest } = d; return rest })
      setOpen(o => ({ ...o, [receiptId]: false }))
      setMoveOpen(m => { const { [key]: _drop, ...rest } = m; return rest })
      await loadOverview()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'duplicate_content') msg = 'The destination PO already has a GRN with identical numbers on it — looks like a duplicate.'
        else if (j.error) msg = friendlyGrnError(j.error)
      } catch { /* raw */ }
      setListErr(msg)
    } finally { setMoving(null) }
  }

  // Recognise a forgotten dispatch: a GRN is in but no dispatch was ever recorded, so the PO reads
  // received ₹0. Records the dispatch from the PO's order lines, books AR, re-reconciles, and closes.
  async function recordDispatch(r: OverviewRow) {
    if (!window.confirm(`Record the dispatch for ${r.poNumber} from its GRN? This books the shipment + receivable and closes the PO. Use only when the goods shipped but the dispatch was never keyed in.`)) return
    setRecording(`${r.poNumber}|${r.clientGstin}`)
    setListErr('')
    try {
      await apiPost('/challans/grn-overview/record-dispatch', { poNumber: r.poNumber, clientGstin: r.clientGstin })
      await loadOverview()
    } catch (e) {
      let msg = String((e as Error).message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'has_production_job') msg = `${r.poNumber} has a completed production job that wasn't dispatched. Dispatch it from Prepare Dispatch (Dispatch → New) instead — recording it from the GRN here would leave phantom finished-goods stock.`
        else if (j.error === 'po_closed') msg = `PO ${r.poNumber} is already closed.`
        else if (j.error === 'already_dispatched' || j.error === 'already_recognised') msg = `${r.poNumber} already has a dispatch recorded.`
        else if (j.error === 'no_grn') msg = `${r.poNumber} has no received GRN — nothing to record a dispatch from.`
        else if (j.error === 'no_order') msg = `${r.poNumber} has no order lines in MFlow — add the PO order first.`
        else if (j.error) msg = j.error
      } catch { /* raw */ }
      setListErr(msg)
    } finally { setRecording(null) }
  }

  // Re-commit ONE upload row past the content-duplicate warning (operator confirms a genuine reship).
  async function confirmDuplicate(fileHash: string) {
    const row = rows.find(r => r.fileHash === fileHash)
    if (!row) return
    setBusy(true); setErr('')
    try {
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string; receiptId?: string }[] }>('/grn/commit',
        { items: [{ fileHash: row.fileHash, poNumber: row.poNumber.trim(), clientGstin: row.clientGstin.trim(), confirmDuplicate: true }] })
      const res = results[0]
      setRows(rs => rs.map(r => r.fileHash === fileHash ? { ...r, committed: res?.ok ? 'ok' : (res?.error ?? 'failed'), receiptId: res?.receiptId } : r))
      if (res?.ok) await loadOverview()
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setBusy(false) }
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

  // Discard an uploaded-but-not-yet-committed row (wrong file selected, or you've decided not to file it).
  // Purely local — nothing has touched the PO/reconciliation yet, so there's nothing server-side to undo.
  function removeRow(i: number) {
    setRows(rs => rs.filter((_, j) => j !== i))
  }

  // Undo an already-committed row from right here in the upload table (same effect as "Remove" on the
  // reconciliation view below, just without having to go find it there). The commit already deleted the
  // parse cache for this file, so re-committing afterwards isn't possible from this row — drop it from
  // the table too; re-upload the file if you need to re-file it.
  async function undoRowCommit(i: number) {
    const row = rows[i]
    if (!row.receiptId) return
    if (!window.confirm('Undo this commit? The GRN will be removed and reconciliation recomputed for its PO.')) return
    setErr('')
    try {
      await apiPost(`/challans/grn-list/${row.receiptId}/remove`, { fileHash: row.fileHash })
      setRows(rs => rs.filter((_, j) => j !== i))
      await loadOverview()
    } catch (e) { setErr(String((e as Error).message ?? e)) }
  }

  const canCommit = (r: Row) => r.resolution !== 'duplicate' && !!r.poNumber.trim() && !!r.clientGstin.trim() && r.committed !== 'ok'

  async function commitAll() {
    setBusy(true); setErr('')
    try {
      const items = rows.filter(canCommit).map(r => ({ fileHash: r.fileHash, poNumber: r.poNumber.trim(), clientGstin: r.clientGstin.trim() }))
      if (!items.length) return
      const { results } = await apiPost<{ results: { fileHash: string; ok: boolean; error?: string; receiptId?: string }[] }>('/grn/commit', { items })
      const byHash = new Map(results.map(x => [x.fileHash, x]))
      setRows(rs => rs.map(r => {
        const res = byHash.get(r.fileHash)
        return res ? { ...r, committed: res.ok ? 'ok' : (res.error ?? 'failed'), receiptId: res.receiptId } : r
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

  // Effective [from, to] window (ms) from the preset or the custom range.
  const range = useMemo(() => {
    if (win === 'custom') return {
      from: customFrom ? new Date(customFrom + 'T00:00:00').getTime() : null,
      to: customTo ? new Date(customTo + 'T23:59:59.999').getTime() : null,
    }
    return windowRange(win, now)
  }, [win, customFrom, customTo, now])

  // `scoped` = time + client + search filters (NOT the status chip) — drives the chip counts + funnel so
  // both reflect the current window. Time anchor = the dispatch date, falling back to the PO's target/order
  // date for a PO not yet dispatched — so EVERY row lands in a period (a recent order shows in This FY / 90d,
  // and 'All' equals a window that spans all activity, instead of leaking the never-dispatched rows).
  const scoped = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const { from, to } = range
    const inWin = (r: OverviewRow) => {
      if (win === 'all') return true
      const t = Date.parse(r.dispatchedAt ?? r.dispatchTargetDate)
      if (isNaN(t)) return false
      if (from != null && t < from) return false
      if (to != null && t > to) return false
      return true
    }
    return overview
      .filter(inWin)
      .filter(r => !closedOnly || r.poStatus === 'closed')
      .filter(r => !clientFilter || (r.clientName ?? '').trim() === clientFilter)
      .filter(r => !needle || r.poNumber.toLowerCase().includes(needle) || (r.clientName ?? '').toLowerCase().includes(needle) || r.clientGstin.toLowerCase().includes(needle))
  }, [overview, range, win, closedOnly, clientFilter, q])

  const chipCounts = useMemo(() => ({
    all: scoped.length,
    awaiting_dispatch: scoped.filter(r => r.grnStatus === 'awaiting_dispatch').length,
    awaiting_grn: scoped.filter(r => r.grnStatus === 'awaiting_grn').length,
    discrepancy: scoped.filter(r => r.grnStatus === 'discrepancy').length,
    reconciled: scoped.filter(r => r.grnStatus === 'reconciled').length,
  }), [scoped])

  // Apply the status chip + sort for the table.
  const filtered = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1
    const num = (v: number | null) => v == null ? -Infinity : v
    return scoped
      .filter(r => status === 'all' || r.grnStatus === status)
      .sort((a, b) => {
        if (sortKey === 'dispatchedAt') return dir * ((a.dispatchedAt ? Date.parse(a.dispatchedAt) : -Infinity) - (b.dispatchedAt ? Date.parse(b.dispatchedAt) : -Infinity))
        return dir * (num(a[sortKey] as number | null) - num(b[sortKey] as number | null))
      })
  }, [scoped, status, sortKey, sortDir])

  // Quality funnel (Demand → Delivered → Accepted, plus Damaged/Rejected) over the filtered set, in the
  // chosen basis (Units / Kg / ₹). Delivered = accepted + damaged + rejected; rates are that over delivered.
  // A PO's fill/rejection only mean something once we have its GRN — an awaiting-GRN or not-yet-shipped PO
  // has demand but zero accepted, which would drag fill rate to 0 for no real reason. So fill rate's
  // denominator counts ONLY received POs (reconciled/discrepancy); rejection rate already divides by GRN recd.
  const hasGrn = (r: OverviewRow) => r.grnStatus === 'reconciled' || r.grnStatus === 'discrepancy'

  const quality = useMemo(() => {
    const sum = (sel: 'demand' | 'dispatched' | 'accepted' | 'damaged' | 'rejected') => filtered.reduce((a, r) => a + tripOf(r[sel], basis), 0)
    const demand = sum('demand'), dispatched = sum('dispatched'), accepted = sum('accepted'), damaged = sum('damaged'), rejected = sum('rejected')
    const delivered = accepted + damaged + rejected                          // GRN recd = all physically received
    const fillDemand = filtered.filter(hasGrn).reduce((a, r) => a + tripOf(r.demand, basis), 0)   // demand of received POs only
    return { fmt: fmtBasis(basis), demand, dispatched, accepted, damaged, rejected, delivered, fillDemand,
      rejRate: delivered ? rejected / delivered : null,
      acceptedRate: delivered ? accepted / delivered : null,
      fillRate: fillDemand ? accepted / fillDemand : null }                  // fill rate = accepted / demand of GRN'd POs
  }, [filtered, basis])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const pageClamped = Math.min(page, totalPages)
  const visible = filtered.slice((pageClamped - 1) * PAGE_SIZE, pageClamped * PAGE_SIZE)

  const chips: { key: StatusFilter; label: string; n: number }[] = [
    { key: 'all', label: 'All', n: chipCounts.all },
    { key: 'awaiting_grn', label: 'Awaiting GRN', n: chipCounts.awaiting_grn },
    { key: 'awaiting_dispatch', label: 'Not shipped', n: chipCounts.awaiting_dispatch },
    { key: 'discrepancy', label: 'Discrepancy', n: chipCounts.discrepancy },
    { key: 'reconciled', label: 'Reconciled', n: chipCounts.reconciled },
  ]
  const winChips: { key: Win; label: string }[] = [
    { key: 'month', label: 'This month' }, { key: 'd30', label: '30d' }, { key: 'd90', label: '90d' },
    { key: 'fy', label: 'This FY' }, { key: 'all', label: 'All' }, { key: 'custom', label: 'Custom' },
  ]
  const sortArrow = (k: SortKey) => sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''
  const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
  const thNum = 'text-right text-xs font-medium text-gray-500 px-3 py-2 cursor-pointer select-none hover:text-gray-800'
  const td = 'px-3 py-2 text-sm'

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-1">GRNs</h1>
      <p className="text-xs text-gray-400 mb-3">Drop one or many client GRNs (PDF, Excel, or CSV). Each is matched to its PO by the PO number on the document. Fix any that can't be matched — or hit "change" to correct one the system matched wrongly — then commit.</p>

      <label className="inline-block px-3 py-2 rounded bg-gray-800 text-white text-sm cursor-pointer">
        {busy ? 'Working…' : 'Choose GRN files'}
        <input type="file" accept=".pdf,application/pdf,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.csv,text/csv" multiple className="hidden" disabled={busy}
          onChange={e => onFiles(e.target.files)} />
      </label>
      {err && <p className="text-sm text-red-600 mt-2">{err}</p>}

      {rows.length > 0 && (
        <>
          <div className="overflow-x-auto border border-gray-100 rounded mt-4">
            <table className="w-full">
              <thead className="bg-gray-50"><tr>
                <th className="text-left text-xs font-medium text-gray-500 px-2 py-2"></th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">File</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Parsed PO</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Match</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">PO / Client</th>
                <th className="text-left text-xs font-medium text-gray-500 px-3 py-2">Result</th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => {
                  const uk = r.fileHash || `up-${i}`
                  const lines = r.parsedLines ?? []
                  const disp = new Map((r.dispatched ?? []).map(d => [d.clientSku, d.dispatchedUnits]))
                  const totRecv = lines.reduce((a, l) => a + (Number(l.receivedQty) || 0), 0)
                  const zeroN = lines.filter(l => (Number(l.receivedQty) || 0) === 0).length
                  const notOnPoN = r.dispatched ? lines.filter(l => !disp.has(l.clientSku)).length : 0
                  const unknownSku = new Map((r.skuValidation?.unknown ?? []).map(u => [u.clientSku, u.suggestion]))
                  const unknownN = unknownSku.size
                  const flags = [zeroN && `${zeroN} zero-qty`, notOnPoN && `${notOnPoN} not on PO`, unknownN && `${unknownN} unrecognised SKU`].filter(Boolean).join(' · ')
                  return (
                  <Fragment key={uk}>
                  <tr className="border-t border-gray-100 align-top">
                    <td className="px-2 py-2 text-sm">
                      {lines.length ? <button type="button" className="text-gray-500 hover:text-gray-800 w-4" onClick={() => setOpenUpload(o => ({ ...o, [uk]: !o[uk] }))}>{openUpload[uk] ? '▾' : '▸'}</button> : <span className="text-gray-200">·</span>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {r.fileName ?? '—'}
                      {flags && <span className="block text-[11px] text-amber-600" title="Open to review">⚠ {flags}</span>}
                    </td>
                    <td className="px-3 py-2 text-sm">{r.parsedPoNumber ?? <span className="text-gray-400">none</span>}</td>
                    <td className="px-3 py-2 text-sm">
                      <span className={`px-2 py-0.5 rounded text-xs ${badge[r.resolution]}`}>{r.resolution}</span>
                    </td>
                    <td className="px-3 py-2 text-sm">
                      {(r.resolution === 'matched' || r.resolution === 'ambiguous') && editingMatch[uk]
                        ? <div className="flex flex-col gap-1">
                            <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>
                            <button type="button" className="text-[11px] text-gray-400 hover:text-gray-600 self-start"
                              onClick={() => {
                                setEditingMatch(m => ({ ...m, [uk]: false }))
                                edit(i, { poNumber: r.matchedPo?.poNumber ?? r.candidatePos?.[0]?.poNumber ?? r.poNumber, clientGstin: r.matchedPo?.clientGstin ?? r.candidatePos?.[0]?.clientGstin ?? r.clientGstin })
                              }}>cancel</button>
                          </div>
                        : r.resolution === 'matched'
                          ? <span>{r.poNumber} · <span className="text-gray-500">{r.matchedPo?.clientName ?? r.clientGstin}</span>
                              {r.committed !== 'ok' && <button type="button" className="ml-1 text-[11px] text-blue-600 hover:underline" title="System matched this PO off the document — correct it if that's wrong" onClick={() => setEditingMatch(m => ({ ...m, [uk]: true }))}>change</button>}
                            </span>
                        : r.resolution === 'duplicate'
                          ? <span>{r.poNumber} · <span className="text-gray-500">{r.matchedPo?.clientName ?? r.clientGstin}</span></span>
                        : r.resolution === 'ambiguous'
                          ? <div className="flex flex-col gap-1">
                              <select className="border rounded px-1 py-0.5 text-sm" value={r.clientGstin}
                                onChange={e => { const c = r.candidatePos?.find(x => x.clientGstin === e.target.value); edit(i, { clientGstin: e.target.value, poNumber: c?.poNumber ?? r.poNumber }) }}>
                                {(r.candidatePos ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.poNumber} · {c.clientName ?? c.clientGstin}</option>)}
                              </select>
                              <button type="button" className="text-[11px] text-blue-600 hover:underline self-start" onClick={() => setEditingMatch(m => ({ ...m, [uk]: true }))}>none of these — type a PO</button>
                            </div>
                          : <div className="flex gap-1">
                              <input className="border rounded px-1 py-0.5 text-sm w-28" placeholder="PO number" value={r.poNumber} onChange={e => edit(i, { poNumber: e.target.value })} />
                              <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={r.clientGstin} onChange={e => edit(i, { clientGstin: e.target.value })} />
                            </div>}
                    </td>
                    <td className="px-3 py-2 text-sm">
                      <div className="flex items-center gap-2">
                        {r.committed === 'ok'
                          ? <>
                              <span className="text-green-600">✓ committed</span>
                              {r.receiptId && <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => undoRowCommit(i)}>Undo</button>}
                            </>
                          : r.committed === 'duplicate_content'
                            ? <span className="text-amber-600">looks like a duplicate · <button type="button" className="underline hover:no-underline" disabled={busy} onClick={() => confirmDuplicate(r.fileHash)}>add anyway</button></span>
                          : r.committed ? <span className="text-red-600">{friendlyGrnError(r.committed)}</span>
                          : r.resolution === 'duplicate' ? <span className="text-gray-400">already uploaded</span>
                          : r.error ? <span className="text-red-600">{r.error}</span>
                          : <span className="text-gray-400">ready</span>}
                        {r.committed !== 'ok' && (
                          <button type="button" className="text-xs text-gray-400 hover:text-red-600" title="Remove this file from the list — wrong file, or you've decided not to file it"
                            onClick={() => removeRow(i)}>✕</button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {openUpload[uk] && lines.length > 0 && (
                    <tr className="border-t border-gray-50 bg-gray-50/60">
                      <td></td>
                      <td colSpan={5} className="px-3 py-2">
                        <p className="text-[11px] text-gray-500 mb-1">
                          Parsed off the document{r.parsedClient?.name ? ` · client: ${r.parsedClient.name}` : ''} · total received {totRecv}
                          {r.dispatched ? ' · “Shipped” = units we dispatched on this PO (cross-check the parse).' : ''}
                        </p>
                        <table className="w-full">
                          <thead><tr>
                            <th className="text-left text-[11px] font-medium text-gray-400 px-2 py-1">SKU</th>
                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Received</th>
                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Damaged</th>
                            <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Rejected</th>
                            {r.dispatched && <th className="text-right text-[11px] font-medium text-gray-400 px-2 py-1">Shipped</th>}
                            {r.dispatched && <th className="text-left text-[11px] font-medium text-gray-400 px-2 py-1">Note</th>}
                          </tr></thead>
                          <tbody>
                            {lines.map((l, li) => {
                              const rq = Number(l.receivedQty) || 0
                              const shipped = disp.get(l.clientSku)
                              const onPo = disp.has(l.clientSku)
                              const note = r.dispatched ? (!onPo ? 'not on this PO' : shipped != null && rq !== shipped ? `${rq > shipped ? '+' : ''}${rq - shipped} vs shipped` : 'matches') : ''
                              return (
                                <tr key={li} className="border-t border-gray-100">
                                  <td className="px-2 py-1 text-sm">
                                    {unknownSku.has(l.clientSku)
                                      ? <span className="text-amber-600 font-medium" title="Not a known SKU for this client — likely mis-read from the document">
                                          ⚠ {l.clientSku}{unknownSku.get(l.clientSku) ? <span className="text-gray-500 font-normal"> · did you mean {unknownSku.get(l.clientSku)}?</span> : null}
                                        </span>
                                      : l.clientSku}
                                  </td>
                                  <td className={`px-2 py-1 text-sm text-right ${rq === 0 ? 'text-amber-600 font-medium' : ''}`}>{rq}</td>
                                  <td className="px-2 py-1 text-sm text-right text-gray-500">{l.damagedQty ?? '—'}</td>
                                  <td className="px-2 py-1 text-sm text-right text-gray-500">{l.rejectedQty ?? '—'}</td>
                                  {r.dispatched && <td className="px-2 py-1 text-sm text-right text-gray-500">{shipped ?? '—'}</td>}
                                  {r.dispatched && <td className={`px-2 py-1 text-xs ${!onPo ? 'text-amber-600' : note === 'matches' ? 'text-green-600' : 'text-gray-500'}`}>{note}</td>}
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  )
                })}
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
        <p className="text-xs text-gray-400 mb-3">Every PO and where its GRN stands. <b>Awaiting GRN</b> = shipped but no GRN back yet — chase these. <b>Not shipped</b> = ordered, not dispatched (no GRN due). Expand a received PO to see the lines parsed off each document and open the source PDF to cross-check the parse.</p>

        {/* Time window (dispatch date) */}
        <div className="flex items-center gap-2 flex-wrap mb-2">
          <span className="text-[11px] uppercase tracking-wide text-gray-400" title="By dispatch date, or the PO's target date if not yet dispatched">Period</span>
          {winChips.map(w => (
            <button key={w.key} type="button" onClick={() => { setWin(w.key); setPage(1) }}
              className={`px-2.5 py-1 rounded-full text-xs border ${win === w.key ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-400'}`}>
              {w.label}
            </button>
          ))}
          {win === 'custom' && (
            <span className="flex items-center gap-1 text-xs text-gray-500">
              <input type="date" value={customFrom} onChange={e => { setCustomFrom(e.target.value); setPage(1) }}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" aria-label="From date" />
              <span>–</span>
              <input type="date" value={customTo} onChange={e => { setCustomTo(e.target.value); setPage(1) }}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" aria-label="To date" />
            </span>
          )}
        </div>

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
          <label className="flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer" title="Only fully-closed POs — a truer fill rate (excludes orders still in progress)">
            <input type="checkbox" checked={!!closedOnly} onChange={e => { setClosedOnly(e.target.checked ? '1' : ''); setPage(1) }} />
            Closed POs only
          </label>
        </div>

        {/* Quality funnel — reflects the filters above (window / status / client / search). Toggle Units / Kg / ₹. */}
        <div className="flex items-center justify-between mb-1">
          <p className="text-[11px] uppercase tracking-wide text-gray-400">Demand → Dispatched → GRN recd → Accepted (in view)</p>
          <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs">
            {(['units', 'kg', 'value'] as const).map(b => (
              <button key={b} type="button" onClick={() => setBasis(b)}
                className={`px-2.5 py-1 ${basis === b ? 'bg-gray-800 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                {b === 'units' ? 'Units' : b === 'kg' ? 'Kg' : '₹'}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-1">
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Demand</p>
            <p className="text-lg font-semibold text-gray-900">{quality.fmt(quality.demand)}</p>
            <p className="text-[11px] text-gray-400">ordered</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Dispatched</p>
            <p className="text-lg font-semibold text-gray-900">{quality.fmt(quality.dispatched)}</p>
            <p className="text-[11px] text-gray-400">{pct(quality.demand ? quality.dispatched / quality.demand : null)} of demand</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">GRN Recd</p>
            <p className="text-lg font-semibold text-gray-900">{quality.fmt(quality.delivered)}</p>
            <p className="text-[11px] text-gray-400">{pct(quality.demand ? quality.delivered / quality.demand : null)} of demand</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Accepted</p>
            <p className="text-lg font-semibold text-green-700">{quality.fmt(quality.accepted)}</p>
            <p className="text-[11px] text-gray-400">fill rate {pct(quality.fillRate)}</p>
          </div>
          <div className="border border-gray-100 rounded px-3 py-2 bg-gray-50">
            <p className="text-[11px] uppercase tracking-wide text-gray-500">Rejected</p>
            <p className={`text-lg font-semibold ${quality.rejected ? 'text-red-600' : 'text-gray-900'}`}>{quality.fmt(quality.rejected)}</p>
            <p className="text-[11px] text-gray-400">rejection rate {pct(quality.rejRate)}</p>
          </div>
        </div>
        <p className="text-[11px] text-gray-400 mb-3">
          Demand = ordered (PO) · Dispatched = shipped · GRN recd/Accepted/Rejected = from the GRN. <b>Fill rate</b> = accepted ÷ demand <i>of POs we've received a GRN for</i> (awaiting-GRN and not-shipped POs are excluded — their fill isn't known yet); <b>rejection rate</b> = rejected ÷ GRN recd.
          {basis === 'kg' && ' Kg uses each SKU\'s pack weight; SKUs with no weight on file are excluded from the Kg figure.'}
          {basis === 'value' && ' ₹ values each unit at its PO price; SKUs with no price on file are excluded from the ₹ figure.'}
        </p>


        {listErr && <p className="text-sm text-red-600 mb-2">{listErr}</p>}

        <div className="overflow-x-auto border border-gray-100 rounded">
          <table className="w-full">
            <thead className="bg-gray-50"><tr>
              <th className={th}></th>
              <th className={th}>PO</th>
              <th className={th}>Client</th>
              <th className={th}>GRN</th>
              <th className={`${th} text-right`} title="What the client ordered on this PO">Ordered</th>
              <th className={thNum} onClick={() => sortBy('dispatchedValue')}>Dispatched{sortArrow('dispatchedValue')}</th>
              <th className={thNum} onClick={() => sortBy('receivedValue')}>Received{sortArrow('receivedValue')}</th>
              <th className={thNum} onClick={() => sortBy('variance')} title="Dispatched minus received — the value not yet acknowledged by a GRN.">Variance{sortArrow('variance')}</th>
              <th className={`${th} text-right cursor-pointer select-none hover:text-gray-800`} onClick={() => sortBy('dispatchedAt')}>Dispatched On{sortArrow('dispatchedAt')}</th>
            </tr></thead>
            <tbody>
              {visible.map(r => {
                const canExpand = !!r.grnReceiptId && r.grnCount > 0
                const isOpen = r.grnReceiptId ? open[r.grnReceiptId] : false
                // Ordered/Dispatched/Received/Variance all follow the Units/Kg/₹ toggle above. ₹ mode is
                // pinned to the same authoritative scalars the rest of the app (variance/AR/closeout) uses
                // — dispatched.value is always === dispatchedValue and accepted's units/kg ARE the GRN-recd
                // total (see grn-overview's `acc`) — so switching to ₹ reproduces today's numbers exactly.
                const fmt = fmtBasis(basis)
                const orderedVal = tripOf(r.demand, basis)
                const dispatchedVal = tripOf(r.dispatched, basis)
                const receivedVal = r.receivedValue == null ? null : (basis === 'value' ? r.receivedValue : tripOf(r.accepted, basis))
                const varianceVal = dispatchedVal - (receivedVal ?? 0)
                return (
                <Fragment key={`${r.poNumber}|${r.clientGstin}`}>
                  <tr className="border-t border-gray-100">
                    <td className={td}>
                      {canExpand
                        ? <button type="button" className="text-gray-500 hover:text-gray-800 w-4" onClick={() => toggleDetail(r)}>{isOpen ? '▾' : '▸'}</button>
                        : <span className="text-gray-200 w-4 inline-block">·</span>}
                    </td>
                    <td className={`${td} font-medium`}>
                      {r.poNumber}
                      {r.grnReceiptId && r.dispatchedValue === 0 && r.accepted.units > 0 && (
                        <button type="button" disabled={recording === `${r.poNumber}|${r.clientGstin}`}
                          className="block mt-0.5 text-[11px] text-blue-600 hover:underline disabled:text-gray-400"
                          title="A GRN is in but no dispatch was recorded — record it from the PO's order lines, book the receivable, and close the PO."
                          onClick={() => recordDispatch(r)}>
                          {recording === `${r.poNumber}|${r.clientGstin}` ? 'recording…' : '⤵ record dispatch from GRN'}
                        </button>
                      )}
                    </td>
                    <td className={td}>{r.clientName ?? r.clientGstin}</td>
                    <td className={td}>
                      <span className={`px-2 py-0.5 rounded text-xs ${grnBadge[r.grnStatus].cls}`}>{grnBadge[r.grnStatus].label}</span>
                      {r.grnCount > 1 && <span className="text-[11px] text-gray-400 ml-1">×{r.grnCount}</span>}
                    </td>
                    <td className={`${td} text-right text-gray-500`}>{fmt(orderedVal)}</td>
                    <td className={`${td} text-right`}>{fmt(dispatchedVal)}</td>
                    <td className={`${td} text-right`}>{receivedVal == null ? '—' : fmt(receivedVal)}</td>
                    <td className={`${td} text-right ${r.variance ? (r.grnStatus === 'awaiting_grn' || r.grnStatus === 'awaiting_dispatch' ? 'text-amber-600' : 'text-red-600') : 'text-gray-400'}`}>{fmt(varianceVal)}</td>
                    <td className={`${td} text-right text-gray-500`}>{fmtDate(r.dispatchedAt)}</td>
                  </tr>
                  {isOpen && r.grnReceiptId && (
                    <tr className="border-t border-gray-50 bg-gray-50/60">
                      <td></td>
                      <td colSpan={8} className="px-3 py-2">
                        {details[r.grnReceiptId] === 'loading' || !details[r.grnReceiptId]
                          ? <span className="text-sm text-gray-400">Loading…</span>
                          : (details[r.grnReceiptId] as Detail).grns.length === 0
                            ? <span className="text-sm text-gray-400">No parsed documents on this receipt.</span>
                            : <div className="space-y-3">
                                {(details[r.grnReceiptId] as Detail).grns.map((g, gi) => {
                                  const moveKey = `${r.grnReceiptId}|${g.fileHash}`
                                  const move = moveOpen[moveKey]
                                  return (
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
                                      <span className="flex items-center gap-2">
                                        {g.fileUrl
                                          ? <a href={g.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline">View source PDF ↗</a>
                                          : <span className="text-xs text-gray-400">no file</span>}
                                        {r.grnReceiptId && !move && (
                                          <button type="button" className="text-xs text-blue-600 hover:underline"
                                            title="Filed against the wrong PO? Move this document (with its parsed lines) to the correct one."
                                            onClick={() => setMoveOpen(m => ({ ...m, [moveKey]: { poNumber: '', clientGstin: r.clientGstin } }))}>
                                            Move to different PO
                                          </button>
                                        )}
                                        {r.grnReceiptId && <button type="button" onClick={() => removeDoc(r.grnReceiptId!, g.fileHash)}
                                          className="text-xs text-red-600 hover:underline">Remove</button>}
                                      </span>
                                    </div>
                                    {move && (
                                      <div className="flex items-center gap-1 mb-2 bg-blue-50 border border-blue-100 rounded px-2 py-1.5">
                                        <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Correct PO number" value={move.poNumber}
                                          onChange={e => setMoveOpen(m => ({ ...m, [moveKey]: { ...m[moveKey], poNumber: e.target.value } }))} />
                                        <input className="border rounded px-1 py-0.5 text-sm w-32" placeholder="Client GSTIN" value={move.clientGstin}
                                          onChange={e => setMoveOpen(m => ({ ...m, [moveKey]: { ...m[moveKey], clientGstin: e.target.value } }))} />
                                        <button type="button" disabled={moving === moveKey || !move.poNumber.trim() || !move.clientGstin.trim()}
                                          className="text-xs px-2 py-1 rounded bg-blue-600 text-white disabled:opacity-50"
                                          onClick={() => moveDoc(r.grnReceiptId!, g.fileHash, move.poNumber, move.clientGstin)}>
                                          {moving === moveKey ? 'Moving…' : 'Move'}
                                        </button>
                                        <button type="button" disabled={moving === moveKey} className="text-xs text-gray-500 hover:text-gray-700"
                                          onClick={() => setMoveOpen(m => { const { [moveKey]: _drop, ...rest } = m; return rest })}>
                                          Cancel
                                        </button>
                                      </div>
                                    )}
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
                                  )
                                })}
                              </div>}
                      </td>
                    </tr>
                  )}
                </Fragment>
                )
              })}
              {loaded && visible.length === 0 && <tr><td colSpan={9} className="px-3 py-3 text-sm text-gray-400">No POs match the current filters.</td></tr>}
              {!loaded && <tr><td colSpan={9} className="px-3 py-3 text-sm text-gray-400">Loading…</td></tr>}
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
