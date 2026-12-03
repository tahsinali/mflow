import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { apiGet, apiPost, apiDownloadFile } from '../api/client'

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
  // What the client's GRNs acknowledge. null = no GRN on this PO yet, which is a different thing from a GRN reporting zero.
  receivedUnits: number | null
  // Units a GRN receipted short on a dispatch it is pinned to. Already inside remainingUnits so they can be
  // re-shipped on a new invoice, but never pre-filled — a late GRN never counts here.
  grnShortUnits: number
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null
  // Marked Will not ship on the planner's Incoming demand tab (ISO time), else null. Greyed with a warning; a quantity can
  // still be entered (Tahsin 2026-11-20).
  wontShipOn?: string | null
}
// The most recent dispatch on this PO. `blockedBy` is null while it can still be corrected in
// place; otherwise it names the guard that stops it, resolved server-side so the page can't disagree
// with the route about what is allowed.
interface LastDispatch {
  challanId: string; challanNo: string | null
  invoiceId: string | null; invoiceNo: string | null
  dispatchedAt: string | null
  units: number
  lines: { clientSku: string; units: number; batchCode: string | null }[]
  blockedBy: string | null
  notes: string | null
  shipTo: string | null
}
interface Header {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
  lastDispatch: LastDispatch | null
  poExpiryDate: string | null; expired: boolean
  // This PO's delivery address — parsed from the PDF, or typed at an earlier dispatch. null = none yet.
  deliveryAddress: string | null
}
interface Po { header: Header; lines: Line[] }
interface IssuedInvoice { poNumber: string; invoiceId: string; invoiceNo: string; invoiceTotal: number; units: number }

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
// Local calendar day, not toISOString() — east of UTC that returns yesterday for most of the morning.
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const todayIso = isoDay(new Date())
const fmtDay = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '')
// Ship-now and Batch are keyed by PO *and* SKU: the same SKU routinely appears on two POs of the
// same client, and keying on the SKU alone would make one box drive both.
const cellKey = (poNumber: string, clientSku: string) => `${poNumber}|${clientSku}`
// Why MFlow won't rewrite an already-issued invoice. Each of these means someone outside this
// screen could already be holding the old figures, so the honest fix is a credit note, not a quiet
// overwrite of a document that has left the building.
const AMEND_BLOCK: Record<string, string> = {
  amend_grn_received: "the client has sent a GRN that covers this dispatch — correcting the invoice now would disagree with what they've already booked.",
  amend_ar_settled: 'the receivable has already been settled or cancelled in accounts.',
  amend_not_latest: 'a later dispatch has been recorded on this PO. Only the most recent one can be corrected.',
  amend_not_single_po: 'this challan covers more than one PO.',
  amend_no_invoice: 'no tax invoice was issued against it.',
}
const blockReason = (code: string) => AMEND_BLOCK[code] ?? 'it can no longer be changed.'

const suggestShipNow = (pos: Po[]): Record<string, string> =>
  Object.fromEntries(pos.flatMap(p => p.lines.map(l =>
    [cellKey(p.header.poNumber, l.clientSku), l.suggestedUnits > 0 ? String(l.suggestedUnits) : ''])))

