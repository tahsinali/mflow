import { useState } from 'react'
import { apiPost } from '../api/client'
import { errorText } from './view'

// Cancelling a PO that has already shipped some of it (Tahsin 2026-11-18): a PO is cancelled whole, so the person must
// say what happens to what went out. Shown when /challans/close-pos skips a PO as has_shipments (server:
// services/cancelShipped). KEEP: the dispatches and invoices stay; the PO counts only what shipped. DELETE: every shipped
// quantity is undone (dispatches + invoices voided, stock back, receivables cancelled) — only while still safe; else the
// reason, and a credit note through the CA.
export interface ShippedCheck {
  shippedUnits: number
  dispatches: { challanId: string; invoiceNo: string | null; date: string | null; units: number }[]
  deleteAllowed: boolean
  blocker: { code: string; invoiceNo?: string | null; date?: string } | null
}
export interface ShippedSkip { poNumber: string; clientGstin: string; reason: string; check?: ShippedCheck }
export const needsChoice = (s: ShippedSkip) => !!s.check && ['has_shipments', 'delete_not_allowed'].includes(s.reason)

const n = (x: number) => x.toLocaleString('en-IN')
const day = (d: string | null) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—')
export function blockerText(b: ShippedCheck['blocker']): string {
  if (!b) return ''
  const inv = b.invoiceNo ? `invoice ${b.invoiceNo}` : 'one of its invoices'
  switch (b.code) {
    case 'grn_received': return 'a GRN has already come in for this PO'
    case 'multi_po_dispatch': return `${inv} also covers other POs`
    case 'no_invoice': return 'one of its dispatches has no invoice'
    case 'payment_recorded': return `a payment is recorded against ${inv}`
    case 'previous_month': return `${inv} is dated ${day(b.date ?? null)} — an earlier month, which your CA may already have filed`
    default: return b.code
  }
}

export default function CancelShippedChoice({ skips, reason, onDone, onCancel }: {
  skips: ShippedSkip[]; reason: string; onDone: (text: string, done: ShippedSkip) => void; onCancel: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // Delete can't be undone: the first click arms it for that PO, the second does it.
  const [armed, setArmed] = useState<string | null>(null)
  const go = async (s: ShippedSkip, shipped: 'keep' | 'delete') => {
    if (shipped === 'delete' && armed !== s.poNumber) { setArmed(s.poNumber); return }
    setArmed(null); setBusy(true); setErr(null); setNote(null)
    try {
      const r = await apiPost<{ closed: string[]; skipped: ShippedSkip[] }>('/challans/close-pos', { reason, pos: [{ poNumber: s.poNumber, clientGstin: s.clientGstin }], shipped })
      if (r.closed.length) onDone(shipped === 'keep' ? `Cancelled ${s.poNumber}, keeping the ${n(s.check!.shippedUnits)} units already shipped`
        : `Cancelled ${s.poNumber}: ${s.check!.dispatches.map(d => d.invoiceNo ?? 'its dispatch').join(', ')} voided, stock put back. Tell your CA the invoice number${s.check!.dispatches.length > 1 ? 's are' : ' is'} cancelled.`, s)
      else {
        const why = r.skipped[0]
        setNote(why?.check?.blocker ? `Can’t delete: ${blockerText(why.check.blocker)}.` : `Not closed: ${why?.reason ?? 'unknown'}`)
      }
    } catch (e) { setErr(errorText(e)) } finally { setBusy(false) }
  }
  return (
    <div role="alert" className="mt-2 flex flex-col gap-3 rounded-xl border border-warn bg-warn-soft px-3 py-2.5 text-xs text-ink" onClick={e => e.stopPropagation()}>
      {skips.map(s => (
        <div key={`${s.poNumber}|${s.clientGstin}`} className="flex flex-col gap-1.5">
          <b className="text-warn">PO {s.poNumber} has already shipped {n(s.check!.shippedUnits)} units.</b>
          <span className="text-ink-soft">
            {s.check!.dispatches.map(d => `${d.invoiceNo ?? 'no invoice'} · ${day(d.date)} · ${n(d.units)} units`).join('; ')}.
            {' '}A PO is cancelled whole: choose what happens to what went out.
          </span>
          <span className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} onClick={() => void go(s, 'keep')}
              className="rounded-lg border border-line bg-surface px-2 py-1 font-bold hover:bg-surface-alt disabled:opacity-50"
              title="The dispatches and invoices stay as they are; the PO counts only what shipped">Keep the shipped part</button>
            <button type="button" disabled={busy || !s.check!.deleteAllowed} onClick={() => void go(s, 'delete')}
              className="rounded-lg border border-bad bg-surface px-2 py-1 font-bold text-bad hover:bg-bad/10 disabled:cursor-not-allowed disabled:opacity-40"
              title={s.check!.deleteAllowed ? 'Undo every dispatch on this PO: invoices voided, stock back, receivables cancelled' : `Not possible: ${blockerText(s.check!.blocker)}`}>
              {armed === s.poNumber ? 'Click again to delete — this can’t be undone' : 'Delete all shipped quantities'}</button>
          </span>
          {armed === s.poNumber && (
            <span className="text-bad">Deleting voids {s.check!.dispatches.map(d => d.invoiceNo ?? 'the dispatch').join(', ')} (the number{s.check!.dispatches.length > 1 ? 's stay' : ' stays'} taken, marked CANCELLED), puts the stock back and cancels what the client owes for it.</span>
          )}
          {!s.check!.deleteAllowed && s.check!.blocker && (
            <span className="text-ink-soft">Delete isn’t possible: {blockerText(s.check!.blocker)}. To undo it, raise a credit note through your CA.</span>
          )}
        </div>
      ))}
      {note && <span className="font-bold text-warn">{note}</span>}
      {err && <span className="text-bad">{err}</span>}
      <button type="button" className="self-start text-ink-soft underline" onClick={onCancel}>Leave {skips.length === 1 ? 'it' : 'them'} open</button>
    </div>
  )
}
