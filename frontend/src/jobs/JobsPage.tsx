import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Search } from 'lucide-react'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

const MANAGER_ROLES = ['plant_manager', 'ops_manager']
// A job can be cancelled while it's live and nothing has shipped yet.
const CANCELLABLE = ['pending', 'in_progress', 'qc_hold', 'completed']
const isCancellable = (j: { status: string; dispatchState: string | null }) =>
  CANCELLABLE.includes(j.status) && (!j.dispatchState || j.dispatchState === 'not_dispatched')
const CANCEL_ERR: Record<string, string> = {
  reason_required: 'A reason is required.', already_dispatched: 'Already dispatched — cannot cancel.',
  not_cancellable: 'Not in a cancellable state.', not_cancelled: 'Job is not cancelled.',
  no_snapshot: 'This job was cancelled before undo was supported — no restore point.', forbidden: 'Managers only.',
}
const errMsg = (e: unknown) => {
  try { return CANCEL_ERR[JSON.parse((e as Error).message)?.error] ?? 'Action failed.' } catch { return 'Action failed.' }
}

interface JobRow {
  _id: string; shortId: string | null; status: string
  skuLabel: string | null; clientName: string | null; clientShortName: string | null; clientGstin: string | null; poNumber: string | null
  packSizeGrams: number | null; targetUnits: number | null; packedUnits: number | null
  shortfallUnits: number | null; dispatchState: string | null; deliveryDeadline: string | null
}
interface Client { clientGstin: string; clientName: string; clientShortName: string | null }
interface JobsResp { jobs: JobRow[]; clients: Client[] }

// Status → chip. Dispatch state refines "completed" (packed, awaiting/partial dispatch).
const STATUS_CHIP: Record<string, string> = {
  pending: 'bg-gray-100 text-gray-600', in_progress: 'bg-amber-100 text-amber-700',
  qc_hold: 'bg-red-100 text-red-700', completed: 'bg-blue-100 text-blue-700',
  dispatched: 'bg-green-100 text-green-700', cancelled: 'bg-gray-100 text-gray-400 line-through',
  expired: 'bg-gray-100 text-gray-400', superseded: 'bg-indigo-50 text-indigo-600',
}
const STATUSES = ['pending', 'in_progress', 'qc_hold', 'completed', 'dispatched', 'cancelled']
const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }) : '—'
const fmtPack = (g?: number | null) => g ? (g >= 1000 ? `${g / 1000}kg` : `${g}g`) : ''
const humanStatus = (s: string) => s.replace(/_/g, ' ')

