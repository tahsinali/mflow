import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'

// Per-PO dispatch detail (spec §2): one line per SKU for one PO, ship-now pre-filled from live
// PackTally (decision #10 — not job.packedUnits, which is only real once the terminal task is
// marked done), inline loose-job cancel (decision #11), and one consolidated dispatch action
// (decision #9) that commits everything entered at once. Reached from SO Dispatch's "Dispatch" button.
//
// Rows are per SKU, NOT per production job. A SKU can be produced by several runs (an original plus
// the makeup child that covered its shortfall), but ordered/dispatched/remaining are all properties of
// the PO+SKU — showing a row per run repeated those same totals on each one and read as if each row
// had its own balance to ship. The runs still exist in the payload: the challan books per job, and an
// unfinished run is the thing an operator cancels. They surface as notes on the SKU's row, not as rows.

interface Run {
  jobId: string; batchCode: string | null
  packedSoFar: number; availableUnits: number
  taskOpen: boolean; jobStatus: string; isMakeup: boolean
}
interface Line {
  clientSku: string; productLabel: string
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  suggestedUnits: number; packedSoFar: number
  runs: Run[]
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
}
interface Header { poNumber: string; clientGstin: string; clientName: string | null; draftId: string }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const availableOn = (l: Line) => l.runs.reduce((s, r) => s + r.availableUnits, 0)
const suggestShipNow = (lines: Line[]): Record<string, string> =>
  Object.fromEntries(lines.map(l => [l.clientSku, l.suggestedUnits > 0 ? String(l.suggestedUnits) : '']))

