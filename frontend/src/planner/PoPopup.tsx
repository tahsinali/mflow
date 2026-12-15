import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnGo, withPack } from './ui'
import ClosePo from './ClosePo'
import CopyPos from './CopyPos'

// A PO pill's pop-up on the aggregator (Tahsin 2026-11-20): everything the hover and the old inline expansion said, the
// PO PDF, and the PO's products — needed, planned, dispatched, remaining — each with Will not ship. A line marked Will
// not ship leaves open demand: the Dispatch and Work tabs (and so batch-coding, stickering, filling…) stop counting it.
interface PoLine { clientSku: string; ourSku: string | null; name: string; packSizeGrams: number | null
  ordered: number; planned: number; shipped: number; remaining: number; wontShip: boolean; grned?: number | null }
interface Lines { lines: PoLine[]; closed: boolean; canEdit: boolean; draftId: string; fileUrl: string | null; fileRemoved: boolean; deliveryAddress?: string | null; deliveryPlace?: string | null; deliveryPin?: string | null }
export interface PopupPo {
  draftId: string      // the Sales Order the pill belongs to: the lines are read from that one
  poNumber: string; clientGstin: string; brand: string; statusText: string; due: string
  movedFrom: string | null; expiry: string | null; ordered: number; shipped: number
  batch: string[]   // the other POs in its batch (empty when alone)
  canClose: boolean; closed: boolean
  voided: boolean      // closed as Client cancelled / Duplicate: never an order
  runStatus: string    // buffering | review | created | completed | expired
}

const n = (x: number) => x.toLocaleString('en-IN')

