import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnPrimary } from './ui'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand. Each day shows the open POs due that day, one
// red pill per client (client + city, e.g. Blinkit Hyderabad). Drag a pill — or one PO from an opened pill — onto
// another day to move its ship day. A move sticks (✋) and can be undone; past a PO's expiry it is warned, not blocked
// (the client may be extending it).
interface AggPo { draftId: string; brand: string; poNumbers: string[]; status: string; target: string; expiry: string | null; units: number; movedFrom: string | null }
type Pending = { ids: string[]; date: string; late: AggPo[] }
const n = (x: number) => x.toLocaleString('en-IN')
const poList = (p: AggPo) => p.poNumbers.join(', ') || '(no PO number)'

export default function PoAggregator({ dates, today, onChanged }: { dates: string[]; today: string; onChanged: () => void }) {
  const [pos, setPos] = useState<AggPo[] | null>(null)
  const [canMove, setCanMove] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)          // `${date}|${brand}` of the opened pill
  const [over, setOver] = useState<string | null>(null)          // the day being dragged over
  const [pending, setPending] = useState<Pending | null>(null)   // a move waiting on the expiry warning
  const [done, setDone] = useState<{ text: string; undo: { draftId: string; date: string }[] } | null>(null)
  const from = dates[0], to = dates[dates.length - 1]
  const load = useCallback(() => {
    apiGet<{ pos: AggPo[]; canMove: boolean }>(`/po/aggregator?from=${from}&to=${to}`)
      .then(r => { setPos(r.pos); setCanMove(r.canMove); setErr(null) }, e => setErr(errorText(e)))
  }, [from, to])
  useEffect(() => { load() }, [load])

  const send = async (moves: { draftId: string; date: string }[], text: string, undo: { draftId: string; date: string }[] | null) => {
    try {
      await apiPost('/po/aggregator/move', { moves })
      setDone(undo ? { text, undo } : null)
      setPending(null)
      load(); onChanged()
    } catch (e) { setErr(errorText(e)) }
  }
  const move = (ids: string[], date: string, force = false) => {
    const mine = (pos ?? []).filter(p => ids.includes(p.draftId) && p.target !== date)
    if (!mine.length) return
    const late = mine.filter(p => p.expiry && p.expiry < date)
    if (late.length && !force) { setPending({ ids, date, late }); return }
    void send(mine.map(p => ({ draftId: p.draftId, date })), `Moved ${mine.length} PO${mine.length === 1 ? '' : 's'} to ${fmtDayMonth(date)}`,
      mine.map(p => ({ draftId: p.draftId, date: p.target })))
  }

  if (err && !pos) return <p className="text-xs text-bad">Could not load the PO aggregator: {err}</p>
  if (!pos) return null
  const pills = (d: string) => {
    const by = new Map<string, AggPo[]>()
    for (const p of pos.filter(x => x.target === d)) by.set(p.brand, [...(by.get(p.brand) ?? []), p])
    return [...by].sort((a, b) => a[0].localeCompare(b[0]))
  }
  const drag = (ids: string[]) => (e: React.DragEvent) => { e.dataTransfer.setData('text/plain', ids.join(',')); e.dataTransfer.effectAllowed = 'move' }

  return (
    <details open className="rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-sm">
      <summary className="cursor-pointer"><b>PO aggregator</b>
        <span className="ml-2 text-ink-soft">{canMove ? 'drag a client’s pill to another day to move its ship day' : 'open POs by ship day'}</span></summary>
      <p className="mt-1 text-xs text-ink-faint">
        One pill per client and city, its POs added up. Click a pill to see its POs and move them one at a time.
        <span className="ml-1">✋ = ship day moved by hand (the rules had set another) · ⏳ = a PO here is past its expiry date.</span>
      </p>
      {pending && (
        <div role="alert" className="mt-2 rounded-xl border border-warn bg-warn-soft px-3 py-2 text-xs text-warn">
          <b>{pending.late.length} PO{pending.late.length === 1 ? '' : 's'} expire{pending.late.length === 1 ? 's' : ''} before {fmtDayMonth(pending.date)}:</b>{' '}
          {pending.late.map(p => `${poList(p)} (expires ${fmtDayMonth(p.expiry!)})`).join('; ')}. Move anyway if the client is extending {pending.late.length === 1 ? 'it' : 'them'}.
          <span className="mt-1.5 flex gap-2">
            <button type="button" className={btnPrimary} onClick={() => move(pending.ids, pending.date, true)}>Move anyway</button>
            <button type="button" className={btn} onClick={() => setPending(null)}>Cancel</button>
          </span>
        </div>
      )}
      {done && (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">{done.text}
          <button type="button" className="font-bold text-accent-ink underline" onClick={() => void send(done.undo, '', null)}>Undo</button></p>
      )}
      {err && <p className="mt-1 text-xs text-bad">{err}</p>}
      <div className="mt-2 overflow-x-auto">
        <div className="grid min-w-[720px] grid-cols-7 gap-1.5">
          {dates.map(d => (
            <div key={d}
              onDragOver={canMove ? e => { e.preventDefault(); setOver(d) } : undefined}
              onDragLeave={canMove ? () => setOver(o => (o === d ? null : o)) : undefined}
              onDrop={canMove ? e => { e.preventDefault(); setOver(null); const ids = e.dataTransfer.getData('text/plain').split(',').filter(Boolean); if (ids.length) move(ids, d) } : undefined}
              className={`flex min-h-24 flex-col gap-1 rounded-xl border p-1.5 ${over === d ? 'border-accent bg-accent-soft' : d === today ? 'border-warn/50 bg-warn-soft/30' : 'border-line bg-surface-solid'}`}>
              <div className="text-center text-[11px] font-bold uppercase tracking-wide text-ink-faint">{fmtDayMonth(d)}{d === today ? ' · today' : ''}</div>
              {pills(d).map(([brand, list]) => {
                const k = `${d}|${brand}`, units = list.reduce((a, p) => a + p.units, 0)
                const moved = list.some(p => p.movedFrom), late = list.some(p => p.expiry && p.expiry < d)
                const count = list.reduce((a, p) => a + Math.max(1, p.poNumbers.length), 0)
                return (
                  <div key={k} className="flex flex-col items-stretch">
                    <button type="button" draggable={canMove} onDragStart={drag(list.map(p => p.draftId))} onClick={() => setOpen(o => (o === k ? null : k))}
                      className={`planner-flag text-left ${canMove ? 'cursor-grab active:cursor-grabbing' : ''}`}
                      title={[`${brand}: ${count} PO${count === 1 ? '' : 's'}, ${n(units)} units due ${fmtDayMonth(d)}.${canMove ? ' Drag to another day to move them all; click to see each.' : ''}`,
                        ...list.map(p => `• ${poList(p)} · ${n(p.units)}${p.movedFrom ? ` · moved by hand from ${fmtDayMonth(p.movedFrom)}` : ''}${p.expiry ? ` · expires ${fmtDayMonth(p.expiry)}` : ''}`)].join('\n')}>
                      {moved && <span aria-label="moved by hand">✋ </span>}{late && <span aria-label="past expiry">⏳ </span>}⚑ {brand} · {count} PO{count === 1 ? '' : 's'} · {n(units)}
                    </button>
                    {open === k && (
                      <ul className="mt-0.5 flex flex-col gap-0.5 rounded-lg border border-line bg-surface px-1.5 py-1 text-[11px]">
                        {list.map(p => (
                          <li key={p.draftId} draggable={canMove} onDragStart={drag([p.draftId])} className={canMove ? 'cursor-grab' : ''}
                            title={canMove ? 'Drag this PO alone to another day' : undefined}>
                            <span className="font-mono">{poList(p)}</span> · {n(p.units)}
                            {p.movedFrom && <span className="text-ink-faint"> · ✋ was {fmtDayMonth(p.movedFrom)}</span>}
                            {p.expiry && <span className={p.expiry < d ? 'text-warn' : 'text-ink-faint'}> · exp {fmtDayMonth(p.expiry)}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
    </details>
  )
}
