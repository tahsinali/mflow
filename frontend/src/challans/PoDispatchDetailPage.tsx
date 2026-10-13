import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPost, apiGetBlob } from '../api/client'

// Record a shipment against one PO. One row per SKU — what was ordered, what has already gone out,
// what is still owed — and the operator types how many are leaving now and the batch they came from.
// Shipping part of a line is ordinary: the rest follows on a later challan, and the PO stays open
// until every line is whole.
//
// Nothing here knows about production. The page used to be built from the PO's jobs and capped each
// line at what some job had packed, which is what stopped dispatch being recorded at all: jobs went
// untouched, their packed count stayed 0, so nothing could ship. The batch code is typed by hand and
// is the only link from a shipment back to what was made — it is what a recall reads.

interface Line {
  clientSku: string; productLabel: string
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  suggestedUnits: number
  // What the client's GRNs acknowledge. Shown, never acted on: a late GRN is not goods to re-ship.
  // null = no GRN on this PO yet, which is a different thing from a GRN reporting zero.
  receivedUnits: number | null
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null
}
interface Header {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
  poExpiryDate: string | null; expired: boolean
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '')
const suggestShipNow = (lines: Line[]): Record<string, string> =>
  Object.fromEntries(lines.map(l => [l.clientSku, l.suggestedUnits > 0 ? String(l.suggestedUnits) : '']))

