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
  suggestedUnits: number; packedSoFar: number; taskOpen: boolean; jobStatus: string; isMakeup: boolean
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
}
interface Header { poNumber: string; clientGstin: string; clientName: string | null; draftId: string }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

// One SKU can have several job rows (a makeup child inherits its parent's PO allocation), and every
// one of them carries the SAME per-SKU ordered/dispatched/remaining totals. So the remaining units are
// ONE budget shared by the sibling rows, not a per-row allowance — split it top-down (oldest job
// first, the backend's sort order) instead of offering the full amount on each row, which pre-filled a
// double-ship: two 400 g rows both suggesting the whole 294-unit balance of a 294-unit order.
function suggestShipNow(lines: Line[]): Record<string, string> {
  const budgetLeft = new Map<string, number>()
  const out: Record<string, string> = {}
  for (const l of lines) {
    const left = budgetLeft.get(l.clientSku) ?? l.remainingUnits
    const take = Math.max(0, Math.min(left, l.packedSoFar))
    budgetLeft.set(l.clientSku, left - take)
    out[l.jobId] = take > 0 ? String(take) : ''
  }
  return out
}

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
      setShipNow(suggestShipNow(res.lines))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumber && clientGstin) load() }, [poNumber, clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () => setShipNow(suggestShipNow(lines))

  // Per-SKU roll-up: how many rows share this SKU's budget, and how much of it is currently spoken for
  // across ALL of them. The over-limit check has to be the group total vs. the shared remaining — a
  // per-row check can't see a sibling row spending the same units.
  const skuGroups = useMemo(() => {
    const m = new Map<string, { rows: number; entered: number; firstJobId: string }>()
    for (const l of lines) {
      const g = m.get(l.clientSku) ?? { rows: 0, entered: 0, firstJobId: l.jobId }
      g.rows += 1
      g.entered += Number(shipNow[l.jobId]) || 0
      m.set(l.clientSku, g)
    }
    return m
  }, [lines, shipNow])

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
              const group = skuGroups.get(l.clientSku)
              const shared = (group?.rows ?? 1) > 1
              const firstOfGroup = group?.firstJobId === l.jobId
              // Over-limit is a property of the SKU group, so every sibling row flags together.
              const overRemaining = (group?.entered ?? 0) > l.remainingUnits
              return (
                <tr key={l.jobId} className="border-t border-line-soft align-top">
                  <td className={td}>
                    <div className="font-medium">{l.productLabel}</div>
                    <div className="text-[11px] text-ink-faint">
                      {l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''}
                      {l.isMakeup && <span className="ml-1 text-ink-soft">· makeup run</span>}
                    </div>
                    {l.taskOpen && (
                      <div className="mt-1 text-[11px] text-warn bg-warn-soft border border-warn rounded px-1.5 py-1 inline-block">
                        Packing not marked done — {l.packedSoFar} logged so far.
                        {cancelOpenFor === l.jobId ? (
                          <span className="ml-1 inline-flex items-center gap-1">
                            <input value={cancelReason[l.jobId] ?? ''} placeholder="reason"
                              onChange={e => setCancelReason(prev => ({ ...prev, [l.jobId]: e.target.value }))}
                              className="border border-warn rounded px-1 py-0.5 text-[11px] w-24" />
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
                      <div className="mt-1 text-[11px] text-ink-soft">
                        Cancelled.{' '}
                        <button disabled={cancelling === l.jobId} onClick={() => reopenJob(l.jobId)} className="underline font-medium disabled:opacity-40">Reopen</button>
                      </div>
                    )}
                  </td>
                  {/* The order totals belong to the SKU, not to this job row. When several runs share
                      one SKU, print them ONCE on the first row — repeating them made each row look
                      like it had its own full balance to ship. */}
                  <td className={`${td} text-right text-ink-soft`}>{firstOfGroup ? l.orderedUnits : '—'}</td>
                  <td className={`${td} text-right text-ink-soft`}>{firstOfGroup ? l.dispatchedUnits : '—'}</td>
                  <td className={`${td} text-right text-ink-soft`}>
                    {firstOfGroup ? l.remainingUnits : '—'}
                    {shared && (firstOfGroup
                      ? <div className={`text-[10px] mt-0.5 ${overRemaining ? 'text-bad' : 'text-ink-faint'}`}>
                          {overRemaining
                            ? `${group!.entered} entered across ${group!.rows} runs — ${group!.entered - l.remainingUnits} over`
                            : `shared across ${group!.rows} runs`}
                        </div>
                      : <div className="text-[10px] text-ink-faint mt-0.5">shares the line above</div>)}
                  </td>
                  <td className={`${td} text-right`}>
                    <input type="number" min={0} value={shipNow[l.jobId] ?? ''}
                      onChange={e => setShipNow(prev => ({ ...prev, [l.jobId]: e.target.value }))}
                      className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${overRemaining ? 'border-bad bg-bad-soft' : 'border-line'}`} />
                    {l.packedSoFar > 0 && <div className="text-[10px] text-ink-faint mt-0.5">from live pack-tally</div>}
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