export default function JobsPage() {
  const { user } = useAuth()
  const canManage = (user?.roles ?? []).some(r => MANAGER_ROLES.includes(r))
  const [jobs, setJobs] = useState<JobRow[]>([])
  const [clients, setClients] = useState<Client[]>([])
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [clientGstin, setClientGstin] = useState('')
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Per-row cancel flow: the job whose reason input is open, its text, and any busy/error state.
  const [cancelId, setCancelId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [rowErr, setRowErr] = useState<{ id: string; msg: string } | null>(null)

  const cancelJob = async (id: string) => {
    if (!reason.trim()) return
    setBusy(true); setRowErr(null)
    try { await apiPost(`/jobs/${id}/cancel`, { reason: reason.trim() }); setCancelId(null); setReason(''); load() }
    catch (e) { setRowErr({ id, msg: errMsg(e) }) } finally { setBusy(false) }
  }
  const reopenJob = async (id: string) => {
    setBusy(true); setRowErr(null)
    try { await apiPost(`/jobs/${id}/reopen`, {}); load() }
    catch (e) { setRowErr({ id, msg: errMsg(e) }) } finally { setBusy(false) }
  }

  const load = async (search = q) => {
    setLoading(true); setErr(null)
    const params = new URLSearchParams()
    if (search.trim()) params.set('q', search.trim())
    if (status) params.set('status', status)
    if (clientGstin) params.set('clientGstin', clientGstin)
    try {
      const r = await apiGet<JobsResp>(`/jobs/list${params.toString() ? `?${params}` : ''}`)
      setJobs(r.jobs)
      // Keep the client roster stable (from an unfiltered load) so the dropdown doesn't shrink to one.
      if (!clientGstin && !search.trim()) setClients(r.clients)
    } catch { setErr("Couldn't load jobs — managers & supervisors only.") }
    finally { setLoading(false) }
  }
  // Refetch when a filter changes; the search box submits on Enter / button.
  useEffect(() => { load() }, [status, clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Jobs</h1>
        <span className="text-xs text-gray-400">{jobs.length}{jobs.length === 300 ? '+' : ''} shown</span>
      </div>
      <p className="text-xs text-gray-400">Find any job by short ID, PO, SKU or batch code — any status. Tap a row for its full trace.</p>

      <div className="flex gap-2">
        <div className="flex-1 flex items-center gap-2 bg-white border border-gray-200 rounded-lg px-2">
          <Search className="w-4 h-4 text-gray-400 shrink-0" />
          <input value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && load()}
            placeholder="SH-1, PO number, SKU, batch code…" className="flex-1 py-2 text-sm outline-none bg-transparent" />
          {q && <button onClick={() => { setQ(''); load('') }} className="text-xs text-gray-400 shrink-0">clear</button>}
        </div>
        <button onClick={() => load()} className="bg-gray-900 text-white rounded-lg px-4 text-sm font-medium">Search</button>
      </div>
      <div className="flex gap-2">
        <select value={status} onChange={e => setStatus(e.target.value)} className="flex-1 text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white">
          <option value="">All statuses</option>
          {STATUSES.map(s => <option key={s} value={s} className="capitalize">{humanStatus(s)}</option>)}
        </select>
        <select value={clientGstin} onChange={e => setClientGstin(e.target.value)} className="flex-1 text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white">
          <option value="">All clients</option>
          {clients.map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.clientShortName ?? c.clientName}</option>)}
        </select>
      </div>

      {err && <p className="text-xs text-red-600">{err}</p>}
      {loading && <p className="text-sm text-gray-400">Loading…</p>}
      {!loading && jobs.length === 0 && !err && <p className="text-sm text-gray-400">No jobs match.</p>}

      <div className="bg-white rounded-lg shadow-sm divide-y divide-gray-100">
        {jobs.map(j => {
          const short = (j.shortfallUnits ?? 0) > 0
          const open = cancelId === j._id
          return (
            <div key={j._id}>
              <div className="flex items-center gap-3 px-4 py-2.5 hover:bg-gray-50">
                <Link to={`/trace/${encodeURIComponent(j._id)}`} className="flex items-center gap-3 min-w-0 flex-1">
                  <span className="text-[11px] text-gray-400 tabular-nums w-12 shrink-0">{fmtDate(j.deliveryDeadline)}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-gray-800 truncate">
                      {j.shortId && <span className="font-medium">{j.shortId}</span>}
                      {j.shortId ? ' · ' : ''}<span className="capitalize">{j.skuLabel ?? '—'}</span>
                      {j.packSizeGrams ? <span className="text-gray-400"> · {fmtPack(j.packSizeGrams)}</span> : ''}
                    </p>
                    <p className="text-[11px] text-gray-400 truncate" title={j.clientShortName ? (j.clientName ?? undefined) : undefined}>
                      {j.clientShortName ?? j.clientName ?? '—'}{j.poNumber ? ` · ${j.poNumber}` : ''}
                      {j.packedUnits != null && j.targetUnits != null ? ` · ${j.packedUnits}/${j.targetUnits}` : ''}
                      {short ? <span className="text-red-600 font-medium"> · {j.shortfallUnits} short</span> : ''}
                    </p>
                  </div>
                </Link>
                <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full shrink-0 capitalize ${STATUS_CHIP[j.status] ?? 'bg-gray-100 text-gray-500'}`}>
                  {j.status === 'completed' && j.dispatchState === 'partially_dispatched' ? 'partial' : humanStatus(j.status)}
                </span>
                {canManage && isCancellable(j) && (
                  <button onClick={() => { setCancelId(open ? null : j._id); setReason(''); setRowErr(null) }}
                    className="text-[11px] text-red-600 hover:text-red-700 shrink-0">{open ? 'close' : 'Cancel'}</button>
                )}
                {canManage && j.status === 'cancelled' && (
                  <button onClick={() => reopenJob(j._id)} disabled={busy}
                    className="text-[11px] text-blue-600 hover:text-blue-700 shrink-0 disabled:opacity-40">Reopen</button>
                )}
              </div>
              {open && (
                <div className="px-4 pb-3 pt-1 bg-gray-50 space-y-2">
                  <p className="text-[11px] text-gray-500">Cancel this job (won't fulfil) — its PO siblings are untouched. Reversible via Reopen.</p>
                  <input value={reason} onChange={e => setReason(e.target.value)} placeholder="reason (required)"
                    className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  <div className="flex gap-2">
                    <button onClick={() => cancelJob(j._id)} disabled={!reason.trim() || busy}
                      className="bg-red-600 text-white rounded-lg px-3 py-1.5 text-sm disabled:opacity-40">Confirm cancel</button>
                    <button onClick={() => { setCancelId(null); setRowErr(null) }} className="text-sm text-gray-500 px-3 py-1.5">Keep job</button>
                  </div>
                </div>
              )}
              {rowErr?.id === j._id && <p className="px-4 pb-2 text-[11px] text-red-600">{rowErr.msg}</p>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