export default function PoDispatchDetailPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const poNumber = params.get('po') ?? ''
  const clientGstin = params.get('gstin') ?? ''

  const [header, setHeader] = useState<Header | null>(null)
  const [lines, setLines] = useState<Line[]>([])
  const [shipNow, setShipNow] = useState<Record<string, string>>({})   // clientSku -> entered qty
  const [batch, setBatch] = useState<Record<string, string>>({})       // clientSku -> batch code
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [ewayBillNo, setEwayBillNo] = useState('')
  const [dispatching, setDispatching] = useState(false)
  const [done, setDone] = useState<{ invoiceId: string; invoiceNo: string; invoiceTotal: number; units: number } | null>(null)
  const [savingExpiry, setSavingExpiry] = useState(false)

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const res = await apiGet<{ header: Header; lines: Line[] }>(
        `/challans/po-dispatch-lines?poNumber=${encodeURIComponent(poNumber)}&clientGstin=${encodeURIComponent(clientGstin)}`)
      setHeader(res.header)
      setLines(res.lines)
      // Pre-fill the whole outstanding balance — the common case is "send what's left". Editing a
      // number down is quicker than typing every one from scratch.
      setShipNow(suggestShipNow(res.lines))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumber && clientGstin) load() }, [poNumber, clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () => setShipNow(suggestShipNow(lines))

  // An expired order is still fully workable — the date passing doesn't close anything. Extending it
  // here means the dispatcher never has to leave the screen they're shipping from.
  async function saveExpiry(value: string) {
    if (!value || !header) return
    setSavingExpiry(true); setErr('')
    try {
      await apiPost(`/po/${header.draftId}/extend`, { poExpiryDate: value })
      // Patch the header in place rather than reloading — a reload would reset every Ship-now and
      // Batch box the operator had already filled in, which is exactly when they'd reach for this.
      setHeader(h => h ? { ...h, poExpiryDate: value, expired: value < new Date().toISOString().slice(0, 10) } : h)
    } catch (e) {
      let msg = 'Could not change the expiry date.'
      try {
        const j = JSON.parse((e as Error).message)
        if (j.error === 'invalid_expiry_date') msg = 'That date could not be read.'
        else if (j.error === 'forbidden') msg = 'You do not have permission to change this date.'
        else if (j.error === 'not_found') msg = 'This order is closed — reopen it instead of extending it.'
      } catch { /* raw */ }
      setErr(msg)
    } finally { setSavingExpiry(false) }
  }

  const totals = useMemo(() => {
    let units = 0, value = 0, over = 0
    for (const l of lines) {
      const n = Number(shipNow[l.clientSku]) || 0
      units += n
      value += n * (l.unitSellPrice ?? 0)
      if (n > l.remainingUnits) over++
    }
    return { units, value, over }
  }, [lines, shipNow])

  // Raising the invoice IS recording the dispatch — one action, one document, no second number to
  // key in and no chance of the two disagreeing.
  async function createInvoice() {
    setErr('')
    const entries = lines
      .map(l => ({ clientSku: l.clientSku, units: Number(shipNow[l.clientSku]) || 0, batchCode: (batch[l.clientSku] ?? '').trim() }))
      .filter(l => l.units > 0)
    if (!entries.length) { setErr('Enter at least one ship-now quantity.'); return }
    setDispatching(true)
    try {
      const r = await apiPost<{ invoiceId: string; invoiceNo: string; invoiceTotal: number; units: number }>(
        '/challans/po-invoice', { poNumber, clientGstin, lines: entries, ewayBillNo: ewayBillNo.trim() || undefined })
      setDone(r)
      await load()
      setBatch({}); setEwayBillNo('')
    } catch (e) {
      let msg = 'Could not raise the invoice — check the entries and try again.'
      try {
        const j = JSON.parse((e as Error).message)
        if (j.error === 'exceeds_remaining') msg = `${j.clientSku}: only ${j.remainingUnits} left to ship, entered ${j.entered}.`
        else if (j.error === 'sku_not_on_po') msg = `${j.clientSku} isn't on this PO — refresh and try again.`
        else if (j.error === 'po_closed') msg = 'This PO is already closed.'
        else if (j.error === 'pricing_missing') msg = `No price, HSN or GST rate for ${(j.skus ?? []).join(', ')} — a tax invoice can't be raised without them. Set them on the PO first.`
        else if (j.error) msg = j.error
      } catch { /* raw */ }
      setErr(msg)
    } finally { setDispatching(false) }
  }

  async function openInvoicePdf() {
    if (!done) return
    setErr('')
    try {
      const url = URL.createObjectURL(await apiGetBlob(`/challans/invoice/${done.invoiceId}/pdf`))
      window.open(url, '_blank', 'noopener')
      // Freed on the next tick, not immediately — revoking before the new tab has read it shows a
      // blank viewer.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch { setErr('Could not open the invoice PDF.') }
  }

  if (!poNumber || !clientGstin) return <div className="p-4 text-sm text-bad">Missing PO or client — go back and open this from Dispatcher.</div>
  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const td = 'px-3 py-2 text-sm'
  const th = 'text-left text-xs font-medium text-ink-soft px-3 py-2'

  return (
    <div className="p-4 max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <button onClick={() => nav('/sales-order-dispatcher')} className="text-xs text-accent hover:underline mb-1">← Back to Dispatcher</button>
          <h1 className="text-lg font-semibold">{poNumber} <span className="text-ink-faint font-normal">· {header?.clientName ?? clientGstin}</span></h1>
        </div>
        <label className="text-xs text-ink-soft flex items-center gap-2">
          {header?.expired
            ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">EXPIRED</span>
            : <span>Expires</span>}
          <input type="date" disabled={savingExpiry} defaultValue={dateVal(header?.poExpiryDate)}
            key={header?.poExpiryDate ?? 'none'}
            onChange={e => saveExpiry(e.target.value)}
            className="border border-line rounded px-2 py-1 text-sm disabled:opacity-40" />
        </label>
      </div>
      {header?.expired && (
        <p className="text-xs text-ink-soft">
          This order is past its expiry date. It still ships normally — extend the date above, or close
          the order from Dispatcher when you're done with it.
        </p>
      )}

      {err && <p className="text-sm text-bad bg-bad-soft border border-bad rounded-lg px-3 py-2">{err}</p>}
      {done && (
        <div className="text-sm text-good bg-good-soft border border-good rounded-lg px-3 py-2">
          <p>
            ✓ Invoice <b>{done.invoiceNo}</b> raised for {done.units.toLocaleString('en-IN')} units
            {done.invoiceTotal ? <> · <b>{inr(done.invoiceTotal)}</b></> : null}. The dispatch is recorded.
          </p>
          {/* Fetched with the auth header and opened as a blob: a plain <a href> to the API carries no
              Firebase token, so the request is rejected before it reaches the route. */}
          <button type="button" onClick={openInvoicePdf} className="underline font-medium">Open the invoice PDF →</button>
        </div>
      )}

      <div className="overflow-x-auto border border-line-soft rounded">
        <table className="w-full">
          <thead className="bg-surface-alt"><tr>
            <th className={th}>SKU</th>
            <th className={`${th} text-right`}>Ordered</th>
            <th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`} title="What the client's GRNs acknowledge receiving, across every GRN on this PO">Received</th>
            <th className={`${th} text-right`}>Remaining</th>
            <th className={`${th} text-right`}>Ship now</th>
            <th className={th}>Batch</th>
          </tr></thead>
          <tbody>
            {lines.map(l => {
              const entered = Number(shipNow[l.clientSku]) || 0
              const over = entered > l.remainingUnits
              const settled = l.remainingUnits === 0
              // A gap between what left and what was acknowledged. Flagged, never fed into Ship now:
              // the fix for a short GRN is a credit note or a conversation, not another lorry.
              const shortByGrn = l.receivedUnits != null && l.receivedUnits < l.dispatchedUnits
              return (
                <tr key={l.clientSku} className="border-t border-line-soft align-top">
                  <td className={td}>
                    <div className="font-medium">{l.productLabel}</div>
                    <div className="text-[11px] text-ink-faint">{l.clientSku}</div>
                  </td>
                  <td className={`${td} text-right text-ink-soft`}>{l.orderedUnits}</td>
                  <td className={`${td} text-right text-ink-soft`}>{l.dispatchedUnits}</td>
                  <td className={`${td} text-right`}>
                    {l.receivedUnits == null
                      // No GRN yet is the normal state for a fresh dispatch — a dash, not a zero, which
                      // would read as "they received nothing".
                      ? <span className="text-ink-faint">—</span>
                      : <span className={shortByGrn ? 'text-warn font-medium' : 'text-ink-soft'}>
                          {l.receivedUnits}
                          {shortByGrn ? <span className="block text-[10px]">{l.dispatchedUnits - l.receivedUnits} not acknowledged</span> : null}
                        </span>}
                  </td>
                  <td className={`${td} text-right ${settled ? 'text-good' : 'text-ink-soft'}`}>{settled ? '✓' : l.remainingUnits}</td>
                  <td className={`${td} text-right`}>
                    <input type="number" min={0} max={l.remainingUnits} value={shipNow[l.clientSku] ?? ''}
                      onChange={e => setShipNow(prev => ({ ...prev, [l.clientSku]: e.target.value }))}
                      className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${over ? 'border-bad bg-bad-soft' : 'border-line'}`} />
                    {over && <div className="text-[10px] mt-0.5 text-bad">{entered - l.remainingUnits} over the order</div>}
                  </td>
                  <td className={td}>
                    <input value={batch[l.clientSku] ?? ''} placeholder="—"
                      onChange={e => setBatch(prev => ({ ...prev, [l.clientSku]: e.target.value }))}
                      className="w-28 border border-line rounded px-2 py-1 text-sm" />
                  </td>
                </tr>
              )
            })}
            {lines.length === 0 && <tr><td colSpan={7} className="px-3 py-3 text-sm text-ink-faint">This PO has no lines.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="bg-surface border border-line rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-sm">
            Shipping <b className="tabular-nums">{totals.units.toLocaleString('en-IN')}</b> units
            {totals.value > 0 && <> · <b className="tabular-nums">{inr(totals.value)}</b></>}
          </div>
          <button type="button" onClick={resetToSuggested} className="text-xs text-accent hover:underline">Reset to remaining</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-ink-soft">
            E-way bill (optional)
            <input value={ewayBillNo} onChange={e => setEwayBillNo(e.target.value)}
              className="mt-1 w-full border border-line rounded px-2 py-2 text-sm" />
          </label>
          <p className="text-[11px] text-ink-faint self-end pb-2">
            The invoice number is issued by MFlow when you raise it — nothing to type.
          </p>
        </div>
        {totals.over > 0 && (
          <p className="text-xs text-bad">
            {totals.over === 1 ? 'One line is' : `${totals.over} lines are`} above what the order still owes — fix the amounts in red.
          </p>
        )}
        <button type="button" onClick={createInvoice} disabled={dispatching || totals.units <= 0 || totals.over > 0}
          className="w-full bg-ink text-canvas rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {dispatching ? 'Raising the invoice…' : `Create invoice & dispatch ${totals.units.toLocaleString('en-IN')} units`}
        </button>
      </div>
    </div>
  )
}