// Server error codes -> what the operator should do about it. Shared by the raise and the correct
// paths; both routes answer with the same code vocabulary.
function dispatchErrorText(e: unknown): string {
  try {
    const j = JSON.parse((e as Error).message)
    const on = j.poNumber ? ` on ${j.poNumber}` : ''
    if (j.error === 'exceeds_remaining') return `${j.clientSku}${on}: only ${j.remainingUnits} can be recorded, entered ${j.entered}.`
    if (j.error === 'sku_not_on_po') return `${j.clientSku} isn't on ${j.poNumber ?? 'this PO'} — refresh and try again.`
    if (j.error === 'po_closed') return `${j.poNumber ?? 'This PO'} is closed — reopen it under Open POs → Recently closed to dispatch against it.`
    if (j.error === 'po_not_found') return 'One of these POs does not belong to this client — go back and reselect.'
    if (j.error === 'pricing_missing') return `No price, HSN or GST rate for ${(j.skus ?? []).join(', ')}${on} — a tax invoice can't be raised without them. Set them on the PO first.`
    if (j.error === 'future_dispatch_date') return 'A dispatch date in the future is not allowed — pick today or a past date.'
    if (j.error === 'bad_dispatch_date') return 'That dispatch date could not be read.'
    if (j.error === 'challan_not_found') return 'That dispatch no longer exists — reload the page.'
    if (j.error === 'nothing_to_dispatch') return 'Enter at least one quantity.'
    // The correction guards. These can trip between the page loading and the button being pressed —
    // a GRN landing in that gap is exactly the case they exist for.
    if (AMEND_BLOCK[j.error]) return `This dispatch can no longer be corrected: ${blockReason(j.error)} Reload to see where it stands.`
    // Nothing is written until every PO validates, so this only fires if a commit failed partway
    // — the invoice numbers already issued cannot be taken back, so name them.
    if (j.error === 'partial_dispatch') return `Dispatched ${(j.committed ?? []).map((c: { invoiceNo: string }) => c.invoiceNo).join(', ') || 'nothing'}, then ${j.failedPo} failed. Reload before trying again.`
    if (j.error) return String(j.error)
  } catch { /* not JSON — fall through */ }
  return 'Could not complete that — check the entries and try again.'
}

