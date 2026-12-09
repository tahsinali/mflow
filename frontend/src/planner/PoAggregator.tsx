import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { addDays, fmtDayMonth } from './dates'
import { errorText } from './view'
import { btn, btnGo, btnPrimary, field } from './ui'
import PoPopup from './PoPopup'
import PastExpiryPos from './PastExpiryPos'
import PackingList from './PackingList'
import { CITY_WORDS, channelGroupOf, groupOf as clientOf } from './channelGroup'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand — move POs between ship days.
// A grid (Tahsin 2026-11-18): one row per channel, one column per ship day, every PO its own chip in its cell, coloured
// by how much of it has shipped (blue all, orange part — deeper = less, red none; grey closed, dark red expired), and a
// Total row: each day's units and kg ordered. Days scroll back and forward without end, opening with yesterday
// first (as the Dispatch tab). A batch (POs that came in together) shares one ship day: its chips sit together under a
// bracket; since 2026-11-20 each moves on its own (a drag splits it out of the batch). Closed / completed / expired POs stay on their day and count in full; cancelled / duplicate
// POs stay on their day too, crossed out, and count nothing.
// A move sticks (✋), can be undone, and past a PO's expiry (⏳) is warned, not blocked.
interface AggMember { poNumber: string; clientGstin?: string; ordered: number; shipped: number; closed: boolean; closeNote?: string | null
  owed?: number; owedKg?: number; owedUnsized?: number; counted?: number; countedKg?: number; countedUnsized?: number; voided?: boolean
  place?: string | null }
interface AggPo { draftId: string; brand: string; clientGstin?: string; poNumbers: string[]; status: string; target: string; expiry: string | null; units: number; movedFrom: string | null
  shipped?: number; members?: AggMember[]; movable?: boolean; closed?: boolean }
type Pending = { ids: string[]; date: string; late: { po: string; expiry: string }[] }
type Move = { draftId: string; date: string; poNumber?: string; clientGstin?: string }
interface FoundPo { poNumber: string; brand: string; target: string | null; status: string; voided: boolean }

