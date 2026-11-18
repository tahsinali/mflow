import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnPrimary, field } from './ui'
import ClosePo from './ClosePo'
import CopyPos from './CopyPos'
import PastExpiryPos from './PastExpiryPos'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand. Each day shows the open POs due that day, one
// red pill per client (client + city, e.g. Blinkit Hyderabad). Drag a pill — or one PO from an opened pill — onto
// another day to move its ship day. A move sticks (✋) and can be undone; past a PO's expiry it is warned, not blocked
// (the client may be extending it).
// Status (Tahsin 2026-11-03): completed and expired POs stay on their day too, and every pill is coloured by how much of
// its POs has shipped — blue all of it, orange part (deeper = less), red none. Only open POs can be moved.
// Closed (Tahsin 2026-11-04): a PO closed before it all shipped — any reason: client cancelled, will not fulfill… — is
// grey here, on the grid and in Progress, and is not planned. Close… / Reopen on an opened pill (the Dispatcher's action).
// Expired POs (status expired) get their own dark-red pill, whatever shipped (same day).
interface AggMember { poNumber: string; clientGstin?: string; ordered: number; shipped: number; closed: boolean; closeNote?: string | null }
interface AggPo { draftId: string; brand: string; clientGstin?: string; poNumbers: string[]; status: string; target: string; expiry: string | null; units: number; movedFrom: string | null
  shipped?: number; members?: AggMember[]; movable?: boolean; closed?: boolean }   // optional: absent from a backend deployed before them
type Pending = { ids: string[]; date: string; late: AggPo[] }
const n = (x: number) => x.toLocaleString('en-IN')
const poList = (p: AggPo) => p.poNumbers.join(', ') || '(no PO number)'
const STATUS: Record<string, string> = { buffering: 'Arriving', review: 'Open (in review)', created: 'Open (jobs created)', completed: 'Completed', expired: 'Expired' }
const movable = (p: AggPo) => p.movable ?? true
const orderedOf = (p: AggPo) => (p.members ? p.members.reduce((s, m) => s + m.ordered, 0) : p.units)
/** Closed before it all shipped: grey, whatever the reason. A closed PO that shipped in full stays blue. */
const closedShort = (p: AggPo) => !!p.closed && (p.shipped ?? 0) < orderedOf(p)
const pct = (shipped: number, ordered: number) => (ordered > 0 ? Math.round((shipped / ordered) * 100) : 0)
/** The pill's colour class for the share shipped: full · part (3 shades of orange, deeper = less shipped) · none (red, the default). */
export function fillClass(shipped: number, ordered: number): string {
  if (ordered > 0 && shipped >= ordered) return 'po-full'
  if (shipped <= 0) return ''
  const f = shipped / ordered
  return f < 1 / 3 ? 'po-part-low' : f < 2 / 3 ? 'po-part-mid' : 'po-part-high'
}
const memberLine = (p: AggPo, m: AggMember) =>
  `• ${m.poNumber} · ${n(m.shipped)} of ${n(m.ordered)} shipped (${pct(m.shipped, m.ordered)}%) · ${m.closed ? `Closed${m.closeNote ? ` — ${m.closeNote}` : ''}` : STATUS[p.status] ?? p.status}`

interface FoundPo { poNumber: string; brand: string; target: string | null; status: string; voided: boolean }

