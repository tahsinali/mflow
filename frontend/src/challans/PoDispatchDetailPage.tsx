import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'

// Per-PO dispatch detail (spec §2): every SKU line for one PO, ship-now pre-filled from live
// PackTally (decision #10 — not job.packedUnits, which is only real once the terminal task is
// marked done), inline loose-job cancel (decision #11), and one consolidated dispatch action
// (decision #9) that commits everything entered at once. Reached from SO Dispatch's "Dispatch" button.

interface Line {
  jobId: string; clientSku: string; productLabel: string; batchCode: string | null
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  suggestedUnits: number; packedSoFar: number; taskOpen: boolean; jobStatus: string
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
}
interface Header { poNumber: string; clientGstin: string; clientName: string | null; draftId: string }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

export default function PoDispatchDetailPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const poNumber = params.get('po') ?? ''
  const clientGstin = params.get('gstin') ?? ''

  const [header, setHeader] = useState<Header | null>(null)
  const [lines, setLines] = useState<Line[]>([])
  const [shipNow, setShipNow] = useState<Record<string, string>>({})   // jobId -> entered qty (string, editable)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [invoiceNo, setInvoiceNo] = useState('')
  const [ewayBillNo, setEwayBillNo] = useState('')
  const [dispatching, setDispatching] = useState(false)
  const [done, setDone] = useState<{ closed: boolean } | null>(null)
  const [cancelling, setCancelling] = useState<string | null>(null)
  const [cancelReason, setCancelReason] = useState<Record<string, string>>({})
  const [cancelOpenFor, setCancelOpenFor] = useState<string | null>(null)

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const res = await apiGet<{ header: Header; lines: Line[] }>(
        `/challans/po-dispatch-lines?poNumber=${encodeURIComponent(poNumber)}&clientGstin=${encodeURIComponent(clientGstin)}`)
      setHeader(res.header)
      setLines(res.lines)
      // Pre-fill every line with its live suggestion (decision #10) — most jobs are fully packed and
      // should need zero manual entry; a task genuinely in progress just suggests less than remaining.
      setShipNow(Object.fromEntries(res.lines.map(l => [l.jobId, l.suggestedUnits > 0 ? String(l.suggestedUnits) : ''])))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumber && clientGstin) load() }, [poNumber, clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () => {
    setShipNow(Object.fromEntries(lines.map(l => [l.jobId, l.suggestedUnits > 0 ? String(l.suggestedUnits) : ''])))
  }

  const totals = useMemo(() => {
    let units = 0, value = 0
    for (const l of lines) {
      const n = Number(shipNow[l.jobId]) || 0
      units += n
      value += n * (l.unitSellPrice ?? 0)
    }
    return { units, value }
  }, [lines, shipNow])

  async function dispatch() {
    setErr('')
    const entries = lines
      .map(l => ({ jobId: l.jobId, units: Number(shipNow[l.jobId]) || 0 }))
      .filter(l => l.units > 0)
    if (!entries.length) { setErr('Enter at least one ship-now quantity.'); return }
    if (!invoiceNo.trim()) { setErr('Invoice number is required.'); return }
    setDispatching(true)
    try {
      const draft = await apiPost<{ _id: string }>('/challans/po-draft', { poNumber, clientGstin, lines: entries })
      const fin = await apiPost<{ ok: boolean; closed: number }>('/challans/finalize', {
        challanIds: [draft._id], externalInvoiceNo: invoiceNo.trim(), ewayBillNo: ewayBillNo.trim() || undefined,
      })
      setDone({ closed: fin.closed > 0 })
      await load()
      setInvoiceNo(''); setEwayBillNo('')
    } catch (e) {
      let msg = 'Could not dispatch — check the entries and try again.'
      try {
        const j = JSON.parse((e as Error).message)
        if (j.error === 'exceeds_remaining') msg = `${j.clientSku}: only ${j.remainingUnits} left to ship, entered ${j.entered}.`
        else if (j.error === 'po_closed') msg = 'This PO is already closed.'
        else if (j.error === 'validation') msg = 'One or more lines exceed what was actually packed or ordered — refresh and re-check the amounts.'
        else if (j.error === 'pricing_missing') msg = `Missing price/HSN/GST for: ${(j.skus ?? []).join(', ')} — set pricing on the PO first.`
        else if (j.error === 'invoice_required') msg = 'Invoice number is required.'
        else if (j.error) msg = j.error
      } catch { /* raw */ }
      setErr(msg)
    } finally { setDispatching(false) }
  }

  async function cancelJob(jobId: string) {
    const reason = (cancelReason[jobId] ?? '').trim()
    if (!reason) return
    setCancelling(jobId); setErr('')
    try {
      await apiPost(`/jobs/${jobId}/cancel`, { reason })
      setCancelOpenFor(null)
      await load()
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setCancelling(null) }
  }

  async function reopenJob(jobId: string) {
    setCancelling(jobId); setErr('')
    try { await apiPost(`/jobs/${jobId}/reopen`); await load() }
    catch (e) { setErr(String((e as Error).message ?? e)) } finally { setCancelling(null) }
  }

  if (!poNumber || !clientGstin) return <div className="p-4 text-sm text-red-600">Missing PO or client — go back and open this from SO Dispatch.</div>
  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>

  const td = 'px-3 py-2 text-sm'
  const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'

  return (
    <div className="p-4 max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <button onClick={() => nav('/sales-order-dispatcher')} className="text-xs text-blue-600 hover:underline mb-1">← Back to SO Dispatch</button>
          <h1 className="text-lg font-semibold">{poNumber} <span className="text-gray-400 font-normal">· {header?.clientName ?? clientGstin}</span></h1>
        </div>
      </div>

      {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{err}</p>}
      {done && (
        <p className="text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
          ✓ Dispatched.{done.closed ? ' This PO is now fully dispatched and has been closed automatically.' : ''}
        </p>
      )}

      <div className="overflow-x-auto border border-gray-100 rounded">
        <table className="w-full">
          <thead className="bg-gray-50"><tr>
            <th className={th}>SKU</th>
            <th className={`${th} text-right`}>Ordered</th>
            <th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`}>Remaining</th>
            <th className={`${th} text-right`}>Ship now</th>
          </tr></thead>
          <tbody>
            {lines.map(l => {
              const entered = Number(shipNow[l.jobId]) || 0
              const overRemaining = entered > l.remainingUnits
              return (
                <tr key={l.jobId} className="border-t border-gray-100 align-top">
                  <td className={td}>
                    <div className="font-medium">{l.productLabel}</div>
                    <div className="text-[11px] text-gray-400">{l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''}</div>
                    {l.taskOpen && (
                      <div className="mt-1 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-1 inline-block">
                        Packing not marked done — {l.packedSoFar} logged so far.
                        {cancelOpenFor === l.jobId ? (
                          <span className="ml-1 inline-flex items-center gap-1">
                            <input value={cancelReason[l.jobId] ?? ''} placeholder="reason"
                              onChange={e => setCancelReason(prev => ({ ...prev, [l.jobId]: e.target.value }))}
                              className="border border-amber-300 rounded px-1 py-0.5 text-[11px] w-24" />
                            <button disabled={cancelling === l.jobId || !(cancelReason[l.jobId] ?? '').trim()}
                              onClick={() => cancelJob(l.jobId)} className="underline font-medium disabled:opacity-40">Confirm</button>
                            <button onClick={() => setCancelOpenFor(null)} className="underline">×</button>
                          </span>
                        ) : (
                          <button onClick={() => setCancelOpenFor(l.jobId)} className="ml-1 underline font-medium">Cancel job</button>
                        )}
                      </div>
                    )}
                    {l.jobStatus === 'cancelled' && (
                      <div className="mt-1 text-[11px] text-gray-500">
                        Cancelled.{' '}
                        <button disabled={cancelling === l.jobId} onClick={() => reopenJob(l.jobId)} className="underline font-medium disabled:opacity-40">Reopen</button>
                      </div>
                    )}
                  </td>
                  <td className={`${td} text-right text-gray-500`}>{l.orderedUnits}</td>
                  <td className={`${td} text-right text-gray-500`}>{l.dispatchedUnits}</td>
                  <td className={`${td} text-right text-gray-500`}>{l.remainingUnits}</td>
                  <td className={`${td} text-right`}>
                    <input type="number" min={0} value={shipNow[l.jobId] ?? ''}
                      onChange={e => setShipNow(prev => ({ ...prev, [l.jobId]: e.target.value }))}
                      className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${overRemaining ? 'border-red-400 bg-red-50' : 'border-gray-200'}`} />
                    {l.packedSoFar > 0 && <div className="text-[10px] text-gray-400 mt-0.5">from live pack-tally</div>}
                  </td>
                </tr>
              )
            })}
            {lines.length === 0 && <tr><td colSpan={5} className="px-3 py-3 text-sm text-gray-400">No SKU lines found for this PO.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-sm">
            Shipping <b className="tabular-nums">{totals.units.toLocaleString('en-IN')}</b> units
            {totals.value > 0 && <> · <b className="tabular-nums">{inr(totals.value)}</b></>}
          </div>
          <button type="button" onClick={resetToSuggested} className="text-xs text-blue-600 hover:underline">Reset to suggested</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-gray-500">
            Invoice number
            <input value={invoiceNo} onChange={e => setInvoiceNo(e.target.value)}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm" />
          </label>
          <label className="text-xs text-gray-500">
            E-way bill (optional)
            <input value={ewayBillNo} onChange={e => setEwayBillNo(e.target.value)}
              className="mt-1 w-full border border-gray-200 rounded px-2 py-2 text-sm" />
          </label>
        </div>
        <button type="button" onClick={dispatch} disabled={dispatching || totals.units <= 0}
          className="w-full bg-gray-900 text-white rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {dispatching ? 'Dispatching…' : `Dispatch ${totals.units.toLocaleString('en-IN')} units`}
        </button>
      </div>
    </div>
  )
}
