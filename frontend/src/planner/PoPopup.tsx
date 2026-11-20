import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, withPack } from './ui'
import ClosePo from './ClosePo'
import CopyPos from './CopyPos'

// A PO pill's pop-up on the aggregator (Tahsin 2026-11-20): everything the hover and the old inline expansion said, the
// PO PDF, and the PO's products — needed, planned, dispatched, remaining — each with Will not ship. A line marked Will
// not ship leaves open demand: the Dispatch and Work tabs (and so batch-coding, stickering, filling…) stop counting it.
interface PoLine { clientSku: string; ourSku: string | null; name: string; packSizeGrams: number | null
  ordered: number; planned: number; shipped: number; remaining: number; wontShip: boolean }
interface Lines { lines: PoLine[]; closed: boolean; canEdit: boolean; draftId: string; fileUrl: string | null; fileRemoved: boolean }
export interface PopupPo {
  poNumber: string; clientGstin: string; brand: string; statusText: string; due: string
  movedFrom: string | null; expiry: string | null; ordered: number; shipped: number
  batch: string[]   // the other POs in its batch (empty when alone)
  canClose: boolean; closed: boolean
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
  const q = `poNumber=${encodeURIComponent(po.poNumber)}&clientGstin=${encodeURIComponent(po.clientGstin)}`
  const load = () => apiGet<Lines>(`/po/aggregator/lines?${q}`).then(r => { setD(r); setErr(null) }, e => setErr(errorText(e)))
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

  const pct = po.ordered > 0 ? Math.round((po.shipped / po.ordered) * 100) : 0
  const live = d?.lines.filter(l => !l.wontShip) ?? []
  const sum = (f: (l: PoLine) => number) => n(live.reduce((a, l) => a + f(l), 0))
  const th = 'px-2 py-1.5 text-right font-bold'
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
            </p>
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
                <th className={th} title="Shipped against this PO (challans)">Dispatched</th>
                <th className={th} title="Needed less Dispatched">Remaining</th>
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
                    <td className="px-2 py-1.5 text-right font-mono">{n(l.shipped)}</td>
                    <td className="px-2 py-1.5 text-right font-mono">{l.wontShip ? '–' : l.remaining ? <b className="text-warn">{n(l.remaining)}</b> : <span className="text-good-ink">✓</span>}</td>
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
                  <td className="px-2 py-1.5 text-right font-mono">{sum(l => l.shipped)}</td>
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
          <CopyPos poNumbers={[po.poNumber]} />
          {po.canClose && <ClosePo closed={po.closed} onDone={t => { onClosedDone(t); onClose() }} pos={[{ poNumber: po.poNumber, clientGstin: po.clientGstin }]} />}
        </div>
      </div>
    </div>
  )
}
