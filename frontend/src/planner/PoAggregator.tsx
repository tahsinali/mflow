import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { addDays, fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnPrimary, field } from './ui'
import ClosePo from './ClosePo'
import CopyPos from './CopyPos'
import PastExpiryPos from './PastExpiryPos'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand — move POs between ship days.
// A grid (Tahsin 2026-11-18): one row per channel, one column per ship day, every PO its own chip in its cell, coloured
// by how much of it has shipped (blue all, orange part — deeper = less, red none; grey closed, dark red expired), and a
// Total row: each day's units and kg ordered. Days scroll back and forward without end, opening with yesterday
// first (as the Dispatch tab). A batch (POs that came in together) shares one ship day: its chips sit together under a
// bracket and move together. Closed / completed / expired POs stay on their day and count in full; cancelled / duplicate
// POs stay on their day too, crossed out, and count nothing.
// A move sticks (✋), can be undone, and past a PO's expiry (⏳) is warned, not blocked.
interface AggMember { poNumber: string; clientGstin?: string; ordered: number; shipped: number; closed: boolean; closeNote?: string | null
  owed?: number; owedKg?: number; owedUnsized?: number; counted?: number; countedKg?: number; countedUnsized?: number; voided?: boolean }
interface AggPo { draftId: string; brand: string; clientGstin?: string; poNumbers: string[]; status: string; target: string; expiry: string | null; units: number; movedFrom: string | null
  shipped?: number; members?: AggMember[]; movable?: boolean; closed?: boolean }
type Pending = { ids: string[]; date: string; late: AggPo[] }
interface FoundPo { poNumber: string; brand: string; target: string | null; status: string; voided: boolean }

const n = (x: number) => x.toLocaleString('en-IN')
const kg = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
const poList = (p: AggPo) => p.poNumbers.join(', ') || '(no PO number)'
const STATUS: Record<string, string> = { buffering: 'Arriving', review: 'Open (in review)', created: 'Open (jobs created)', completed: 'Completed', expired: 'Expired' }
const movable = (p: AggPo) => p.movable ?? true
const pct = (shipped: number, ordered: number) => (ordered > 0 ? Math.round((shipped / ordered) * 100) : 0)
const dayIndex = (from: string, d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)
/** The colour class for the share shipped: full · part (3 shades of orange, deeper = less shipped) · none (red, the default). */
export function fillClass(shipped: number, ordered: number): string {
  if (ordered > 0 && shipped >= ordered) return 'po-full'
  if (shipped <= 0) return ''
  const f = shipped / ordered
  return f < 1 / 3 ? 'po-part-low' : f < 2 / 3 ? 'po-part-mid' : 'po-part-high'
}

// One PO (chip): its batch (run) and its own numbers. A run with no members (old backend) is one chip.
interface Chip { run: AggPo; m: AggMember; inBatch: number; first: boolean; last: boolean; dead: boolean }
const chipsOf = (p: AggPo): Chip[] => {
  const ms = p.members?.length ? p.members : p.poNumbers.map(poNumber => ({ poNumber, ordered: p.units, shipped: p.shipped ?? 0, closed: !!p.closed }))
  return ms.map((m, i) => ({ run: p, m, inBatch: ms.length, first: i === 0, last: i === ms.length - 1, dead: m.closed || p.status === 'completed' || p.status === 'expired' }))
}
const owedOf = (c: Chip) => (c.dead ? 0 : c.m.owed ?? Math.max(0, c.m.ordered - c.m.shipped))
// The Total row adds up what was ordered (Tahsin 2026-11-18) — every PO in full, completed / closed / expired too, it is
// incoming demand — except one closed as Client cancelled or Duplicate, which shows but counts nothing.
const countedOf = (c: Chip) => c.m.counted ?? (c.m.voided ? 0 : c.m.ordered)