export default function PoDispatchDetailPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const poNumber = params.get('po') ?? ''
  const clientGstin = params.get('gstin') ?? ''

  const [header, setHeader] = useState<Header | null>(null)
  const [lines, setLines] = useState<Line[]>([])
  const [shipNow, setShipNow] = useState<Record<string, string>>({})   // clientSku -> entered qty (string, editable)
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
      // Pre-fill every line with its live suggestion (decision #10) — most SKUs are fully packed and
      // should need zero manual entry; a run genuinely in progress just suggests less than remaining.
      setShipNow(suggestShipNow(res.lines))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumber && clientGstin) load() }, [poNumber, clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () => setShipNow(suggestShipNow(lines))

  const totals = useMemo(() => {
    let units = 0, value = 0
    for (const l of lines) {
      const n = Number(shipNow[l.clientSku]) || 0
      units += n
      value += n * (l.unitSellPrice ?? 0)
    }
    return { units, value }
  }, [lines, shipNow])

  async function dispatch() {
    setErr('')
    const entries = lines
      .map(l => ({ clientSku: l.clientSku, units: Number(shipNow[l.clientSku]) || 0 }))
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
        else if (j.error === 'exceeds_packed') msg = `${j.clientSku}: only ${j.availableUnits} packed and not yet shipped, entered ${j.entered}.`
        else if (j.error === 'sku_not_on_po') msg = `${j.clientSku} isn't on this PO — refresh and try again.`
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

  if (!poNumber || !clientGstin) return <div className="p-4 text-sm text-bad">Missing PO or client — go back and open this from SO Dispatch.</div>
  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const td = 'px-3 py-2 text-sm'
  const th = 'text-left text-xs font-medium text-ink-soft px-3 py-2'

  return (
    <div className="p-4 max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <button onClick={() => nav('/sales-order-dispatcher')} className="text-xs text-accent hover:underline mb-1">← Back to SO Dispatch</button>
          <h1 className="text-lg font-semibold">{poNumber} <span className="text-ink-faint font-normal">· {header?.clientName ?? clientGstin}</span></h1>
        </div>
      </div>

      {err && <p className="text-sm text-bad bg-bad-soft border border-bad rounded-lg px-3 py-2">{err}</p>}
      {done && (
        <p className="text-sm text-good bg-good-soft border border-good rounded-lg px-3 py-2">
          ✓ Dispatched.{done.closed ? ' This PO is now fully dispatched and has been closed automatically.' : ''}
        </p>
      )}

      <div className="overflow-x-auto border border-line-soft rounded">
        <table className="w-full">
          <thead className="bg-surface-alt"><tr>
            <th className={th}>SKU</th>
            <th className={`${th} text-right`}>Ordered</th>
            <th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`}>Remaining</th>
            <th className={`${th} text-right`}>Ship now</th>
          </tr></thead>
          <tbody>
            {lines.map(l => {
              const entered = Number(shipNow[l.clientSku]) || 0
              const available = availableOn(l)
              const overRemaining = entered > l.remainingUnits
              const overPacked = entered > available
              // Batch codes are per run, so a SKU made across two runs can carry two. Distinct only —
              // a makeup child usually reuses its parent's code, which would otherwise print twice.
              const batches = [...new Set(l.runs.map(r => r.batchCode).filter(Boolean))]
              // Only runs that still need a decision get a note. When everything is packed and done —
              // the normal case — the row stays a single clean line.
              const openRuns = l.runs.filter(r => r.taskOpen)
              const cancelledRuns = l.runs.filter(r => r.jobStatus === 'cancelled')
              return (
                <tr key={l.clientSku} className="border-t border-line-soft align-top">
                  <td className={td}>
                    <div className="font-medium">{l.productLabel}</div>
                    <div className="text-[11px] text-ink-faint">
                      {l.clientSku}{batches.length ? ` · ${batches.join(', ')}` : ''}
                    </div>
                    {openRuns.map(r => (
                      <div key={r.jobId} className="mt-1 text-[11px] text-warn bg-warn-soft border border-warn rounded px-1.5 py-1 inline-block">
                        {r.isMakeup ? 'Makeup run' : 'Run'} not marked done — {r.packedSoFar} logged so far.
                        {cancelOpenFor === r.jobId ? (
                          <span className="ml-1 inline-flex items-center gap-1">
                            <input value={cancelReason[r.jobId] ?? ''} placeholder="reason"
                              onChange={e => setCancelReason(prev => ({ ...prev, [r.jobId]: e.target.value }))}
                              className="border border-warn rounded px-1 py-0.5 text-[11px] w-24" />
                            <button disabled={cancelling === r.jobId || !(cancelReason[r.jobId] ?? '').trim()}
                              onClick={() => cancelJob(r.jobId)} className="underline font-medium disabled:opacity-40">Confirm</button>
                            <button onClick={() => setCancelOpenFor(null)} className="underline">×</button>
                          </span>
                        ) : (
                          <button onClick={() => setCancelOpenFor(r.jobId)} className="ml-1 underline font-medium">Cancel run</button>
                        )}
                      </div>
                    ))}
                    {cancelledRuns.map(r => (
                      <div key={r.jobId} className="mt-1 text-[11px] text-ink-soft">
                        {r.isMakeup ? 'Makeup run' : 'Run'} cancelled.{' '}
                        <button disabled={cancelling === r.jobId} onClick={() => reopenJob(r.jobId)} className="underline font-medium disabled:opacity-40">Reopen</button>
                      </div>
                    ))}
                  </td>
                  <td className={`${td} text-right text-ink-soft`}>{l.orderedUnits}</td>
                  <td className={`${td} text-right text-ink-soft`}>{l.dispatchedUnits}</td>
                  <td className={`${td} text-right text-ink-soft`}>{l.remainingUnits}</td>
                  <td className={`${td} text-right`}>
                    <input type="number" min={0} value={shipNow[l.clientSku] ?? ''}
                      onChange={e => setShipNow(prev => ({ ...prev, [l.clientSku]: e.target.value }))}
                      className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${overRemaining || overPacked ? 'border-bad bg-bad-soft' : 'border-line'}`} />
                    <div className={`text-[10px] mt-0.5 ${overRemaining || overPacked ? 'text-bad' : 'text-ink-faint'}`}>
                      {overRemaining ? `${entered - l.remainingUnits} over the order`
                        : overPacked ? `only ${available} packed`
                        : `${available} packed, unshipped`}
                    </div>
                  </td>
                </tr>
              )
            })}
            {lines.length === 0 && <tr><td colSpan={5} className="px-3 py-3 text-sm text-ink-faint">No SKU lines found for this PO.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="bg-surface border border-line rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-sm">
            Shipping <b className="tabular-nums">{totals.units.toLocaleString('en-IN')}</b> units
            {totals.value > 0 && <> · <b className="tabular-nums">{inr(totals.value)}</b></>}
          </div>
          <button type="button" onClick={resetToSuggested} className="text-xs text-accent hover:underline">Reset to suggested</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-ink-soft">
            Invoice number
            <input value={invoiceNo} onChange={e => setInvoiceNo(e.target.value)}
              className="mt-1 w-full border border-line rounded px-2 py-2 text-sm" />
          </label>
          <label className="text-xs text-ink-soft">
            E-way bill (optional)
            <input value={ewayBillNo} onChange={e => setEwayBillNo(e.target.value)}
              className="mt-1 w-full border border-line rounded px-2 py-2 text-sm" />
          </label>
        </div>
        <button type="button" onClick={dispatch} disabled={dispatching || totals.units <= 0}
          className="w-full bg-ink text-canvas rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {dispatching ? 'Dispatching…' : `Dispatch ${totals.units.toLocaleString('en-IN')} units`}
        </button>
      </div>
    </div>
  )
}
