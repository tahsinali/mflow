import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPost, apiGetBlob } from '../api/client'

// Record a shipment against one PO — or against several POs of the SAME client in one go. One row
// per SKU — what was ordered, what has already gone out, what is still owed — and the operator types
// how many are leaving now and the batch they came from. Shipping part of a line is ordinary: the
// rest follows on a later challan, and the PO stays open until every line is whole.
//
// A multi-PO dispatch is N ordinary dispatches that happen together, NOT one merged shipment. Each
// PO gets its own tax invoice, its own number, its own challan and its own receivable, because that
// is what the client's GRN and the GST return are keyed to. The only thing the batch shares is the
// moment of dispatch and the single PDF at the end, which is each invoice on its own page.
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
interface Po { header: Header; lines: Line[] }
interface IssuedInvoice { poNumber: string; invoiceId: string; invoiceNo: string; invoiceTotal: number; units: number }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '')
// Ship-now and Batch are keyed by PO *and* SKU: the same SKU routinely appears on two POs of the
// same client, and keying on the SKU alone would make one box drive both.
const cellKey = (poNumber: string, clientSku: string) => `${poNumber}|${clientSku}`
const suggestShipNow = (pos: Po[]): Record<string, string> =>
  Object.fromEntries(pos.flatMap(p => p.lines.map(l =>
    [cellKey(p.header.poNumber, l.clientSku), l.suggestedUnits > 0 ? String(l.suggestedUnits) : ''])))