// Find PO (Tahsin 2026-11-18): type part of a PO number. In this week: its pill opens, the PO is marked, other pills
// fade. Anywhere else: where it ships, with Go there (onJump moves the page's week to start on that day).
export default function PoAggregator({ dates, today, onChanged, onJump }: { dates: string[]; today: string; onChanged: () => void; onJump?: (date: string) => void }) {
  const [q, setQ] = useState('')
  const [found, setFound] = useState<FoundPo[] | null>(null)
  const needle = q.trim().toLowerCase()
  const hit = (p: AggPo) => needle.length >= 3 && p.poNumbers.some(x => x.toLowerCase().includes(needle))
  useEffect(() => {
    if (needle.length < 3) { setFound(null); return }
    let live = true
    const t = setTimeout(() => { apiGet<FoundPo[]>(`/po/aggregator/find?q=${encodeURIComponent(needle)}`).then(r => { if (live) setFound(r) }, () => { if (live) setFound([]) }) }, 250)
    return () => { live = false; clearTimeout(t) }
  }, [needle])
  const [pos, setPos] = useState<AggPo[] | null>(null)
  const [canMove, setCanMove] = useState(false)
  const [canClose, setCanClose] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)          // `${date}|${brand}` of the opened pill
  const [over, setOver] = useState<string | null>(null)          // the day being dragged over
  const [pending, setPending] = useState<Pending | null>(null)   // a move waiting on the expiry warning
  const [done, setDone] = useState<{ text: string; undo: { draftId: string; date: string }[] } | null>(null)
  const from = dates[0], to = dates[dates.length - 1]
  const load = useCallback(() => {
    apiGet<{ pos: AggPo[]; canMove: boolean; canClose?: boolean }>(`/po/aggregator?from=${from}&to=${to}`)
      .then(r => { setPos(r.pos); setCanMove(r.canMove); setCanClose(!!r.canClose); setErr(null) }, e => setErr(errorText(e)))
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
  const closedDone = (text: string) => { setDone({ text, undo: [] }); load(); onChanged() }
  const move = (ids: string[], date: string, force = false) => {
    const mine = (pos ?? []).filter(p => ids.includes(p.draftId) && p.target !== date && movable(p))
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
    // Closed-short and expired POs get their own pills (grey, dark red), after the client's live one.
    const kind = (p: AggPo) => (closedShort(p) ? '\u0001' : p.status === 'expired' ? '\u0002' : '')
    for (const p of pos.filter(x => x.target === d)) { const k = `${p.brand}${kind(p)}`; by.set(k, [...(by.get(k) ?? []), p]) }
    return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([k, list]) => [k.replace(/[\u0001\u0002]/, ''), list, k] as const)
  }
  const drag = (ids: string[]) => (e: React.DragEvent) => { e.dataTransfer.setData('text/plain', ids.join(',')); e.dataTransfer.effectAllowed = 'move' }

  return (
    <details open className="rounded-2xl border border-line bg-surface px-4 py-4 text-sm">
      <summary className="cursor-pointer"><b>PO aggregator</b>
        <span className="ml-2 text-ink-soft">{canMove ? 'drag a client’s pill to another day to move its ship day' : 'POs by ship day'}</span></summary>
      <p className="mt-2 text-xs leading-relaxed text-ink-faint">
        One pill per client and city, its POs added up. Click a pill to see its POs and move them one at a time.
        <span className="ml-1">✋ = ship day moved by hand (the rules had set another) · ⏳ = a PO here is past its expiry date.</span>
      </p>
      <PastExpiryPos today={today} canClose={canClose} onClosed={closedDone} />
      <p className="mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1.5 text-xs leading-relaxed text-ink-faint">Shipped:
        <span className="planner-flag po-full">all</span><span className="planner-flag po-part-high">⅔ +</span><span className="planner-flag po-part-mid">⅓–⅔</span>
        <span className="planner-flag po-part-low">under ⅓</span><span className="planner-flag">none</span><span className="planner-flag po-closed">closed</span><span className="planner-flag po-expired">expired</span>
        <span>· hover a pill for each PO’s status. Completed and expired POs stay on their day and cannot be moved.{canClose ? ' Open a pill to close a PO with a reason (client cancelled, will not fulfill…): it leaves the plan and goes grey everywhere in the planner.' : ''}</span>
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find PO number…" aria-label="Find PO number" className={`${field} w-56`} />
        {q && <button type="button" className="font-bold text-accent-ink underline" onClick={() => setQ('')}>Clear</button>}
        {needle.length > 0 && needle.length < 3 && <span className="text-ink-faint">Type at least 3 characters.</span>}
        {needle.length >= 3 && (() => {
          const here = (pos ?? []).filter(hit).length
          const elsewhere = (found ?? []).filter(f => f.voided || !f.target || f.target < from || f.target > to)
          if (found === null) return <span className="text-ink-faint">Searching…</span>
          if (!here && !found.length) return <span className="text-ink-soft">No PO matches “{q.trim()}”.</span>
          return (<>
            {here > 0 && <span className="font-bold text-ink-soft">{here} in these days, marked below.</span>}
            {elsewhere.length > 0 && (
              <ul className="basis-full flex flex-col gap-1">
                {elsewhere.map(f => (
                  <li key={`${f.poNumber}|${f.brand}`} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold">{f.poNumber}</span><span className="text-ink-soft">{f.brand}</span>
                    {f.voided
                      ? <span className="text-ink-faint">closed as cancelled / duplicate — not counted as demand</span>
                      : f.target
                        ? <>
                            <span className="text-ink-soft">ships {fmtDayMonth(f.target)} · {STATUS[f.status] ?? f.status}</span>
                            {onJump && <button type="button" className={btn} onClick={() => onJump(f.target!)}>Go there</button>}
                          </>
                        : <span className="text-ink-faint">no ship day yet</span>}
                  </li>
                ))}
              </ul>
            )}
          </>)
        })()}
      </div>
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
          {done.undo.length > 0 && <button type="button" className="font-bold text-accent-ink underline" onClick={() => void send(done.undo, '', null)}>Undo</button>}</p>
      )}
      {err && <p className="mt-1 text-xs text-bad">{err}</p>}
      <div className="mt-4 overflow-x-auto">
        <div className="grid min-w-[720px] grid-cols-7 gap-2.5">
          {dates.map(d => (
            <div key={d}
              onDragOver={canMove ? e => { e.preventDefault(); setOver(d) } : undefined}
              onDragLeave={canMove ? () => setOver(o => (o === d ? null : o)) : undefined}
              onDrop={canMove ? e => { e.preventDefault(); setOver(null); const ids = e.dataTransfer.getData('text/plain').split(',').filter(Boolean); if (ids.length) move(ids, d) } : undefined}
              className={`flex min-h-36 flex-col gap-2.5 rounded-xl border p-2.5 ${over === d ? 'border-accent bg-accent-soft' : d === today ? 'border-warn/50 bg-warn-soft/30' : 'border-line bg-surface-solid'}`}>
              <div className="pb-1 text-center text-[11px] font-bold uppercase tracking-wide text-ink-faint">{fmtDayMonth(d)}{d === today ? ' · today' : ''}</div>
              {pills(d).map(([brand, list, key]) => {
                const k = `${d}|${key}`, units = list.reduce((a, p) => a + p.units, 0), grey = list.every(closedShort), expired = list.every(p => p.status === 'expired')
                const moved = list.some(p => p.movedFrom), late = list.some(p => movable(p) && p.expiry && p.expiry < d)
                const count = list.reduce((a, p) => a + Math.max(1, p.poNumbers.length), 0)
                const shipped = list.reduce((a, p) => a + (p.shipped ?? 0), 0)
                const ordered = list.reduce((a, p) => a + orderedOf(p), 0)
                const ids = list.filter(movable).map(p => p.draftId), dragOk = canMove && ids.length > 0
                const searching = needle.length >= 3, matched = searching && list.some(hit)
                return (
                  <div key={k} className={`flex flex-col items-stretch ${searching && !matched ? 'opacity-30' : ''}`}>
                    <button type="button" draggable={dragOk} onDragStart={drag(ids)} onClick={() => setOpen(o => (o === k ? null : k))}
                      className={`planner-flag po-pill text-left ${grey ? 'po-closed' : expired ? 'po-expired' : fillClass(shipped, ordered)} ${dragOk ? 'cursor-grab active:cursor-grabbing' : ''}`}
                      title={[`${grey ? 'CLOSED — not planned. ' : expired ? 'EXPIRED — the PO lapsed. ' : ''}${brand}: ${count} PO${count === 1 ? '' : 's'}, ${n(units)} units due ${fmtDayMonth(d)} — ${n(shipped)} shipped (${pct(shipped, ordered)}%).${dragOk ? ' Drag to another day to move the open ones; click to see each.' : ''}`,
                        ...list.flatMap(p => (p.members?.length ? p.members.map(m => memberLine(p, m)) : [`• ${poList(p)} · ${n(p.units)} · ${STATUS[p.status] ?? p.status}`])
                          .map(line => `${line}${p.movedFrom ? ` · moved by hand from ${fmtDayMonth(p.movedFrom)}` : ''}${p.expiry ? ` · expires ${fmtDayMonth(p.expiry)}` : ''}`))].join('\n')}>
                      {moved && <span aria-label="moved by hand">✋ </span>}{late && <span aria-label="past expiry">⏳ </span>}⚑ {brand} · {count} PO{count === 1 ? '' : 's'} · {n(units)}
                    </button>
                    {(open === k || matched) && (
                      <ul className="mt-1.5 flex flex-col gap-2 rounded-lg border border-line bg-surface px-2 py-2 text-[11px] leading-relaxed">
                        {list.length > 1 && <li><CopyPos poNumbers={[...new Set(list.flatMap(p => p.poNumbers))]} label={`Copy all ${new Set(list.flatMap(p => p.poNumbers)).size} PO numbers`} /></li>}
                        {list.map(p => (
                          <li key={p.draftId} draggable={canMove && movable(p)} onDragStart={drag([p.draftId])} className={`${canMove && movable(p) ? 'cursor-grab' : ''} ${hit(p) ? '-mx-1 rounded bg-warn-soft px-1 ring-2 ring-warn' : ''}`}
                            title={[...(p.members ?? []).map(m => memberLine(p, m)), canMove && movable(p) ? 'Drag this PO alone to another day' : ''].filter(Boolean).join('\n') || undefined}>
                            <span className={`planner-flag mr-1 !px-1.5 !py-0 ${p.status === 'expired' ? 'po-expired' : closedShort(p) ? 'po-closed' : fillClass(p.shipped ?? 0, orderedOf(p))}`}>{pct(p.shipped ?? 0, orderedOf(p))}%</span>
                            <span className={`font-mono ${closedShort(p) ? 'text-ink-faint line-through' : ''}`}>{poList(p)}</span><CopyPos poNumbers={p.poNumbers} /> · {n(p.units)} · <span className="text-ink-faint">{STATUS[p.status] ?? p.status}{p.closed ? [...new Set((p.members ?? []).map(m => m.closeNote).filter(Boolean))].map(x => ` · ${x}`).join('') : ''}</span>
                            {canClose && p.clientGstin && (movable(p) || p.closed) && (
                              <ClosePo closed={!!p.closed} onDone={closedDone}
                                pos={p.members?.length ? p.members.filter(m => m.closed === !!p.closed).map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin ?? p.clientGstin! }))
                                  : p.poNumbers.map(poNumber => ({ poNumber, clientGstin: p.clientGstin! }))} />
                            )}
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