const n = (x: number) => x.toLocaleString('en-IN')
const kg = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`
const STATUS: Record<string, string> = { buffering: 'Arriving', review: 'Open (in review)', created: 'Open (jobs created)', completed: 'Completed', expired: 'Expired' }
const movable = (p: AggPo) => p.movable ?? true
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
const rowOf = channelGroupOf

const CHAN_W = 170       // the pinned channel column
const COL_W = 220        // px per day: fixed, so adding days keeps the view put (wider 2026-11-20: room for the PO number)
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
  // Ticked POs to dispatch together (Tahsin 2026-11-20): `${draftId}|${poNumber}` keys. One client at a time — the ship
  // screen takes one client's POs.
  const [picked, setPicked] = useState<string[]>([])
  const [packing, setPacking] = useState(false)          // the packing list for the ticked POs is open
  // Select open POs (Shobhit 2026-12-10): tick every PO with something left to ship on a day or days, for all clients or
  // the ones chosen — one packing list across clients. `bulk`: the ticks came from it, so the sheet opens on still to ship.
  const [selDays, setSelDays] = useState<'today' | 'tomorrow' | 'dates'>('tomorrow')
  const [selFrom, setSelFrom] = useState(() => addDays(today, 1))
  const [selTo, setSelTo] = useState(() => addDays(today, 1))
  const [selClients, setSelClients] = useState<string[]>([])   // none = every client
  const [selWant, setSelWant] = useState<{ from: string; to: string; clients: string[] } | null>(null)   // waiting on days to load
  const [bulk, setBulk] = useState(false)
  const [over, setOver] = useState<string | null>(null)          // `${channel}|${date}` being dragged over
  const [pending, setPending] = useState<Pending | null>(null)   // a move waiting on the expiry warning
  const [done, setDone] = useState<{ text: string; undo: Move[] } | null>(null)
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
  // Select open POs over days not loaded yet: once they are in, tick them (applySel is set each render, below).
  const applySel = useRef<(() => void) | null>(null)
  useEffect(() => { if (selWant && shown) applySel.current?.() }, [selWant, shown])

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

  const send = async (moves: Move[], text: string, undo: Move[] | null) => {
    try {
      const r = await apiPost<{ split?: { poNumber: string; draftId: string }[] }>('/po/aggregator/move', { moves })
      // A PO split out of an old batch now has its own Sales Order: Undo moves that one, not the batch it left.
      const newId = new Map((r?.split ?? []).map(x => [x.poNumber, x.draftId]))
      setDone(undo ? { text, undo: undo.map(u => ({ draftId: (u.poNumber && newId.get(u.poNumber)) || u.draftId, date: u.date })) } : null)
      setPending(null)
      load(); onChanged()
    } catch (e) { setErr(errorText(e)) }
  }
  const closedDone = (text: string) => { setDone({ text, undo: [] }); load(); onChanged() }
  const pos = shown?.pos ?? []
  // Each PO moves on its own (Tahsin 2026-11-20): a drag carries one chip (`draftId|poNumber`); one in an old batch is
  // split out of it by the server.
  const move = (ids: string[], date: string, force = false) => {
    const mine = pos.flatMap(chipsOf).filter(c => ids.includes(`${c.run.draftId}|${c.m.poNumber}`) && c.run.target !== date && movable(c.run))
    if (!mine.length) return
    const late = mine.filter(c => c.run.expiry && c.run.expiry < date).map(c => ({ po: c.m.poNumber, expiry: c.run.expiry! }))
    if (late.length && !force) { setPending({ ids, date, late }); return }
    const gst = (c: Chip) => c.m.clientGstin ?? c.run.clientGstin ?? ''
    void send(mine.map(c => ({ draftId: c.run.draftId, date, poNumber: c.m.poNumber, clientGstin: gst(c) })), `Moved ${mine.length} PO${mine.length === 1 ? '' : 's'} to ${fmtDayMonth(date)}`,
      mine.map(c => ({ draftId: c.run.draftId, date: c.run.target, poNumber: c.m.poNumber })))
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
  // A PO can be ticked for dispatch when someone who may dispatch is looking and it has something left to ship:
  // not cancelled, closed, expired, still arriving, fully shipped, or every line Will not ship (owed counts none of those).
  const gstOf = (c: Chip) => c.m.clientGstin ?? c.run.clientGstin ?? ''
  const keyOf = (c: Chip) => `${c.run.draftId}|${c.m.poNumber}`
  const shippable = (c: Chip) => canClose && !c.m.voided && !c.dead && c.run.status !== 'buffering' && owedOf(c) > 0 && !!gstOf(c)
  // Packable is wider (2026-12-02): a PO already invoiced in full can still be ticked for the packing list — the invoice
  // is often raised before the packing. It never reaches Dispatch, so nothing is invoiced twice.
  const packable = (c: Chip) => shippable(c) || (canClose && !c.m.voided && c.run.status !== 'buffering' && c.m.shipped > 0 && !!gstOf(c))
  const allChips = pos.flatMap(chipsOf)
  const pickedChips = allChips.filter(c => picked.includes(keyOf(c)) && packable(c))   // a reload can drop one
  const shipChips = pickedChips.filter(shippable)
  // Ticks can mix any clients (Shobhit 2026-12-10): the packing list clubs them, naming the client on each row. Dispatch
  // still goes one GSTIN at a time (oneClient below).
  const pickedGst = shipChips[0] ? gstOf(shipChips[0]) : null
  const oneClient = shipChips.every(c => gstOf(c) === pickedGst)
  const togglePick = (c: Chip) => setPicked(p => (p.includes(keyOf(c)) ? p.filter(x => x !== keyOf(c)) : [...p, keyOf(c)]))
  const clearPicks = () => { setPicked([]); setBulk(false) }
  const clientNames = [...new Set(allChips.map(c => clientOf(c.run.brand)))].sort((a, b) => a.localeCompare(b))
  const selRange = selDays === 'today' ? { from: today, to: today } : selDays === 'tomorrow' ? { from: addDays(today, 1), to: addDays(today, 1) }
    : selFrom <= selTo ? { from: selFrom, to: selTo } : { from: selTo, to: selFrom }
  // Open = something left to ship (shippable: not closed, expired, cancelled, arriving or fully shipped).
  const openIn = (r: { from: string; to: string; clients: string[] }) => allChips.filter(c => c.run.target >= r.from && c.run.target <= r.to
    && (!r.clients.length || r.clients.includes(clientOf(c.run.brand))) && shippable(c))
  const selectOpen = () => {
    const want = { ...selRange, clients: selClients }
    // Days outside what is loaded: load them first, then tick (the effect below).
    if (want.from < shown.from || want.to > shownTo) {
      const from = want.from < shown.from ? want.from : shown.from
      const to = want.to > shownTo ? want.to : shownTo
      setSelWant(want)
      setRange({ from, days: dayIndex(from, to) + 1 })
      return
    }
    setPicked(openIn(want).map(keyOf)); setBulk(true)
  }
  applySel.current = () => {
    if (!selWant || selWant.from < shown.from || selWant.to > shownTo) return
    setPicked(openIn(selWant).map(keyOf)); setBulk(true); setSelWant(null)
  }
  const picksUnits = pickedChips.reduce((a, c) => a + owedOf(c), 0)
  const picksClients = new Set(pickedChips.map(c => c.run.brand)).size
  const shipUrl = shipChips.length
    ? `/sales-order-dispatcher/dispatch?po=${encodeURIComponent([...shipChips].sort((a, b) => a.run.target.localeCompare(b.run.target) || a.m.poNumber.localeCompare(b.m.poNumber)).map(c => c.m.poNumber).join(','))}&gstin=${encodeURIComponent(pickedGst ?? '')}`
    : ''

  return (
    <details open className="rounded-2xl border border-line bg-surface px-4 py-4 text-sm">
      <summary className="cursor-pointer"><b>PO aggregator</b>
        <span className="ml-2 text-ink-soft">{canMove ? 'drag a PO to another day to move its ship day' : 'POs by ship day'}</span></summary>
      <p className="mt-2 text-xs leading-relaxed text-ink-faint">
        One row per channel and city (Blinkit, Hyperpure and Zomato together), one column per ship day, every PO its own chip showing what is left to ship; the Total row is everything ordered for that day.
        Scroll sideways for earlier or later days. Each PO moves on its own.
        <span className="ml-1">✋ = ship day moved by hand · ⏳ = past its expiry date. Click a PO for its details; tick POs of one client to dispatch them together, or of any clients for one packing list.</span>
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

      {/* Select open POs (Shobhit 2026-12-10): one packing list for many POs, across clients and days. */}
      {canClose && <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-solid px-3 py-2 text-xs">
        <b className="text-ink">Select open POs</b>
        <span className="text-ink-soft">ship day</span>
        {(['today', 'tomorrow', 'dates'] as const).map(v => (
          <button key={v} type="button" aria-pressed={selDays === v} onClick={() => setSelDays(v)}
            className={`rounded-full border px-2 py-0.5 ${selDays === v ? 'border-accent bg-accent-soft font-bold text-accent-ink' : 'border-line text-ink-soft'}`}>
            {v === 'today' ? 'Today' : v === 'tomorrow' ? 'Tomorrow' : 'Dates…'}
          </button>
        ))}
        {selDays === 'dates' && (<>
          <input type="date" value={selFrom} onChange={e => { setSelFrom(e.target.value); if (e.target.value > selTo) setSelTo(e.target.value) }} aria-label="From ship day" className={field} />
          <span className="text-ink-soft">to</span>
          <input type="date" value={selTo} min={selFrom} onChange={e => setSelTo(e.target.value)} aria-label="To ship day" className={field} />
        </>)}
        <span className="ml-2 text-ink-soft">clients</span>
        <button type="button" aria-pressed={!selClients.length} onClick={() => setSelClients([])}
          className={`rounded-full border px-2 py-0.5 ${!selClients.length ? 'border-accent bg-accent-soft font-bold text-accent-ink' : 'border-line text-ink-soft'}`}>All</button>
        {clientNames.map(name => {
          const on = selClients.includes(name)
          return (
            <button key={name} type="button" aria-pressed={on} onClick={() => setSelClients(cs => (on ? cs.filter(x => x !== name) : [...cs, name]))}
              className={`rounded-full border px-2 py-0.5 ${on ? 'border-accent bg-accent-soft font-bold text-accent-ink' : 'border-line text-ink-soft'}`}>{name}</button>
          )
        })}
        {(() => {
          const covered = selRange.from >= shown.from && selRange.to <= shownTo
          const count = covered ? openIn({ ...selRange, clients: selClients }).length : null
          return (
            <button type="button" className={btnPrimary} disabled={count === 0 || !!selWant} onClick={selectOpen}
              title="Ticks every PO with something left to ship on these days for these clients — closed, expired, cancelled and fully shipped POs are left out">
              {selWant ? 'Loading days…' : count === null ? 'Select' : `Select ${count} PO${count === 1 ? '' : 's'}`}
            </button>
          )
        })()}
        {pickedChips.length > 0 && (
          <span className="flex basis-full flex-wrap items-center gap-2 border-t border-line-soft pt-2">
            <b>{pickedChips.length} PO{pickedChips.length === 1 ? '' : 's'} ticked</b>
            <span className="text-ink-soft">· {picksClients} client{picksClients === 1 ? '' : 's'} · {n(picksUnits)} units to ship</span>
            <button type="button" className={btn} onClick={() => setPacking(true)}>Packing list</button>
            {shipChips.length > 0 && oneClient && (
              <Link to={shipUrl} className={btnGo}>Dispatch{shipChips.length > 1 ? ` ${shipChips.length} POs` : ''} →</Link>
            )}
            {shipChips.length > 0 && !oneClient && <span className="text-ink-faint">Dispatch is one client at a time</span>}
            <button type="button" className="text-ink-soft underline" onClick={clearPicks}>Clear</button>
          </span>
        )}
      </div>}

      {pending && (
        <div role="alert" className="mt-2 rounded-xl border border-warn bg-warn-soft px-3 py-2 text-xs text-warn">
          <b>{pending.late.length} PO{pending.late.length === 1 ? '' : 's'} expire{pending.late.length === 1 ? 's' : ''} before {fmtDayMonth(pending.date)}:</b>{' '}
          {pending.late.map(p => `${p.po} (expires ${fmtDayMonth(p.expiry)})`).join('; ')}. Move anyway if the client is extending {pending.late.length === 1 ? 'it' : 'them'}.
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

      <div ref={scroller} onScroll={onScroll} className="grid-scroll mt-4 overflow-x-auto rounded-xl border border-line bg-surface-solid">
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
                    <td key={d} {...dropOn(cellKey, d)} className={`border-b border-r border-line-soft p-1.5 align-top ${over === cellKey ? 'bg-accent-soft' : dayTone(d)}`}>
                      <div className="flex flex-col gap-1.5">
                        {/* Dispatch, at the top of every cell holding a ticked PO: all the ticked POs go to one ship screen. */}
                        {chips.some(c => picked.includes(keyOf(c)) && packable(c)) && (
                          <span className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-soft pb-2">
                            {!shipChips.length ? (
                              <span className="text-[11px] text-ink-soft" title="Every ticked PO is already invoiced in full">Already invoiced: packing list only</span>
                            ) : oneClient ? (
                              <Link to={shipUrl} className={btnGo} title={`Open the ship screen for ${shipChips.map(c => c.m.poNumber).join(', ')}${shipChips.length < pickedChips.length ? ' (POs already invoiced in full are left out)' : ''}`}>
                                Dispatch{shipChips.length > 1 ? ` ${shipChips.length} POs` : ''} →
                              </Link>
                            ) : (
                              <span className="text-[11px] text-ink-soft" title="Dispatch is one client at a time: tick only one client's POs to dispatch">Mixed clients: packing list only</span>
                            )}
                            <button type="button" className={btn} title="A sheet for the packers: each SKU, its MRP and every ticked PO's invoiced plus still-to-ship units" onClick={() => setPacking(true)}>Packing list</button>
                            <button type="button" className="text-[11px] text-ink-soft underline" onClick={clearPicks}>Clear</button>
                          </span>
                        )}
                        {chips.map(c => {
                          const k = `${c.run.draftId}|${c.m.poNumber}`
                          const canDrag = canMove && movable(c.run)
                          const tone = c.run.status === 'expired' ? 'po-expired' : c.dead ? 'po-closed' : fillClass(c.m.shipped, c.m.ordered)
                          return (
                            <div key={k} className={searching && !hit(c.m.poNumber) ? 'opacity-25' : ''}>
                              {/* The tick sits inside the pill's bottom-right corner, beside the short "to ship" line (Tahsin 2026-11-20: beside it, it squeezed the pill
                                  and broke the PO number), so every pill keeps its full width and lines up. */}
                              <span className="relative block">
                              {packable(c) && (
                                <input type="checkbox" className="absolute bottom-1.5 right-1.5 z-[1] size-3.5 cursor-pointer accent-accent" checked={picked.includes(k)}
                                  aria-label={`Tick ${c.m.poNumber} to dispatch`} title={shippable(c) ? 'Tick to dispatch or pack, with any others ticked (dispatch is one client at a time; a packing list can mix clients)' : 'Already invoiced in full: tick for the packing list'}
                                  onChange={() => togglePick(c)} onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} />
                              )}
                              <button type="button" draggable={canDrag} onDragStart={drag([k])} onClick={() => setOpen(o => (o === k ? null : k))}
                                title={`${c.m.poNumber}: click for details${canDrag ? ', drag to move its ship day' : ''}`}
                                className={`planner-flag !m-0 !block w-full !rounded-md !px-1.5 !py-1 text-left !normal-case !tracking-normal ${tone} ${picked.includes(k) && packable(c) ? 'ring-2 ring-accent ring-offset-1' : hit(c.m.poNumber) ? 'ring-2 ring-warn ring-offset-1' : ''} ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''}`}>
                                {mixed.has(ch) && <span className="block text-[10px] font-bold uppercase opacity-80">{c.run.brand.replace(CITY_WORDS, '')}</span>}
                                <span className="flex items-center gap-1">
                                  <span className={`break-all font-mono ${c.m.voided ? 'line-through' : ''}`}>{c.m.poNumber}</span>
                                  {c.run.movedFrom && <span aria-label="moved by hand">✋</span>}
                                  {movable(c.run) && c.run.expiry && c.run.expiry < d && <span aria-label="past expiry">⏳</span>}
                                </span>
                                {c.m.place && <span className="block truncate text-[10px] font-semibold opacity-80" title={`Delivers to ${c.m.place}`}>📍 {c.m.place}</span>}
                                <span className="block font-semibold opacity-90 tabular-nums">
                                  {c.m.voided ? `Cancelled · ${n(c.m.ordered)} not counted` : c.dead ? `${n(c.m.shipped)} of ${n(c.m.ordered)} shipped` : `${n(owedOf(c))} to ship${c.m.owedKg ? ` · ${kg(c.m.owedKg)}` : ''}`}
                                </span>
                              </button>
                              </span>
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
              <th scope="row" className="sticky left-0 z-20 border-r border-t-2 border-line dsp-head-tot px-2 py-1.5 text-left text-ink" title="Everything ordered for each day, shipped or not — except POs closed as Client cancelled or Duplicate">Total ordered</th>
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
      {packing && pickedChips.length > 0 && (
        <PackingList today={today} owedOnly={bulk} onClose={() => setPacking(false)}
          picks={[...pickedChips].sort((a, b) => a.run.target.localeCompare(b.run.target) || a.m.poNumber.localeCompare(b.m.poNumber))
            .map(c => ({ draftId: c.run.draftId, poNumber: c.m.poNumber, clientGstin: gstOf(c), brand: c.run.brand, due: c.run.target }))} />
      )}
      <p className="mt-1 text-[11px] text-ink-faint">{fmtDayMonth(shown.from)} – {fmtDayMonth(shownTo)} loaded · scroll to either end for more</p>
      {(() => {
        const c = open ? pos.flatMap(chipsOf).find(x => `${x.run.draftId}|${x.m.poNumber}` === open) : null
        if (!c) return null
        return (
          <PoPopup today={today} onClose={() => setOpen(null)} onChanged={() => { load(); onChanged() }} onClosedDone={closedDone}
            po={{ draftId: c.run.draftId, poNumber: c.m.poNumber, clientGstin: c.m.clientGstin ?? c.run.clientGstin ?? '', brand: c.run.brand, due: c.run.target,
              statusText: c.m.closed ? `Closed${c.m.closeNote ? `: ${c.m.closeNote}` : ''}` : STATUS[c.run.status] ?? c.run.status,
              movedFrom: c.run.movedFrom, expiry: c.run.expiry, ordered: c.m.ordered, shipped: c.m.shipped,
              batch: c.inBatch > 1 ? c.run.poNumbers.filter(x => x !== c.m.poNumber) : [],
              canClose: canClose && !!(c.m.clientGstin ?? c.run.clientGstin) && (movable(c.run) || !!c.m.closed), closed: !!c.m.closed || c.dead,
              voided: !!c.m.voided, runStatus: c.run.status }} />
        )
      })()}
    </details>
  )
}
