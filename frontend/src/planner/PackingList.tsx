import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { apiPost } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnPrimary } from './ui'
import { packSheet, packList, type PackLine, type PackPo } from './packSheet'

// The packing list for the POs ticked on the aggregator (2026-11-24): on screen first, then printed on its own — the
// rest of the page stays off the paper. Qty is each PO's invoiced plus still-to-ship units (Will not ship lines and a closed PO's unshipped rest count none),
// or still to ship only (Shobhit 2026-12-10) — the default for POs picked by Select open POs, across days and clients.
// Past LIST_FROM POs a column each no longer fits: the sheet becomes a row per SKU, client and MRP.
export interface PackPick { draftId: string; poNumber: string; clientGstin: string; brand: string; due: string }
const LIST_FROM = 7

const n = (x: number) => x.toLocaleString('en-IN')
const kgOf = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`

export default function PackingList({ picks, today, owedOnly: owedFirst = false, onClose }: { picks: PackPick[]; today: string; owedOnly?: boolean; onClose: () => void }) {
  const [pos, setPos] = useState<PackPo[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [owedOnly, setOwedOnly] = useState(owedFirst)
  useEffect(() => {
    let live = true
    // One request for every PO: the server works out open demand once for all of them.
    apiPost<{ pos: { lines: PackLine[] | null }[] }>('/po/aggregator/lines-batch', { pos: picks.map(p => ({ poNumber: p.poNumber, clientGstin: p.clientGstin, draftId: p.draftId })) })
      .then(r => { if (live) setPos(picks.map((p, i) => ({ poNumber: p.poNumber, brand: p.brand, due: p.due, lines: r.pos[i]?.lines ?? [] }))) }, e => { if (live) setErr(errorText(e)) })
    return () => { live = false }
  }, [picks])
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])

  const asList = picks.length >= LIST_FROM
  const s = pos && !asList ? packSheet(pos, owedOnly) : null
  const l = pos && asList ? packList(pos, owedOnly) : null
  const allBrands = [...new Set(picks.map(p => p.brand))]
  const brands = allBrands.length > 3 ? `${allBrands.length} clients` : allBrands.join(', ')
  const qtyText = owedOnly ? 'qty is still to ship' : 'qty is invoiced + still to ship'
  const days = [...new Set(picks.map(p => p.due))].sort()
  const dayText = days.length > 1 ? `ships ${fmtDayMonth(days[0])} – ${fmtDayMonth(days[days.length - 1])}` : days.length ? `ships ${fmtDayMonth(days[0])}` : ''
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
        className={`${asList || (s ? s.pos.length : picks.length) <= 4 ? 'wp-portrait' : ''} mx-auto max-w-5xl rounded-2xl border border-line bg-surface-solid p-5 text-sm text-ink shadow-xl print:max-w-none print:rounded-none print:border-0 print:p-0 print:text-black print:shadow-none`}>
        <div className="mb-3 flex flex-wrap items-start gap-2">
          <div className="mr-auto">
            <h2 className="font-display text-lg font-bold">Packing list · {brands}</h2>
            <p className="text-xs text-ink-soft print:text-black">{s ? s.pos.length : picks.length} PO{(s ? s.pos.length : picks.length) === 1 ? '' : 's'}{l ? ` · ${l.clients} client${l.clients === 1 ? '' : 's'}` : ''}{asList && dayText ? ` · ${dayText}` : ''} · {qtyText} · printed {fmtDateMonth(today)}</p>
          </div>
          <span className="flex flex-wrap items-center gap-2 print:hidden">
            <label className="flex items-center gap-1.5 text-xs text-ink-soft" title="Invoices are often raised before packing; across days, invoiced POs may already be packed">
              <input type="checkbox" className="size-3.5 accent-accent" checked={owedOnly} onChange={e => setOwedOnly(e.target.checked)} />
              Still to ship only
            </label>
            <button type="button" className={btnPrimary} disabled={!(s?.rows.length || l?.groups.length)} onClick={print}>Print</button>
            <button type="button" className={btn} onClick={onClose}>Close</button>
          </span>
        </div>
        {err && <p className="text-xs text-bad">Could not load the POs: {err}</p>}
        {!pos && !err && <p className="text-xs text-ink-soft">Loading {picks.length} PO{picks.length === 1 ? '' : 's'}…</p>}
        {l && !l.groups.length && <p className="text-xs text-ink-soft">Nothing left to ship on these POs.</p>}
        {l && l.groups.length > 0 && (
          <table className="w-full border-collapse text-xs tabular-nums">
            <thead>
              <tr>
                <th className={th}>SKU</th>
                <th className={th}>Client</th>
                <th className={`${th} text-right`}>MRP</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>SKU total</th>
                <th className={`${th} w-8 text-center`}>✓</th>
              </tr>
            </thead>
            <tbody>
              {l.groups.map(g => g.rows.map((r, i) => (
                <tr key={`${g.key}|${r.client}|${r.mrp ?? ''}`} className={`break-inside-avoid ${i === 0 ? 'border-t-2 border-line print:border-black' : ''}`}>
                  {i === 0 && <td className={`${td} align-top font-semibold`} rowSpan={g.rows.length}>{g.name}</td>}
                  <td className={td}>{r.client}</td>
                  <td className={`${td} text-right`}>{r.mrp != null ? `₹${n(r.mrp)}` : '—'}</td>
                  <td className={`${td} text-right`}>{n(r.qty)}</td>
                  {i === 0 && <td className={`${td} align-top text-right font-bold`} rowSpan={g.rows.length}>{n(g.total)}</td>}
                  <td className={`${td} text-center`}><span className="inline-block h-3.5 w-3.5 border-[1.5px] border-ink align-middle print:border-black" /></td>
                </tr>
              )))}
            </tbody>
            <tfoot>
              <tr className="font-bold">
                <td className={`${td} border-t-2`} colSpan={4}>Total packs</td>
                <td className={`${td} border-t-2 text-right`}>{n(l.total)}</td>
                <td className={`${td} border-t-2`} />
              </tr>
              <tr className="font-bold">
                <td className={td} colSpan={4} title={l.totalUnsized ? 'Packs with no pack size set have no weight, so they are counted apart' : undefined}>Total kg</td>
                <td className={`${td} text-right`}>{kgOf(l.totalKg)}{l.totalUnsized ? <span className="block text-[10px] font-normal">+ {n(l.totalUnsized)} unsized</span> : null}</td>
                <td className={td} />
              </tr>
            </tfoot>
          </table>
        )}
        {l && l.emptyPos.length > 0 && <p className="mt-2 text-xs text-ink-soft print:text-black">Nothing to pack on {l.emptyPos.join(', ')}.</p>}
        {l && l.groups.some(g => g.rows.some(r => r.mrp == null)) && <p className="mt-1 text-xs text-warn print:hidden">— = no MRP set for that SKU in Finished Goods Config.</p>}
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
        {(s?.rows.length || l?.groups.length) ? (
          <div className="mt-8 hidden gap-10 text-xs print:flex">
            {['Packed by', 'Checked by', 'Date'].map(x => <span key={x} className="flex-1 border-t border-black pt-1">{x}</span>)}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