export default function PoDispatchDetailPage() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  // `po` carries one PO number or several, comma-separated. One client (`gstin`) for the whole
  // batch — a PO belongs to exactly one client, and the server rejects any PO that isn't this one's.
  const poNumbers = useMemo(
    () => [...new Set((params.get('po') ?? '').split(',').map(s => s.trim()).filter(Boolean))],
    [params])
  const clientGstin = params.get('gstin') ?? ''
  // `correct=1`: opened from the Dispatcher's "Correct invoice" link on a closed PO — go straight into
  // correcting its last dispatch. A full-PO invoice raised by mistake closes the PO, and a closed PO
  // has no Dispatch button, so this link is the only way back to the correction.
  const wantCorrect = params.get('correct') === '1'

  const [pos, setPos] = useState<Po[]>([])
  const [shipNow, setShipNow] = useState<Record<string, string>>({})   // po|sku -> entered qty
  const [batch, setBatch] = useState<Record<string, string>>({})       // po|sku -> batch code
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [ewayBillNo, setEwayBillNo] = useState('')
  // Printed on the invoice under Ship To — vehicle number, gate, anything else.
  const [notes, setNotes] = useState('')
  // Ship To, per PO (a NOICE batch can go to different warehouses). Pre-filled from the PO's own
  // delivery address; editable, because older POs — and some the parser misses — carry none.
  const [shipTo, setShipTo] = useState<Record<string, string>>({})
  const shipToFromPos = (list: Po[]) => Object.fromEntries(list.map(p => [p.header.poNumber, p.header.deliveryAddress ?? '']))
  // When the goods actually left. Defaults to today and is capped there: a dispatch is a record of
  // something that has happened, so a future date is always a typo. Back-dating is the real case —
  // the lorry went on Friday and the record is being keyed in on Monday.
  const [dispatchedAt, setDispatchedAt] = useState(todayIso)
  const [dispatching, setDispatching] = useState(false)
  const [done, setDone] = useState<{ invoices: IssuedInvoice[]; units: number; invoiceTotal: number; corrected?: boolean } | null>(null)
  const [savingExpiry, setSavingExpiry] = useState('')   // poNumber whose date is being saved
  // Correcting a dispatch already recorded: the PO whose last dispatch is being re-keyed, or '' for
  // the ordinary "ship more" mode. Only one at a time — a correction is a focused, single-document
  // act, and mixing it with a fresh multi-PO dispatch in one submit would be two different things
  // under one button.
  const [amendPo, setAmendPo] = useState('')

  const multi = poNumbers.length > 1
  const clientName = pos[0]?.header.clientName ?? clientGstin

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const loaded = await Promise.all(poNumbers.map(po => apiGet<Po>(
        `/challans/po-dispatch-lines?poNumber=${encodeURIComponent(po)}&clientGstin=${encodeURIComponent(clientGstin)}`)))
      // Keep the order the operator selected them in, which is the order the invoices come out in.
      setPos(loaded)
      setShipTo(shipToFromPos(loaded))
      // Start blank. Pre-filling the whole balance made a part shipment ship everything: any line the
      // operator didn't clear went onto the invoice. "Fill remaining" below is one click when the
      // whole balance really is going.
      setShipNow({})
    } catch (e) { setErr(String((e as Error).message ?? e)) } finally { setLoading(false) }
  }
  useEffect(() => { if (poNumbers.length && clientGstin) load() }, [poNumbers.join(','), clientGstin]) // eslint-disable-line react-hooks/exhaustive-deps

  // Once, on first load only — after a correction the page reloads and must not re-enter it.
  const [autoCorrected, setAutoCorrected] = useState(false)
  useEffect(() => {
    if (!wantCorrect || autoCorrected || pos.length !== 1) return
    setAutoCorrected(true)
    const last = pos[0].header.lastDispatch
    if (!last) { setErr('Nothing has been dispatched on this PO yet, so there is no invoice to correct.'); return }
    if (last.blockedBy) { setErr(`Invoice ${last.invoiceNo ?? ''} can't be corrected: ${blockReason(last.blockedBy)}`); return }
    startAmend(pos[0])
  }, [pos]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetToSuggested = () =>
    setShipNow(amendPo ? prefillFromDispatch(amendPo) : suggestShipNow(pos))

  // In correction mode the boxes start at what WAS recorded, not at what is still owed — the
  // operator is re-keying one number they got wrong, not deciding a fresh shipment.
  function prefillFromDispatch(poNumber: string): Record<string, string> {
    const p = pos.find(x => x.header.poNumber === poNumber)
    const last = p?.header.lastDispatch
    if (!p || !last) return {}
    const was = new Map(last.lines.map(l => [l.clientSku, l]))
    return Object.fromEntries(p.lines.map(l => {
      const w = was.get(l.clientSku)
      return [cellKey(poNumber, l.clientSku), w ? String(w.units) : '']
    }))
  }

  function startAmend(p: Po) {
    const last = p.header.lastDispatch
    if (!last || last.blockedBy) return
    setAmendPo(p.header.poNumber)
    setDone(null); setErr('')
    // Start empty, like a fresh dispatch: the operator types only what actually went. Starting at the recorded
    // figures meant clearing every line that didn't ship — the same trap that produced the wrong invoice.
    // "Fill with what was recorded" brings them back for the one-typo case.
    setShipNow({})
    setBatch(Object.fromEntries(last.lines.map(l => [cellKey(p.header.poNumber, l.clientSku), l.batchCode ?? ''])))
    setDispatchedAt(last.dispatchedAt ? last.dispatchedAt.slice(0, 10) : todayIso)
    setNotes(last.notes ?? '')
    setShipTo(prev => ({ ...prev, [p.header.poNumber]: last.shipTo ?? p.header.deliveryAddress ?? '' }))
  }

  function cancelAmend() {
    setAmendPo(''); setErr('')
    setShipNow({}); setBatch({}); setDispatchedAt(todayIso); setNotes('')
    setShipTo(shipToFromPos(pos))
  }

  // Correct a dispatch already recorded, in place: same invoice number, corrected figures. The
  // server re-checks every guard, so a dispatch that became un-correctable while this page sat open
  // is refused there rather than silently rewritten.
  async function submitAmend() {
    const p = pos.find(x => x.header.poNumber === amendPo)
    const last = p?.header.lastDispatch
    if (!p || !last) return
    setErr('')
    const lines = p.lines
      .map(l => ({
        clientSku: l.clientSku,
        units: Number(shipNow[cellKey(p.header.poNumber, l.clientSku)]) || 0,
        batchCode: (batch[cellKey(p.header.poNumber, l.clientSku)] ?? '').trim(),
      }))
      .filter(l => l.units > 0)
    if (!lines.length) { setErr('A dispatch cannot be corrected to nothing — to undo it entirely, close the PO instead.'); return }
    setDispatching(true)
    try {
      const r = await apiPost<IssuedInvoice>(`/challans/po-dispatch/${last.challanId}/amend`, {
        lines, dispatchedAt: dispatchedAt || undefined, ewayBillNo: ewayBillNo.trim() || undefined,
        // Always sent on a correction, even blank: clearing the box is how a note is removed.
        notes: notes.trim(),
        // Blank Ship To falls back to the PO's address on the server.
        shipTo: (shipTo[p.header.poNumber] ?? '').trim(),
      })
      setDone({ invoices: [r], units: r.units, invoiceTotal: r.invoiceTotal, corrected: true })
      setAmendPo('')
      await load()
      setBatch({}); setEwayBillNo(''); setDispatchedAt(todayIso); setNotes('')
    } catch (e) { setErr(dispatchErrorText(e)) } finally { setDispatching(false) }
  }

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
  // The most a box can hold. Normally what the PO still owes; while correcting, the invoice being
  // corrected gives its own units back first — the same headroom the server's amend cap uses — or a
  // dispatch that took the whole order would read every line as "over the order" and block the fix.
  const capOf = (p: Po, l: Line): number => {
    if (amendPo !== p.header.poNumber) return l.remainingUnits
    const own = (p.header.lastDispatch?.lines ?? [])
      .filter(x => x.clientSku === l.clientSku).reduce((s, x) => s + x.units, 0)
    return l.remainingUnits + own
  }

  // Short of what's owed reads red; exactly what's owed, green. Nothing typed yet stays plain.
  const shortTone = (x: { units: number; owed: number; items: number; itemsOwed: number }) =>
    x.units <= 0 ? 'text-ink-faint' : x.units < x.owed || x.items < x.itemsOwed ? 'text-bad font-semibold' : 'text-good-ink'

  const totals = useMemo(() => {
    // owed / items: what the PO still owes (units, and SKU lines with anything owed), so the summary can read
    // "40 of 50 units" and turn red on a short invoice — a guard against typos (owner 2026-11-18). The batch
    // figures count only the POs being shipped now; a PO left at 0 gets no invoice.
    const perPo = new Map<string, { units: number; value: number; over: number; owed: number; items: number; itemsOwed: number }>()
    let units = 0, value = 0, over = 0, posWithQty = 0, owed = 0, items = 0, itemsOwed = 0
    for (const p of pos) {
      let pu = 0, pv = 0, po = 0, pOwed = 0, pItems = 0, pItemsOwed = 0
      for (const l of p.lines) {
        const n = Number(shipNow[cellKey(p.header.poNumber, l.clientSku)]) || 0
        const cap = capOf(p, l)
        pu += n
        pv += n * (l.unitSellPrice ?? 0)
        if (n > cap) po++
        pOwed += cap
        if (cap > 0) pItemsOwed++
        if (n > 0) pItems++
      }
      perPo.set(p.header.poNumber, { units: pu, value: pv, over: po, owed: pOwed, items: pItems, itemsOwed: pItemsOwed })
      units += pu; value += pv; over += po
      if (pu > 0) { posWithQty++; owed += pOwed; items += pItems; itemsOwed += pItemsOwed }
    }
    return { perPo, units, value, over, posWithQty, owed, items, itemsOwed }
  }, [pos, shipNow, amendPo]) // eslint-disable-line react-hooks/exhaustive-deps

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
      shipTo: (shipTo[p.header.poNumber] ?? '').trim() || undefined,
      // A selected PO with nothing entered against it is dropped, not an error — picking four and
      // filling in three is an ordinary way to work.
    })).filter(p => p.lines.length > 0)
    if (!payload.length) { setErr('Enter at least one ship-now quantity.'); return }
    setDispatching(true)
    try {
      const r = await apiPost<{ invoices: IssuedInvoice[]; units: number; invoiceTotal: number }>(
        '/challans/po-invoice-bulk', {
          clientGstin, pos: payload,
          ewayBillNo: ewayBillNo.trim() || undefined,
          notes: notes.trim() || undefined,
          // Omitted when it's today, so the stamp keeps the time of day rather than snapping to
          // midnight — "dispatched at 14:20" is more use than "dispatched on the 14th".
          dispatchedAt: dispatchedAt && dispatchedAt !== todayIso ? dispatchedAt : undefined,
        })
      setDone(r)
      await load()
      setBatch({}); setEwayBillNo(''); setNotes('')
    } catch (e) { setErr(dispatchErrorText(e)) } finally { setDispatching(false) }
  }

  // Saved straight to Downloads under the invoice number. It used to open as a blob: URL in a new
  // tab, which Chrome's own download button then failed on with a "network error" — the blob was
  // revoked after 60s and a noopener tab can't always read another page's blob anyway.
  async function openInvoicePdf() {
    if (!done?.invoices.length) return
    const first = done.invoices[0].invoiceNo
    await savePdf(`/challans/invoices/pdf?ids=${done.invoices.map(i => i.invoiceId).join(',')}`,
      done.invoices.length === 1 ? `${first}.pdf` : `${first}-+${done.invoices.length - 1}.pdf`)
  }

  // Every invoice already raised on this PO — reachable any time, not only from the success banner.
  const openPoInvoices = (poNumber: string) =>
    savePdf(`/challans/po-invoices/pdf?poNumber=${encodeURIComponent(poNumber)}&clientGstin=${encodeURIComponent(clientGstin)}`,
      `Invoices-${poNumber}.pdf`)

  async function savePdf(path: string, name: string) {
    setErr('')
    try { await apiDownloadFile(path, name) } catch { setErr('Could not download the invoice PDF.') }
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
              ? <>Invoice <b>{done.invoices[0].invoiceNo}</b> {done.corrected ? 'corrected' : 'raised'}</>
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
            {done.invoices.length === 1 ? 'Download the invoice PDF ↓' : `Download all ${done.invoices.length} invoices as one PDF ↓`}
          </button>
        </div>
      )}

      {(amendPo ? pos.filter(p => p.header.poNumber === amendPo) : pos).map(p => {
        const t = totals.perPo.get(p.header.poNumber) ?? { units: 0, value: 0, over: 0, owed: 0, items: 0, itemsOwed: 0 }
        const last = p.header.lastDispatch
        const correcting = amendPo === p.header.poNumber
        return (
        <div key={p.header.poNumber} className="space-y-1">
          {/* What last went out on this PO, and the way back into it. The correction exists for the
              typing error — 120 units where 12 were meant — so it is offered where the mistake is
              visible, next to the figures themselves. */}
          {last && !correcting && (
            <div className="flex items-start justify-between flex-wrap gap-2 text-xs rounded-lg border border-line-soft bg-surface-alt px-3 py-2">
              <span className="text-ink-soft">
                Last dispatch{multi ? ` on ${p.header.poNumber}` : ''}: <b>{last.units.toLocaleString('en-IN')}</b> units
                {last.invoiceNo ? <> · invoice <b>{last.invoiceNo}</b></> : null}
                {last.dispatchedAt ? ` · ${fmtDay(last.dispatchedAt)}` : ''}
                {last.invoiceId && (
                  <button type="button" onClick={() => openPoInvoices(p.header.poNumber)} className="ml-2 font-semibold text-accent hover:underline">
                    Invoice PDF ↓
                  </button>
                )}
              </span>
              {last.blockedBy
                ? <span className="text-ink-faint max-w-[26rem] text-right">Can't be corrected — {blockReason(last.blockedBy)}</span>
                : <button type="button" onClick={() => startAmend(p)} className="font-semibold text-accent hover:underline whitespace-nowrap">
                    ✎ Correct these quantities
                  </button>}
            </div>
          )}
          {correcting && last && (
            <div className="flex items-start justify-between flex-wrap gap-2 text-xs rounded-lg border border-warn bg-warn-soft px-3 py-2">
              <span>
                Correcting invoice <b>{last.invoiceNo}</b> — it keeps its number. Enter only what actually shipped;
                lines left empty come off the invoice and stay owed on the PO. Everything downstream (the PO balance, the receivable) follows.
              </span>
              <button type="button" onClick={cancelAmend} className="font-semibold underline whitespace-nowrap">Cancel</button>
            </div>
          )}
          {multi && !correcting && (
            <div className="flex items-end justify-between flex-wrap gap-2 pt-1">
              <div>
                <h2 className="text-sm font-display font-bold">{p.header.poNumber}</h2>
                <p className={`text-[11px] ${shortTone(t)}`}>
                  {t.units.toLocaleString('en-IN')} of {t.owed.toLocaleString('en-IN')} units owed · {t.items} of {t.itemsOwed} items on this invoice{t.value > 0 ? ` · ${inr(t.value)}` : ''}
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
                <th className={`${th} text-right`} title={correcting ? 'Ordered, less every OTHER dispatch on this PO — the most this corrected invoice can carry' : undefined}>
                  {correcting ? 'Can invoice' : 'Remaining'}
                </th>
                <th className={`${th} text-right`}>Ship now</th>
                <th className={th}>Batch</th>
              </tr></thead>
              <tbody>
                {p.lines.map(l => {
                  const k = cellKey(p.header.poNumber, l.clientSku)
                  const entered = Number(shipNow[k]) || 0
                  const cap = capOf(p, l)
                  const over = entered > cap
                  const settled = cap === 0
                  // A gap between what left and what was acknowledged. Not pre-filled into Ship now: a re-ship
                  // of the short units is allowed (it's inside cap) but has to be typed on purpose.
                  const shortByGrn = l.receivedUnits != null && l.receivedUnits < l.dispatchedUnits
                  const wont = !!l.wontShipOn
                  const wontDate = l.wontShipOn ? new Date(l.wontShipOn).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''
                  return (
                    <tr key={l.clientSku} className={`border-t border-line-soft align-top ${wont ? 'bg-surface-alt text-ink-faint' : ''}`}
                      title={wont ? `Marked Will not ship on ${wontDate} (Incoming demand)` : undefined}>
                      <td className={td}>
                        <div className="font-medium">{l.productLabel}{wont && <span className="ml-1.5 rounded bg-line px-1.5 py-0.5 text-[10px] font-bold text-ink-soft">Will not ship · {wontDate}</span>}</div>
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
                      <td className={`${td} text-right ${settled ? 'text-good' : 'text-ink-soft'}`}>
                        {settled ? '✓' : cap}
                        {!settled && l.grnShortUnits > 0 && <span className="block text-[10px] text-warn">incl. {Math.min(l.grnShortUnits, cap)} to re-ship</span>}
                      </td>
                      <td className={`${td} text-right`}>
                        <input type="number" min={0} max={cap} value={shipNow[k] ?? ''}
                          onChange={e => setShipNow(prev => ({ ...prev, [k]: e.target.value }))}
                          className={`w-20 border rounded px-2 py-1 text-sm text-right tabular-nums ${over ? 'border-bad bg-bad-soft' : 'border-line'}`} />
                        {over && <div className="text-[10px] mt-0.5 text-bad">{entered - cap} over the order</div>}
                        {wont && entered > 0 && <div className="mt-0.5 max-w-[9rem] text-[10px] font-semibold text-warn">Marked Will not ship on {wontDate}. It will still go on the invoice.</div>}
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
          {/* Ship To, per PO. From the PO's own delivery address when it has one; otherwise the
              dispatcher types it here, and it is kept on the PO for its next shipment. */}
          {(() => {
            const v = shipTo[p.header.poNumber] ?? ''
            const fromPo = !!p.header.deliveryAddress
            const missing = !v.trim()
            return (
              <label className="block text-xs text-ink-soft pt-1">
                Ship To{multi ? ` — ${p.header.poNumber}` : ''} · printed on {multi ? 'this' : 'the'} invoice
                <span className="ml-1 text-[11px] text-ink-faint">
                  {fromPo ? '(from the PO — edit if this load goes elsewhere)' : '(not on the PO — type it)'}
                </span>
                <textarea value={v} rows={2} maxLength={400}
                  onChange={e => setShipTo(prev => ({ ...prev, [p.header.poNumber]: e.target.value }))}
                  placeholder="Delivery address, e.g. warehouse name, street, city, PIN"
                  className={`mt-1 w-full border rounded px-2 py-2 text-sm ${missing ? 'border-warn bg-warn-soft' : 'border-line'}`} />
                {missing && <span className="block mt-0.5 text-[11px] text-warn">No delivery address — the invoice will print without a Ship To.</span>}
              </label>
            )
          })()}
        </div>
      )})}

      <div className="bg-surface border border-line rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className={`text-sm ${totals.units > 0 ? shortTone(totals) : ''}`}
            title="Owed: what the PO still owes. Red: this invoice ships less than that — check the quantities for a typo.">
            Shipping <b className="tabular-nums">{totals.units.toLocaleString('en-IN')}</b> of <b className="tabular-nums">{totals.owed.toLocaleString('en-IN')}</b> units owed
            {' '}· <b className="tabular-nums">{totals.items}</b> of {totals.itemsOwed} items
            {totals.value > 0 && <> · <b className="tabular-nums">{inr(totals.value)}</b></>}
            {multi && !amendPo && <> across <b>{totals.posWithQty}</b> of {pos.length} POs</>}
          </div>
          <button type="button" onClick={resetToSuggested} className="text-xs text-accent hover:underline">
            {amendPo ? 'Fill with what was recorded' : 'Fill all remaining'}
          </button>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <label className="text-xs text-ink-soft">
            Dispatch date
            <input type="date" value={dispatchedAt} max={todayIso}
              onChange={e => setDispatchedAt(e.target.value)}
              className="mt-1 w-full border border-line rounded px-2 py-2 text-sm" />
            {dispatchedAt !== todayIso && (
              <span className="block mt-0.5 text-[11px] text-warn">Back-dated — the invoice will carry this date too.</span>
            )}
          </label>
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
        <label className="block text-xs text-ink-soft">
          Notes (optional) — printed on the invoice{multi && !amendPo ? ', on every invoice in this dispatch' : ''}
          <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3} maxLength={500}
            placeholder="Vehicle number, gate, or anything else the invoice should say"
            className="mt-1 w-full border border-line rounded px-2 py-2 text-sm" />
        </label>
        {totals.over > 0 && (
          <p className="text-xs text-bad">
            {totals.over === 1 ? 'One line is' : `${totals.over} lines are`} above what the order still owes — fix the amounts in red.
          </p>
        )}
        <button type="button" onClick={amendPo ? submitAmend : createInvoices}
          disabled={dispatching || totals.units <= 0 || totals.over > 0}
          className="w-full bg-ink text-canvas rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
          {amendPo
            ? (dispatching ? 'Correcting…' : `Correct to ${totals.units.toLocaleString('en-IN')} units`)
            : dispatching
              ? (totals.posWithQty > 1 ? 'Raising the invoices…' : 'Raising the invoice…')
              : `Create ${totals.posWithQty > 1 ? `${totals.posWithQty} invoices` : 'invoice'} & dispatch ${totals.units.toLocaleString('en-IN')} units`}
        </button>
      </div>
    </div>
  )
}