export default function PoDispatchDetailPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  // `po` carries one PO number or several, comma-separated. One client (`gstin`) for the whole
  // batch — a PO belongs to exactly one client, and the server rejects any PO that isn't this one's.
  const poNumbers = useMemo(
    () => [...new Set((params.get('po') ?? '').split(',').map(s => s.trim()).filter(Boolean))],
    [params])
  const clientGstin = params.get('gstin') ?? ''

  const [pos, setPos] = useState<Po[]>([])
  const [shipNow, setShipNow] = useState<Record<string, string>>({})   // po|sku -> entered qty
  const [batch, setBatch] = useState<Record<string, string>>({})       // po|sku -> batch code
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [ewayBillNo, setEwayBillNo] = useState('')
  const [dispatching, setDispatching] = useState(false)
  const [done, setDone] = useState<{ invoices: IssuedInvoice[]; units: number; invoiceTotal: number } | null>(null)
  const [savingExpiry, setSavingExpiry] = useState('')   // poNumber whose date is being saved

  const multi = poNumbers.length > 1
  const clientName = pos[0]?.header.clientName ?? clientGstin

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const loaded = await Promise.all(poNumbers.map(po => apiGet<Po>(
        `/challans/po-dispatch-lines?poNumber=${encodeURIComponent(po)}&clientGstin=${encodeURIComponent(clientGstin)}`)))
      // Keep the order the operator selected them in, which is the order the invoices come out in.
      setPos(loaded)
      // Pre-fill the whole outstanding balance — the common case is "send what's left". Editing a
      // number down is quicker than typing every one from scratch.
      setShipNow(suggestShipNow(loaded))
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumbers.length && clientGstin) load() }, [poNumbers.join(','), clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () => setShipNow(suggestShipNow(pos))

  // An expired order is still fully workable — the date passing doesn't close anything. Extending it
  // here means the dispatcher never has to leave the screen they're shipping from.
  async function saveExpiry(po: Po, value: string) {
    if (!value) return
    setSavingExpiry(po.header.poNumber); setErr('')
    try {
      await apiPost(`/po/${po.header.draftId}/extend`, { poExpiryDate: value })
      // Patch the header in place rather than reloading — a reload would reset every Ship-now and
      // Batch box the operator had already filled in, which is exactly when they'd reach for this.
      setPos(prev => prev.map(p => p.header.poNumber === po.header.poNumber
        ? { ...p, header: { ...p.header, poExpiryDate: value, expired: value < new Date().toISOString().slice(0, 10) } }
        : p))
    } catch (e) {
      let msg = 'Could not change the expiry date.'
      try {
        const j = JSON.parse((e as Error).message)
        if (j.error === 'invalid_expiry_date') msg = 'That date could not be read.'
        else if (j.error === 'forbidden') msg = 'You do not have permission to change this date.'
        else if (j.error === 'not_found') msg = 'This order is closed — reopen it instead of extending it.'
      } catch { /* raw */ }
      setErr(msg)
    } finally { setSavingExpiry('') }
  }

  // Per-PO and whole-batch totals in one pass — the footer shows the batch, each section header
  // shows its own PO so the operator can see what each invoice will come to before raising it.
  const totals = useMemo(() => {
    const perPo = new Map<string, { units: number; value: number; over: number }>()
    let units = 0, value = 0, over = 0, posWithQty = 0
    for (const p of pos) {
      let pu = 0, pv = 0, po = 0
      for (const l of p.lines) {
        const n = Number(shipNow[cellKey(p.header.poNumber, l.clientSku)]) || 0
        pu += n
        pv += n * (l.unitSellPrice ?? 0)
        if (n > l.remainingUnits) po++
      }
      perPo.set(p.header.poNumber, { units: pu, value: pv, over: po })
      units += pu; value += pv; over += po
      if (pu > 0) posWithQty++
    }
    return { perPo, units, value, over, posWithQty }
  }, [pos, shipNow])

  // Raising the invoice IS recording the dispatch — one action, one document per PO, no second
  // number to key in and no chance of the two disagreeing. Always the bulk endpoint, including for a
  // single PO: one PO is the N=1 case of the same server-side path, so there is no second code path
  // that can drift from this one.
  async function createInvoices() {
    setErr('')
    const payload = pos.map(p => ({
      poNumber: p.header.poNumber,
      lines: p.lines
        .map(l => ({
          clientSku: l.clientSku,
          units: Number(shipNow[cellKey(p.header.poNumber, l.clientSku)]) || 0,
          batchCode: (batch[cellKey(p.header.poNumber, l.clientSku)] ?? '').trim(),
        }))
        .filter(l => l.units > 0),
      // A selected PO with nothing entered against it is dropped, not an error — picking four and
      // filling in three is an ordinary way to work.
    })).filter(p => p.lines.length > 0)
    if (!payload.length) { setErr('Enter at least one ship-now quantity.'); return }
    setDispatching(true)
    try {
      const r = await apiPost<{ invoices: IssuedInvoice[]; units: number; invoiceTotal: number }>(
        '/challans/po-invoice-bulk', { clientGstin, pos: payload, ewayBillNo: ewayBillNo.trim() || undefined })
      setDone(r)
      await load()
      setBatch({}); setEwayBillNo('')
    } catch (e) {
      let msg = 'Could not raise the invoice — check the entries and try again.'
      try {
        const j = JSON.parse((e as Error).message)
        const on = j.poNumber ? ` on ${j.poNumber}` : ''
        if (j.error === 'exceeds_remaining') msg = `${j.clientSku}${on}: only ${j.remainingUnits} left to ship, entered ${j.entered}.`
        else if (j.error === 'sku_not_on_po') msg = `${j.clientSku} isn't on ${j.poNumber ?? 'this PO'} — refresh and try again.`
        else if (j.error === 'po_closed') msg = `${j.poNumber ?? 'This PO'} is already closed — remove it from the selection.`
        else if (j.error === 'po_not_found') msg = 'One of these POs does not belong to this client — go back and reselect.'
        else if (j.error === 'pricing_missing') msg = `No price, HSN or GST rate for ${(j.skus ?? []).join(', ')}${on} — a tax invoice can't be raised without them. Set them on the PO first.`
        // Nothing is written until every PO validates, so this only fires if a commit failed partway
        // — the invoice numbers already issued cannot be taken back, so name them.
        else if (j.error === 'partial_dispatch') msg = `Dispatched ${(j.committed ?? []).map((c: IssuedInvoice) => c.invoiceNo).join(', ') || 'nothing'}, then ${j.failedPo} failed. Reload before trying again.`
        else if (j.error) msg = j.error
      } catch { /* raw */ }
      setErr(msg)
    } finally { setDispatching(false) }
  }

  // Fetched with the auth header and opened as a blob: a plain <a href> to the API carries no
  // Firebase token, so the request is rejected before it reaches the route.
  async function openInvoicePdf() {
    if (!done?.invoices.length) return
    setErr('')
    const ids = done.invoices.map(i => i.invoiceId)
    try {
      const url = URL.createObjectURL(await apiGetBlob(`/challans/invoices/pdf?ids=${ids.join(',')}`))
      window.open(url, '_blank', 'noopener')
      // Freed on the next tick, not immediately — revoking before the new tab has read it shows a
      // blank viewer.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch { setErr('Could not open the invoice PDF.') }
  }

  if (!poNumbers.length || !clientGstin) return <div className="p-4 text-sm text-bad">Missing PO or client — go back and open this from Dispatcher.</div>
  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const td = 'px-3 py-2 text-sm'
  const th = 'text-left text-xs font-medium text-ink-soft px-3 py-2'

  const expiryControl = (p: Po) => (
    <label className="text-xs text-ink-soft flex items-center gap-2">
      {p.header.expired
        ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">EXPIRED</span>
        : <span>Expires</span>}
      <input type="date" disabled={savingExpiry === p.header.poNumber} defaultValue={dateVal(p.header.poExpiryDate)}
        key={p.header.poExpiryDate ?? 'none'}
        onChange={e => saveExpiry(p, e.target.value)}
        className="border border-line rounded px-2 py-1 text-sm disabled:opacity-40" />
    </label>
  )

  return (
    <div className="p-4 max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <button onClick={() => nav('/sales-order-dispatcher')} className="text-xs text-accent hover:underline mb-1">← Back to Dispatcher</button>
          <h1 className="text-lg font-semibold">
            {multi ? `${poNumbers.length} POs` : poNumbers[0]}
            <span className="text-ink-faint font-normal"> · {clientName}</span>
          </h1>
          {multi && (
            <p className="text-xs text-ink-faint mt-0.5">
              One tax invoice per PO, raised together. You'll get a single PDF with all {poNumbers.length} on separate pages.
            </p>
          )}
        </div>
        {!multi && pos[0] && expiryControl(pos[0])}
      </div>
      {!multi && pos[0]?.header.expired && (
        <p className="text-xs text-ink-soft">
          This order is past its expiry date. It still ships normally — extend the date above, or close
          the order from Dispatcher when you're done with it.
        </p>
      )}

      {err && <p className="text-sm text-bad bg-bad-soft border border-bad rounded-lg px-3 py-2">{err}</p>}
      {done && (
        <div className="text-sm text-good bg-good-soft border border-good rounded-lg px-3 py-2 space-y-1">
          <p>
            ✓ {done.invoices.length === 1
              ? <>Invoice <b>{done.invoices[0].invoiceNo}</b> raised</>
              : <><b>{done.invoices.length} invoices</b> raised</>} for {done.units.toLocaleString('en-IN')} units
            {done.invoiceTotal ? <> · <b>{inr(done.invoiceTotal)}</b></> : null}. The dispatch is recorded.
          </p>
          {done.invoices.length > 1 && (
            <ul className="text-xs text-ink-soft">
              {done.invoices.map(i => (
                <li key={i.invoiceId}><b>{i.invoiceNo}</b> · {i.poNumber} · {i.units.toLocaleString('en-IN')} units{i.invoiceTotal ? ` · ${inr(i.invoiceTotal)}` : ''}</li>
              ))}
            </ul>
          )}
          <button type="button" onClick={openInvoicePdf} className="underline font-medium">
            {done.invoices.length === 1 ? 'Open the invoice PDF →' : `Open all ${done.invoices.length} invoices as one PDF →`}
          </button>
        </div>
      )}

      {pos.map(p => {
        const t = totals.perPo.get(p.header.poNumber) ?? { units: 0, value: 0, over: 0 }
        return (
        <div key={p.header.poNumber} className="space-y-1">
          {multi && (
            <div className="flex items-end justify-between flex-wrap gap-2 pt-1">
              <div>
                <h2 className="text-sm font-display font-bold">{p.header.poNumber}</h2>
                <p className="text-[11px] text-ink-faint">
                  {t.units.toLocaleString('en-IN')} units on this invoice{t.value > 0 ? ` · ${inr(t.value)}` : ''}
                </p>
              </div>
              {expiryControl(p)}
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
                {p.lines.map(l => {
                  const k = cellKey(p.header.poNumber, l.clientSku)
                  const entered = Number(shipNow[k]) || 0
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
                        <input type="number" min={0} max={l.remainingUnits} value={shipNow[k] ?? ''}
                          onChange={e => setShipNow(prev => ({ ...prev, [k]: e.target.value }))}
                          className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${over ? 'border-bad bg-bad-soft' : 'border-line'}`} />
                        {over && <div className="text-[10px] mt-0.5 text-bad">{entered - l.remainingUnits} over the order</div>}
                      </td>
                      <td className={td}>
                        <input value={batch[k] ?? ''} placeholder="—"
                          onChange={e => setBatch(prev => ({ ...prev, [k]: e.target.value }))}
                          className="w-28 border border-line rounded px-2 py-1 text-sm" />
                      </td>
                    </tr>
                  )
                })}
                {p.lines.length === 0 && <tr><td colSpan={7} className="px-3 py-3 text-sm text-ink-faint">This PO has no lines.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )})}

      <div className="bg-surface border border-line rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-sm">
            Shipping <b className="tabular-nums">{totals.units.toLocaleString('en-IN')}</b> units
            {totals.value > 0 && <> · <b className="tabular-nums">{inr(totals.value)}</b></>}
            {multi && <> across <b>{totals.posWithQty}</b> of {pos.length} POs</>}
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
            {multi
              ? 'Invoice numbers are issued by MFlow — one per PO, in the order above.'
              : 'The invoice number is issued by MFlow when you raise it — nothing to type.'}
          </p>
        </div>
        {totals.over > 0 && (
          <p className="text-xs text-bad">
            {totals.over === 1 ? 'One line is' : `${totals.over} lines are`} above what the order still owes — fix the amounts in red.
          </p>
        )}
        <button type="button" onClick={createInvoices} disabled={dispatching || totals.units <= 0 || totals.over > 0}
          className="w-full bg-ink text-canvas rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {dispatching
            ? (totals.posWithQty > 1 ? 'Raising the invoices…' : 'Raising the invoice…')
            : `Create ${totals.posWithQty > 1 ? `${totals.posWithQty} invoices` : 'invoice'} & dispatch ${totals.units.toLocaleString('en-IN')} units`}
        </button>
      </div>
    </div>
  )
}