export default function PoPopup({ po, today, onClose, onChanged, onClosedDone }: {
  po: PopupPo; today: string; onClose: () => void
  onChanged: () => void                    // a Will not ship tick: the aggregator and the planner re-read
  onClosedDone: (text: string) => void     // the PO was closed or reopened
}) {
  const [d, setD] = useState<Lines | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const q = `poNumber=${encodeURIComponent(po.poNumber)}&clientGstin=${encodeURIComponent(po.clientGstin)}&draftId=${encodeURIComponent(po.draftId)}`
  // Biggest order first; equal quantities keep the PO's own order (stable sort).
  const load = () => apiGet<Lines>(`/po/aggregator/lines?${q}`)
    .then(r => { setD({ ...r, lines: [...r.lines].sort((a, b) => b.ordered - a.ordered) }); setErr(null) }, e => setErr(errorText(e)))
  useEffect(() => { void load() }, [q]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])

  const tick = async (l: PoLine, on: boolean) => {
    setBusy(l.clientSku)
    try {
      await apiPost('/po/aggregator/wont-ship', { poNumber: po.poNumber, clientGstin: po.clientGstin, clientSku: l.clientSku, on })
      await load()
      onChanged()
    } catch (e) { setErr(errorText(e)) } finally { setBusy(null) }
  }

  // Dispatch (Tahsin 2026-11-20): straight to the Dispatcher's ship screen for this PO, unless there is nothing it could
  // ship — said in words, so the button never leads to a refusal.
  const remainingLive = d ? d.lines.reduce((a, l) => a + l.remaining, 0) : null
  const allSkipped = !!d && d.lines.length > 0 && d.lines.every(l => l.wontShip)
  const pastExpiry = !!po.expiry && po.expiry < today
  const blocked: string | null =
    po.voided ? 'Cancelled: this PO was never an order, so there is nothing to dispatch.'
    : po.runStatus === 'buffering' ? 'Still arriving: it becomes a Sales Order within a minute.'
    : po.closed || d?.closed ? `Closed${po.runStatus === 'expired' ? ' (expired)' : ''}: reopen it ${po.canClose ? 'below' : 'in the Dispatcher'} to ship more.`
    : allSkipped ? 'Every product on it is marked Will not ship.'
    : remainingLive === 0 ? (po.shipped > 0 ? 'Everything on it has shipped.' : 'Nothing left to ship on it.')
    : d && !d.canEdit ? 'Only supervisors, ops and plant can dispatch.'
    : null
  const shipUrl = `/sales-order-dispatcher/dispatch?po=${encodeURIComponent(po.poNumber)}&gstin=${encodeURIComponent(po.clientGstin)}`

  const pct = po.ordered > 0 ? Math.round((po.shipped / po.ordered) * 100) : 0
  const live = d?.lines.filter(l => !l.wontShip) ?? []
  const sum = (f: (l: PoLine) => number) => n(live.reduce((a, l) => a + f(l), 0))
  const th = 'px-2 py-1.5 text-right font-bold'
  // GRN done / Shipped (Shobhit 2026-12-08): what the client's GRNs accepted beside what we shipped; "—" before the
  // slash until a GRN is filed for this PO.
  const grnFiled = !!d?.lines.some(l => l.grned != null)
  const grnOver = (grned: number | null | undefined, shipped: number) => `${grned == null ? '—' : n(grned)} / ${n(shipped)}`
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 pt-16" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={`PO ${po.poNumber}`} className="w-full max-w-3xl rounded-2xl border border-line bg-surface-solid text-sm text-ink shadow-xl">
        <div className="flex items-start gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <h3 className="font-display text-base font-bold"><span className="font-mono">{po.poNumber}</span> · {po.brand}</h3>
            <p className="mt-0.5 text-xs text-ink-soft">
              {po.statusText} · due {fmtDayMonth(po.due)}
              {po.movedFrom && <> · ✋ moved by hand, was {fmtDayMonth(po.movedFrom)}</>}
            </p>
            <p className="text-xs text-ink-soft">
              {po.expiry && <span className={po.expiry < today ? 'font-bold text-warn' : ''}>{po.expiry < today ? '⏳ expired' : 'expires'} {fmtDayMonth(po.expiry)} · </span>}
              {pct}% shipped ({n(po.shipped)} of {n(po.ordered)})
              {d && <> · {grnFiled ? `GRN done ${n(d.lines.reduce((a, l) => a + (l.grned ?? 0), 0))}` : 'no GRN yet'}</>}
            </p>
            {/* Where it goes, by its short place name (the full address on hover); one no rule knows yet shows its pincode. */}
            {d?.deliveryAddress && (
              <p className="mt-1 text-xs text-ink" title={d.deliveryAddress}>
                Delivers to: {d.deliveryPlace ? <b>{d.deliveryPlace}</b> : <span className="text-ink-soft">a new location{d.deliveryPin ? `, PIN ${d.deliveryPin}` : ''} (no short name yet)</span>}
              </p>
            )}
            {po.batch.length > 0 && <p className="text-xs text-ink-faint">Came in a batch with {po.batch.join(', ')}: it moves on its own</p>}
          </div>
          <button type="button" className={btn} aria-label="Close" onClick={onClose}>×</button>
        </div>

        <div className="overflow-x-auto px-4 py-3">
          {err && <p role="alert" className="mb-2 text-xs text-bad">{err}</p>}
          {!d ? <p className="text-xs text-ink-faint">Loading products…</p> : (
            <table className="w-full min-w-[560px] border-collapse text-[13px] tabular-nums">
              <thead><tr className="border-b border-line text-[11px] text-ink-soft">
                <th className="px-2 py-1.5 text-left font-bold">Product</th>
                <th className={th} title="What this PO ordered">Needed</th>
                <th className={th} title="The product's dispatch plan from today on, shared out to its open POs earliest-due first">Planned</th>
                <th className={th} title="Units accepted on the client's GRNs / units shipped against this PO (challans)">GRN done / Shipped</th>
                <th className={th} title="Needed less Shipped">Remaining</th>
                <th className="px-2 py-1.5 text-center font-bold" title="We will not send this product on this PO: it leaves the Dispatch and Work tabs">Will not ship</th>
              </tr></thead>
              <tbody>
                {d.lines.map(l => (
                  <tr key={l.clientSku} className={`border-b border-line-soft ${l.wontShip ? 'text-ink-faint' : ''}`}>
                    <td className="px-2 py-1.5">
                      <span className={l.wontShip ? 'line-through' : 'font-semibold'}>{withPack(l.name, l.packSizeGrams)}</span>
                      {l.wontShip && <span className="block text-[11px]">Not in Dispatch or Work</span>}
                    </td>
                    <td className="px-2 py-1.5 text-right font-mono">{n(l.ordered)}</td>
                    <td className="px-2 py-1.5 text-right font-mono">{l.wontShip || !l.planned ? '–' : n(l.planned)}</td>
                    <td className="px-2 py-1.5 text-right font-mono">{grnOver(l.grned, l.shipped)}</td>
                    <td className="px-2 py-1.5 text-right font-mono">{l.wontShip ? '–' : l.remaining ? <b className="text-warn">{n(l.remaining)}</b> : l.shipped >= l.ordered ? <span className="text-good-ink" title="Shipped in full">✓</span> : <span className="text-ink-faint" title="Nothing more will ship: the PO is closed">–</span>}</td>
                    <td className="px-2 py-1.5 text-center">
                      <input type="checkbox" className="size-4 accent-accent" checked={l.wontShip} disabled={!d.canEdit || busy != null || (d.closed && !l.wontShip)}
                        title={!d.canEdit ? 'Only plant, ops and supervisors can change this' : d.closed && !l.wontShip ? 'This PO is closed' : undefined}
                        aria-label={`Will not ship ${l.name}`} onChange={e => void tick(l, e.target.checked)} />
                    </td>
                  </tr>
                ))}
                {!d.lines.length && <tr><td colSpan={6} className="px-2 py-3 text-ink-faint">This PO has no lines.</td></tr>}
              </tbody>
              {d.lines.length > 1 && (
                <tfoot><tr className="font-bold">
                  <td className="px-2 py-1.5">Total{live.length < d.lines.length ? ' (without Will not ship)' : ''}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{sum(l => l.ordered)}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{sum(l => l.planned)}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{grnOver(grnFiled ? live.reduce((a, l) => a + (l.grned ?? 0), 0) : null, live.reduce((a, l) => a + l.shipped, 0))}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{sum(l => l.remaining)}</td>
                  <td />
                </tr></tfoot>
              )}
            </table>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
          {d?.fileUrl
            ? <a href={d.fileUrl} target="_blank" rel="noreferrer" className={btn} title="The PO as the client sent it, in a new tab">Open PO PDF ↗</a>
            : d && <Link to={`/po/review/${d.draftId}`} target="_blank" rel="noreferrer" className={btn}
                title={d.fileRemoved ? 'PO files are kept 30 days: this one is gone, so this opens the PO details' : 'No PO file was kept for this PO: this opens the PO details'}>PO details ↗</Link>}
          <CopyPos poNumbers={[po.poNumber]} label="Copy PO number" className={btn} />
          {po.canClose && <ClosePo buttonClass={btn} closed={po.closed} onDone={t => { onClosedDone(t); onClose() }} pos={[{ poNumber: po.poNumber, clientGstin: po.clientGstin }]} />}
          {/* Dispatch, the main action, on the right (Tahsin 2026-11-20). */}
          {d && (blocked
            ? <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
                <span className="text-xs text-ink-soft">{blocked}</span>
                {/* A closed PO with something shipped: its last invoice can still be corrected (the Dispatcher's link). */}
                {(po.closed || d.closed) && !po.voided && po.shipped > 0 && d.canEdit &&
                  <Link to={`${shipUrl}&correct=1`} className="text-xs font-bold text-accent-ink underline">Correct last invoice</Link>}
                <button type="button" className={`${btnGo} !text-sm !px-4 !py-2`} disabled title={blocked}>Dispatch</button>
              </span>
            : <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
                {pastExpiry && <span className="text-xs font-bold text-warn">Past its expiry date: check the client still takes it.</span>}
                <Link to={shipUrl} className={`${btnGo} !text-sm !px-4 !py-2`} title="Opens the ship screen for this PO; you enter what is going (Remaining above shows what is left)">Dispatch →</Link>
              </span>)}
        </div>
      </div>
    </div>
  )
}