// Rows (Tahsin 2026-11-18): one per channel group and city. Blinkit, Hyperpure and Zomato are one group (Zomato owns
// them); the city is the GSTIN's state (29 Karnataka = Bangalore, 36 Telangana = Hyderabad, 33 Tamil Nadu = Chennai).
const GROUP_OF: [RegExp, string][] = [[/^(blinkit|hyperpure|zomato)/i, 'Zomato · Blinkit, Hyperpure']]
const CITY_OF: Record<string, string> = { '29': 'Bangalore', '36': 'Hyderabad', '33': 'Chennai', '27': 'Mumbai', '07': 'Delhi' }
const CITY_WORDS = /\s+(bangalore|bengaluru|hyderabad|chennai|mumbai|delhi)$/i
const groupOf = (brand: string) => GROUP_OF.find(([re]) => re.test(brand))?.[1] ?? brand.replace(CITY_WORDS, '')
const cityOf = (gstin: string | undefined) => (gstin ? CITY_OF[gstin.slice(0, 2)] ?? `State ${gstin.slice(0, 2)}` : '')
const rowOf = (p: { brand: string; clientGstin?: string }) => { const c = cityOf(p.clientGstin); return c ? `${groupOf(p.brand)} — ${c}` : groupOf(p.brand) }

const CHAN_W = 170       // the pinned channel column
const COL_W = 168        // px per day: fixed, so adding days keeps the view put
const LEAD = 8           // days loaded before yesterday, so there is room to scroll back at once
const STEP = 7           // days added at an edge
const EDGE = COL_W * 2   // within this of an edge, add more

