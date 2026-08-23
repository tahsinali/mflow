import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { skuName } from '../lib/skuName'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

interface Allocation { poNumber?: string; units?: number }
interface EligibleJob {
  _id: string; shortId?: string; clientName?: string; clientShortName?: string | null; clientGstin?: string; clientSku?: string
  product?: string; batchCode?: string; packedUnits?: number; targetUnits?: number; cartonCount?: number
  packSizeGrams?: number; deliveryDeadline?: string
  sourceAllocations?: Allocation[]
}

const fmtDispatch = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }) : null

// Delivery deadline bucketed to the IST calendar day (YYYY-MM-DD) — same basis as the All Tasks board's
// dispatch-date filter, so the date <input> compares like against like.
const istDayKey = (iso?: string | null) => {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
}

export default function CreateChallanPage() {
  const nav = useNavigate()
  const [jobs, setJobs] = useState<EligibleJob[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [err, setErr] = useState('')
  const [loaded, setLoaded] = useState(false)

  // Client / product / dispatch-date filters — mirror the All Tasks board. Each control surfaces only
  // when the eligible list spans ≥2 of that value; all three stack and survive a refresh
  // (sessionStorage), pruned below once their value leaves the list.
  const [clientFilter, setClientFilter] = useStickyState('dispatch.new.client')
  const [productFilter, setProductFilter] = useStickyState('dispatch.new.product')
  const [dispatchFilter, setDispatchFilter] = useStickyState('dispatch.new.dispatch')

  useEffect(() => {
    apiGet<EligibleJob[]>('/challans/eligible')
      .then(setJobs)
      .catch(e => setErr(String(e.message ?? e)))
      .finally(() => setLoaded(true))
  }, [])

  // First selection locks the client; only same-client jobs stay pickable.
  // The client locked in by the first selection. Normalize to a string ('' for a missing GSTIN) so a
  // no-GSTIN job is still a concrete lock — returning null here (== "no selection") was the bug that
  // let a no-GSTIN job be mixed with any client depending on selection order.
  const lockedClient: string | null = (() => {
    for (const j of jobs) if (selected.has(j._id)) return String(j.clientGstin ?? '')
    return null
  })()

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  // Distinct filter values across the eligible list (for the ≥2 gates + date clamp). Client filter keys
  // on clientName, not GSTIN: a no-GSTIN job would collapse onto the '' ("All clients") sentinel and
  // become un-filterable, and clientName is always present on an eligible row.
  const clientSet = new Set<string>()
  for (const j of jobs) { const c = (j.clientName ?? '').trim(); if (c) clientSet.add(c) }
  const clients = [...clientSet].sort((a, b) => a.localeCompare(b))
  const productSet = new Set<string>()
  for (const j of jobs) { const p = (j.product ?? '').trim(); if (p) productSet.add(p) }
  const products = [...productSet].sort((a, b) => a.localeCompare(b))
  const dispatchDaySet = new Set<string>()
  for (const j of jobs) { const k = istDayKey(j.deliveryDeadline); if (k) dispatchDaySet.add(k) }
  const dispatchDays = [...dispatchDaySet].sort()

  // A restored filter whose value has left the list would hide its own control (the ≥2 gates) and leave
  // an unexplained empty list. Prune once the fetch has settled.
  usePruneStaleFilter(clientFilter, setClientFilter, clients, loaded)
  usePruneStaleFilter(productFilter, setProductFilter, products, loaded)
  usePruneStaleFilter(dispatchFilter, setDispatchFilter, dispatchDays, loaded)

  // Filters narrow the visible list only; selection persists (a locked client already dims other
  // clients, so a hidden-but-selected job stays part of the same-client draft it was picked for).
  const visibleJobs = jobs.filter(j =>
    (!clientFilter || (j.clientName ?? '').trim() === clientFilter) &&
    (!productFilter || (j.product ?? '').trim() === productFilter) &&
    (!dispatchFilter || istDayKey(j.deliveryDeadline) === dispatchFilter),
  )

  // Distinct source POs across the current selection — >1 means a multi-warehouse run that should be
  // split into one challan per PO rather than shipped as a single combined challan.
  const distinctPos = (() => {
    const pos = new Set<string>()
    for (const j of jobs) {
      if (!selected.has(j._id)) continue
      for (const a of j.sourceAllocations ?? []) if (a.poNumber) pos.add(a.poNumber)
    }
    return pos
  })()
  const isMultiWarehouse = distinctPos.size > 1

  // One challan per PO is the model — always split, then land on the batch Draft Review page so
  // the dispatcher can review/edit driver+truck for every draft created from this selection.
  const createChallans = async () => {
    setErr(''); setCreating(true)
    try {
      const { challans } = await apiPost<{ challans: { _id: string }[] }>('/challans/split', { jobIds: [...selected] })
      if (!challans.length) { setErr('Nothing left to dispatch for the selected jobs.'); return }
      nav(`/dispatch/review?ids=${challans.map(c => c._id).join(',')}`)
    } catch (e: any) { setErr(String(e.message ?? e)) } finally { setCreating(false) }
  }

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Create Dispatch</h1>
      </div>
      <p className="text-xs text-gray-400">Pick packed jobs for one client to ship together.</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}

      {(clients.length >= 2 || products.length >= 2 || dispatchDays.length >= 2) && (
        <div className="flex items-center gap-2 flex-wrap">
          {clients.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Client
              <select value={clientFilter} onChange={e => setClientFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All clients</option>
                {clients.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}
          {products.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Product
              <select value={productFilter} onChange={e => setProductFilter(e.target.value)}
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[9rem]">
                <option value="">All products</option>
                {products.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </label>
          )}
          {dispatchDays.length >= 2 && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              Dispatch
              <input
                type="date"
                value={dispatchFilter}
                min={dispatchDays[0]}
                max={dispatchDays[dispatchDays.length - 1]}
                onChange={e => setDispatchFilter(e.target.value)}
                aria-label="Filter by dispatch date"
                className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white text-gray-700"
              />
              {dispatchFilter && (
                <button onClick={() => setDispatchFilter('')} aria-label="Clear dispatch date"
                  className="text-gray-400 hover:text-gray-600 px-1 leading-none">✕</button>
              )}
            </label>
          )}
        </div>
      )}

      <div className="space-y-2">
        {visibleJobs.map(j => {
          const otherClient = lockedClient !== null && String(j.clientGstin ?? '') !== lockedClient && !selected.has(j._id)
          const partial = (j.packedUnits ?? 0) < (j.targetUnits ?? 0)
          const allocs = (j.sourceAllocations ?? []).filter(a => a.poNumber)
          return (
            <label key={j._id}
              className={`flex items-start gap-2 bg-white rounded border p-2 ${otherClient ? 'opacity-40' : ''}`}>
              <input type="checkbox" className="mt-1" checked={selected.has(j._id)} disabled={otherClient}
                onChange={() => toggle(j._id)} />
              <div className="min-w-0">
                <p className="text-sm text-gray-900">{j.shortId ? `${j.shortId} · ` : ''}{skuName(j)}</p>
                <p className="text-[11px] text-gray-400 font-mono" title={j.clientShortName ? (j.clientName ?? undefined) : undefined}>{j.clientShortName ?? j.clientName} · {j.clientSku} · {j.packedUnits ?? 0} units{j.cartonCount ? ` · ${j.cartonCount} cartons` : ''}{j.batchCode ? ` · ${j.batchCode}` : ''}</p>
                {fmtDispatch(j.deliveryDeadline) && <p className="text-[11px] text-gray-500">Dispatch by {fmtDispatch(j.deliveryDeadline)}</p>}
                {allocs.length > 1 && (
                  <p className="text-[11px] text-blue-600">→ {allocs.length} warehouses: {allocs.map(a => `${a.poNumber} ${a.units}`).join(', ')}</p>
                )}
                {partial && <p className="text-[11px] text-amber-600">⚠ not all units packed ({j.packedUnits ?? 0}/{j.targetUnits ?? 0}) — ship anyway?</p>}
              </div>
            </label>
          )
        })}
        {jobs.length === 0 && !err && <p className="text-xs text-gray-400">No packed jobs awaiting dispatch.</p>}
        {jobs.length > 0 && visibleJobs.length === 0 && <p className="text-xs text-gray-400">No jobs match the current filters.</p>}
      </div>

      {isMultiWarehouse && (
        <p className="text-[11px] text-blue-600">Spans {distinctPos.size} POs → {distinctPos.size} dispatches (one per PO).</p>
      )}
      <button onClick={createChallans} disabled={creating || selected.size === 0}
        className={`${inp} w-full bg-blue-600 text-white disabled:opacity-50`}>
        {creating ? 'Creating…' : isMultiWarehouse ? `Create ${distinctPos.size} dispatches (one per PO)` : `Create draft dispatch (${selected.size})`}
      </button>
    </div>
  )
}
