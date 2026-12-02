import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { apiGet } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnPrimary } from './ui'
import { packSheet, type PackLine, type PackPo } from './packSheet'

// The packing list for the POs ticked on the aggregator (2026-11-24): on screen first, then printed on its own — the
// rest of the page stays off the paper. Qty is each PO's invoiced plus still-to-ship units (Will not ship lines and a closed PO's unshipped rest count none).
export interface PackPick { draftId: string; poNumber: string; clientGstin: string; brand: string; due: string }

const n = (x: number) => x.toLocaleString('en-IN')
const kgOf = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`

export default function PackingList({ picks, today, onClose }: { picks: PackPick[]; today: string; onClose: () => void }) {
  const [pos, setPos] = useState<PackPo[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    Promise.all(picks.map(p => apiGet<{ lines: PackLine[] }>(`/po/aggregator/lines?poNumber=${encodeURIComponent(p.poNumber)}&clientGstin=${encodeURIComponent(p.clientGstin)}&draftId=${encodeURIComponent(p.draftId)}`)
      .then(r => ({ poNumber: p.poNumber, brand: p.brand, due: p.due, lines: r.lines }))))
      .then(r => { if (live) setPos(r) }, e => { if (live) setErr(errorText(e)) })
    return () => { live = false }
  }, [picks])
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])

  const s = pos ? packSheet(pos) : null
  const brands = [...new Set(picks.map(p => p.brand))].join(', ')
  const print = () => {
    const title = document.title
    document.title = `Packing list ${brands} ${fmtDateMonth(today)}`
    document.body.classList.add('pl-printing')
    window.addEventListener('afterprint', () => { document.body.classList.remove('pl-printing'); document.title = title }, { once: true })
    window.print()
  }
  const th = 'border border-line px-2 py-1.5 text-left text-[11px] font-bold uppercase tracking-wide text-ink-soft print:border-black print:text-black'
  const td = 'border border-line px-2 py-1.5 print:border-black'

  return createPortal(
    <div className="pl-root fixed inset-0 z-[100] overflow-auto bg-black/40 p-4 print:static print:bg-white print:p-0" onClick={onClose}>
      <div role="dialog" aria-label="Packing list" onClick={e => e.stopPropagation()}
        className={`${(s ? s.pos.length : picks.length) <= 4 ? 'wp-portrait' : ''} mx-auto max-w-5xl rounded-2xl border border-line bg-surface-solid p-5 text-sm text-ink shadow-xl print:max-w-none print:rounded-none print:border-0 print:p-0 print:text-black print:shadow-none`}>
        <div className="mb-3 flex flex-wrap items-start gap-2">
          <div className="mr-auto">
            <h2 className="font-display text-lg font-bold">Packing list · {brands}</h2>
            <p className="text-xs text-ink-soft print:text-black">{s ? s.pos.length : picks.length} PO{(s ? s.pos.length : picks.length) === 1 ? '' : 's'} · qty is invoiced + still to ship · printed {fmtDateMonth(today)}</p>
          </div>
          <span className="flex gap-2 print:hidden">
            <button type="button" className={btnPrimary} disabled={!s?.rows.length} onClick={print}>Print</button>
            <button type="button" className={btn} onClick={onClose}>Close</button>
          </span>
        </div>
        {err && <p className="text-xs text-bad">Could not load the POs: {err}</p>}
        {!s && !err && <p className="text-xs text-ink-soft">Loading…</p>}
        {s && !s.rows.length && <p className="text-xs text-ink-soft">Nothing left to ship on these POs.</p>}
        {s && s.rows.length > 0 && (
          <table className="w-full border-collapse text-xs tabular-nums">
            <thead>
              <tr>
                <th className={th}>SKU</th>
                <th className={`${th} text-right`}>MRP</th>
                {s.pos.map(p => (
                  <th key={p.poNumber} className={`${th} text-right !normal-case !tracking-normal`}>
                    <span className="block whitespace-nowrap font-mono">{p.poNumber}</span>
                    <span className="block whitespace-nowrap font-normal">ships {fmtDayMonth(p.due)}</span>
                  </th>
                ))}
                {s.pos.length > 1 && <th className={`${th} text-right`}>Total</th>}
                <th className={`${th} w-8 text-center`}>✓</th>
              </tr>
            </thead>
            <tbody>
              {s.rows.map(r => (
                <tr key={r.key} className="break-inside-avoid">
                  <td className={`${td} font-semibold`}>{r.name}</td>
                  <td className={`${td} text-right`}>{r.mrp != null ? `₹${n(r.mrp)}` : '—'}</td>
                  {r.qty.map((q, i) => <td key={s.pos[i].poNumber} className={`${td} text-right ${q ? '' : 'text-ink-faint print:text-black'}`}>{q ? n(q) : '–'}</td>)}
                  {s.pos.length > 1 && <td className={`${td} text-right font-bold`}>{n(r.total)}</td>}
                  <td className={`${td} text-center`}><span className="inline-block h-3.5 w-3.5 border-[1.5px] border-ink align-middle print:border-black" /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-bold">
                <td className={`${td} border-t-2`} colSpan={2}>Total packs</td>
                {s.totals.map((t, i) => <td key={s.pos[i].poNumber} className={`${td} border-t-2 text-right`}>{n(t)}</td>)}
                {s.pos.length > 1 && <td className={`${td} border-t-2 text-right`}>{n(s.total)}</td>}
                <td className={`${td} border-t-2`} />
              </tr>
              <tr className="font-bold">
                <td className={td} colSpan={2} title={s.totalUnsized ? 'Packs with no pack size set have no weight, so they are counted apart' : undefined}>Total kg</td>
                {s.kg.map((k, i) => <td key={s.pos[i].poNumber} className={`${td} text-right`}>{kgOf(k)}{s.unsized[i] ? <span className="block text-[10px] font-normal">+ {n(s.unsized[i])} unsized</span> : null}</td>)}
                {s.pos.length > 1 && <td className={`${td} text-right`}>{kgOf(s.totalKg)}{s.totalUnsized ? <span className="block text-[10px] font-normal">+ {n(s.totalUnsized)} unsized</span> : null}</td>}
                <td className={td} />
              </tr>
            </tfoot>
          </table>
        )}
        {s && s.emptyPos.length > 0 && <p className="mt-2 text-xs text-ink-soft print:text-black">Nothing to pack on {s.emptyPos.join(', ')}.</p>}
        {s && s.rows.some(r => r.mrp == null) && <p className="mt-1 text-xs text-warn print:hidden">— = no MRP set for that SKU in Finished Goods Config.</p>}
        {s && s.rows.length > 0 && (
          <div className="mt-8 hidden gap-10 text-xs print:flex">
            {['Packed by', 'Checked by', 'Date'].map(x => <span key={x} className="flex-1 border-t border-black pt-1">{x}</span>)}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