export default function PoAggregator({ today, onChanged }: { today: string; onChanged: () => void }) {
  // The days on screen: the aggregator's own window, not the page's week.
  const [range, setRange] = useState(() => ({ from: addDays(today, -1 - LEAD), days: 28 }))
  const [shown, setShown] = useState<{ from: string; days: number; pos: AggPo[] } | null>(null)
  const [canMove, setCanMove] = useState(false)
  const [canClose, setCanClose] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)          // `${draftId}|${poNumber}` of the opened chip
  const [over, setOver] = useState<string | null>(null)          // `${channel}|${date}` being dragged over
  const [pending, setPending] = useState<Pending | null>(null)   // a move waiting on the expiry warning
  const [done, setDone] = useState<{ text: string; undo: { draftId: string; date: string }[] } | null>(null)
  const [q, setQ] = useState('')
  const [found, setFound] = useState<FoundPo[] | null>(null)

  const scroller = useRef<HTMLDivElement>(null)
  const loading = useRef(false)
  const prevFrom = useRef<string | null>(null)
  const jumpTo = useRef<string | null>(addDays(today, -1))   // where the view goes once the days are in: yesterday first

  const load = useCallback(() => {
    const want = range
    apiGet<{ pos: AggPo[]; canMove: boolean; canClose?: boolean }>(`/po/aggregator?from=${want.from}&to=${addDays(want.from, want.days - 1)}`)
      .then(r => { setShown({ from: want.from, days: want.days, pos: r.pos }); setCanMove(r.canMove); setCanClose(!!r.canClose); setErr(null) },
        e => { setErr(errorText(e)); loading.current = false })
  }, [range])
  useEffect(() => { load() }, [load])

  // Endless days. Days added at the left push every day right: the view moves by the same, so it stays put.
  const onScroll = () => {
    const el = scroller.current
    if (!el || loading.current || !shown) return
    if (el.scrollLeft < EDGE) { loading.current = true; setRange(r => ({ from: addDays(r.from, -STEP), days: r.days + STEP })) }
    else if (el.scrollWidth - el.clientWidth - el.scrollLeft < EDGE) { loading.current = true; setRange(r => ({ ...r, days: r.days + STEP })) }
  }
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !shown) return
    const prev = prevFrom.current
    prevFrom.current = shown.from
    if (jumpTo.current) {
      const i = dayIndex(shown.from, jumpTo.current)
      if (i >= 0 && i < shown.days) { el.scrollLeft = i * COL_W; jumpTo.current = null }
    } else if (prev && prev !== shown.from) {
      el.scrollLeft += dayIndex(shown.from, prev) * COL_W
    }
    loading.current = false
  }, [shown])
  // Go to a day (Find PO): a fresh window around it, that day first in view.
  const goTo = (date: string) => { jumpTo.current = date; prevFrom.current = null; setRange({ from: addDays(date, -LEAD), days: 28 }) }

  // Find PO (Tahsin 2026-11-18): matching chips are marked, the rest fade; one on a day not loaded is listed with Go there.
  const needle = q.trim().toLowerCase()
  const hit = (po: string) => needle.length >= 3 && po.toLowerCase().includes(needle)
  useEffect(() => {
    if (needle.length < 3) { setFound(null); return }
    let live = true
    const t = setTimeout(() => { apiGet<FoundPo[]>(`/po/aggregator/find?q=${encodeURIComponent(needle)}`).then(r => { if (live) setFound(r) }, () => { if (live) setFound([]) }) }, 250)
    return () => { live = false; clearTimeout(t) }
  }, [needle])

  const send = async (moves: { draftId: string; date: string }[], text: string, undo: { draftId: string; date: string }[] | null) => {
    try {
      await apiPost('/po/aggregator/move', { moves })
      setDone(undo ? { text, undo } : null)
      setPending(null)
      load(); onChanged()
    } catch (e) { setErr(errorText(e)) }
  }
  const closedDone = (text: string) => { setDone({ text, undo: [] }); load(); onChanged() }
  const pos = shown?.pos ?? []
  const move = (ids: string[], date: string, force = false) => {
    const mine = pos.filter(p => ids.includes(p.draftId) && p.target !== date && movable(p))
    if (!mine.length) return
    const late = mine.filter(p => p.expiry && p.expiry < date)
    if (late.length && !force) { setPending({ ids, date, late }); return }
    const count = mine.reduce((a, p) => a + Math.max(1, p.poNumbers.length), 0)
    void send(mine.map(p => ({ draftId: p.draftId, date })), `Moved ${count} PO${count === 1 ? '' : 's'} to ${fmtDayMonth(date)}`,
      mine.map(p => ({ draftId: p.draftId, date: p.target })))
  }

  if (err && !shown) return <p className="text-xs text-bad">Could not load the PO aggregator: {err}</p>
  if (!shown) return <p className="text-xs text-ink-faint">Loading POs…</p>
  const days = Array.from({ length: shown.days }, (_, i) => addDays(shown.from, i))
  const shownTo = days[days.length - 1]
  const channels = [...new Set(pos.map(rowOf))].sort((a, b) => a.localeCompare(b))
  // A row holding more than one client (Blinkit + Hyperpure) names the client on each chip.
  const mixed = new Set(channels.filter(ch => new Set(pos.filter(p => rowOf(p) === ch).map(p => p.brand.replace(CITY_WORDS, ''))).size > 1))
  const chipsAt = (channel: string, d: string) => pos.filter(p => rowOf(p) === channel && p.target === d)
    .sort((a, b) => a.brand.localeCompare(b.brand) || a.draftId.localeCompare(b.draftId)).flatMap(chipsOf)
  const dayChips = (d: string) => pos.filter(p => p.target === d).flatMap(chipsOf)
  const drag = (ids: string[]) => (e: React.DragEvent) => { e.dataTransfer.setData('text/plain', ids.join(',')); e.dataTransfer.effectAllowed = 'move' }
  const searching = needle.length >= 3
  const hereCount = searching ? pos.flatMap(chipsOf).filter(c => hit(c.m.poNumber)).length : 0
  const dropOn = (cellKey: string, d: string) => canMove ? {
    onDragOver: (e: React.DragEvent) => { e.preventDefault(); setOver(cellKey) },
    onDragLeave: () => setOver(o => (o === cellKey ? null : o)),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setOver(null); const ids = e.dataTransfer.getData('text/plain').split(',').filter(Boolean); if (ids.length) move(ids, d) },
  } : {}
  const dayTone = (d: string) => (d === today ? 'bg-warn-soft/40' : '')

  return (
    <details open className="rounded-2xl border border-line bg-surface px-4 py-4 text-sm">
      <summary className="cursor-pointer"><b>PO aggregator</b>
        <span className="ml-2 text-ink-soft">{canMove ? 'drag a PO to another day to move its ship day' : 'POs by ship day'}</span></summary>
      <p className="mt-2 text-xs leading-relaxed text-ink-faint">
        One row per channel and city (Blinkit, Hyperpure and Zomato together), one column per ship day, every PO its own chip showing what is left to ship; the Total row is everything ordered for that day.
        Scroll sideways for earlier or later days. POs that came in as one batch share a ship day: their chips sit together under a bracket and move together.
        <span className="ml-1">✋ = ship day moved by hand · ⏳ = past its expiry date. Click a PO for its details.</span>
      </p>
      <PastExpiryPos today={today} canClose={canClose} onClosed={closedDone} />
      <p className="mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1.5 text-xs leading-relaxed text-ink-faint">Shipped:
        <span className="planner-flag po-full">all</span><span className="planner-flag po-part-high">⅔ +</span><span className="planner-flag po-part-mid">⅓–⅔</span>
        <span className="planner-flag po-part-low">under ⅓</span><span className="planner-flag">none</span><span className="planner-flag po-closed">closed</span><span className="planner-flag po-expired">expired</span>
        <span>· every PO counts in the totals except one closed as Client cancelled or Duplicate (crossed out).</span>
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find PO number…" aria-label="Find PO number" className={`${field} w-56`} />
        {q && <button type="button" className="font-bold text-accent-ink underline" onClick={() => setQ('')}>Clear</button>}
        {needle.length > 0 && needle.length < 3 && <span className="text-ink-faint">Type at least 3 characters.</span>}
        {searching && (() => {
          const elsewhere = (found ?? []).filter(f => !f.target || f.target < shown.from || f.target > shownTo)
          if (found === null) return <span className="text-ink-faint">Searching…</span>
          if (!hereCount && !found.length) return <span className="text-ink-soft">No PO matches “{q.trim()}”.</span>
          return (<>
            {hereCount > 0 && <span className="font-bold text-ink-soft">{hereCount} in the days loaded, marked below.</span>}
            {elsewhere.length > 0 && (
              <ul className="basis-full flex flex-col gap-1">
                {elsewhere.map(f => (
                  <li key={`${f.poNumber}|${f.brand}`} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold">{f.poNumber}</span><span className="text-ink-soft">{f.brand}</span>
                    {f.voided
                      ? <span className="flex flex-wrap items-center gap-2 text-ink-faint">closed as cancelled / duplicate — not counted{f.target && <> · was {fmtDayMonth(f.target)} <button type="button" className={btn} onClick={() => goTo(f.target!)}>Go there</button></>}</span>
                      : f.target
                        ? <><span className="text-ink-soft">ships {fmtDayMonth(f.target)} · {STATUS[f.status] ?? f.status}</span>
                            <button type="button" className={btn} onClick={() => goTo(f.target!)}>Go there</button></>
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

      <div ref={scroller} onScroll={onScroll} className="mt-4 overflow-x-auto rounded-xl border border-line bg-surface-solid">
        <table className="table-fixed border-separate border-spacing-0 text-[11px]" style={{ width: CHAN_W + shown.days * COL_W }}>
          <colgroup><col style={{ width: CHAN_W }} />{days.map(d => <col key={d} style={{ width: COL_W }} />)}</colgroup>
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-20 border-b border-r border-line bg-surface-solid px-2 py-1.5 text-left font-bold text-ink-soft">Channel</th>
              {days.map(d => (
                <th key={d} scope="col" className={`border-b border-r border-line px-2 py-1.5 text-left font-bold uppercase tracking-wide ${d === today ? 'bg-warn-soft/60 text-ink' : 'text-ink-faint'}`}>
                  {fmtDayMonth(d)}{d === today ? ' · today' : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {channels.map(ch => (
              <tr key={ch}>
                <th scope="row" className="sticky left-0 z-10 border-b border-r border-line bg-surface-solid px-2 py-1.5 text-left align-top font-bold text-ink">{ch}</th>
                {days.map(d => {
                  const cellKey = `${ch}|${d}`
                  const chips = chipsAt(ch, d)
                  return (
                    <td key={d} {...dropOn(cellKey, d)} className={`border-b border-r border-line-soft p-1 align-top ${over === cellKey ? 'bg-accent-soft' : dayTone(d)}`}>
                      <div className="flex flex-col gap-1">
                        {chips.map(c => {
                          const k = `${c.run.draftId}|${c.m.poNumber}`
                          const canDrag = canMove && movable(c.run)
                          const tone = c.run.status === 'expired' ? 'po-expired' : c.dead ? 'po-closed' : fillClass(c.m.shipped, c.m.ordered)
                          const batch = c.inBatch > 1
                          return (
                            <div key={k} className={`${searching && !hit(c.m.poNumber) ? 'opacity-25' : ''} ${batch ? `border-l-2 border-ink-soft pl-1 ${c.first ? '' : '-mt-0.5'}` : ''}`}>
                              <button type="button" draggable={canDrag} onDragStart={drag([c.run.draftId])} onClick={() => setOpen(o => (o === k ? null : k))}
                                title={`${c.m.poNumber} · ${c.run.brand} · ${n(c.m.shipped)} of ${n(c.m.ordered)} shipped (${pct(c.m.shipped, c.m.ordered)}%) · ${c.m.closed ? `Closed${c.m.closeNote ? ` — ${c.m.closeNote}` : ''}` : STATUS[c.run.status] ?? c.run.status}${batch ? `\nIn a batch of ${c.inBatch} POs: they move together.` : ''}${canDrag ? '\nDrag to another day to move its ship day.' : ''}`}
                                className={`planner-flag !m-0 !block w-full !rounded-md !px-1.5 !py-1 text-left !normal-case !tracking-normal ${tone} ${hit(c.m.poNumber) ? 'ring-2 ring-warn ring-offset-1' : ''} ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''}`}>
                                {mixed.has(ch) && <span className="block text-[10px] font-bold uppercase opacity-80">{c.run.brand.replace(CITY_WORDS, '')}</span>}
                                <span className="flex items-center gap-1">
                                  <span className={`break-all font-mono ${c.m.voided ? 'line-through' : ''}`}>{c.m.poNumber}</span>
                                  {c.run.movedFrom && <span aria-label="moved by hand">✋</span>}
                                  {movable(c.run) && c.run.expiry && c.run.expiry < d && <span aria-label="past expiry">⏳</span>}
                                </span>
                                <span className="block font-semibold opacity-90 tabular-nums">
                                  {c.m.voided ? `Cancelled · ${n(c.m.ordered)} not counted` : c.dead ? `${n(c.m.shipped)} of ${n(c.m.ordered)} shipped` : `${n(owedOf(c))} to ship${c.m.owedKg ? ` · ${kg(c.m.owedKg)}` : ''}`}
                                </span>
                              </button>
                              {open === k && (
                                <div className="mt-0.5 flex flex-col gap-1 rounded-md border border-line bg-surface px-2 py-1.5 leading-relaxed text-ink">
                                  <span>{pct(c.m.shipped, c.m.ordered)}% shipped · {n(c.m.shipped)} of {n(c.m.ordered)} · {c.m.closed ? `Closed${c.m.closeNote ? ` — ${c.m.closeNote}` : ''}` : STATUS[c.run.status] ?? c.run.status}</span>
                                  {c.run.movedFrom && <span className="text-ink-faint">✋ was {fmtDayMonth(c.run.movedFrom)}</span>}
                                  {c.run.expiry && <span className={c.run.expiry < d ? 'text-warn' : 'text-ink-faint'}>expires {fmtDayMonth(c.run.expiry)}</span>}
                                  {batch && <span className="text-ink-faint">Batch: {poList(c.run)}</span>}
                                  <span className="flex flex-wrap items-center gap-2">
                                    <CopyPos poNumbers={[c.m.poNumber]} />
                                    {canClose && c.run.clientGstin && (movable(c.run) || c.m.closed) && (
                                      <ClosePo closed={!!c.m.closed} onDone={closedDone} pos={[{ poNumber: c.m.poNumber, clientGstin: c.m.clientGstin ?? c.run.clientGstin! }]} />
                                    )}
                                  </span>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </td>
                  )
                })}
              </tr>
            ))}
            {!channels.length && <tr><td colSpan={1 + days.length} className="px-3 py-6 text-center text-ink-soft">No POs due in these days.</td></tr>}
          </tbody>
          <tfoot>
            <tr className="font-bold">
              <th scope="row" className="sticky left-0 z-10 border-r border-t-2 border-line bg-surface-alt px-2 py-1.5 text-left text-ink" title="Everything ordered for each day, shipped or not — except POs closed as Client cancelled or Duplicate">Total ordered</th>
              {days.map(d => {
                const cs = dayChips(d)
                const units = cs.reduce((a, c) => a + countedOf(c), 0)
                const kgs = cs.reduce((a, c) => a + (c.m.countedKg ?? 0), 0)
                const unsized = cs.reduce((a, c) => a + (c.m.countedUnsized ?? 0), 0)
                const live = cs.length
                return (
                  <td key={d} className={`border-r border-t-2 border-line bg-surface-alt px-2 py-1.5 align-top tabular-nums text-ink ${d === today ? 'bg-warn-soft/60' : ''}`}
                    title={unsized ? `${n(unsized)} units have no pack size, so they are not in the kg` : undefined}>
                    {live ? <>{n(units)} units<span className="block">{kg(kgs)}{unsized ? ` + ${n(unsized)} unsized` : ''}</span>
                      <span className="block font-normal text-ink-faint">{live} PO{live === 1 ? '' : 's'}</span></> : <span className="font-normal text-ink-faint">—</span>}
                  </td>
                )
              })}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">{fmtDayMonth(shown.from)} – {fmtDayMonth(shownTo)} loaded · scroll to either end for more</p>
    </details>
  )
}
