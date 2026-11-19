import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { apiGet } from '../api/client'
import { addDays, fmtDayMonth } from './dates'
import { clientCode } from './PlanGrid'
import { usePersisted } from './persist'
import { sumOf, sumTyping } from './sum'
import { btn, field, withPack } from './ui'
import { dispatchRows, dispatchSummary, tagTone, type TagTone, scopedTotals, type Totals, nextSort, STATUS_OPTIONS, statusItem, type DispatchDay, type DispatchOrder, type DispatchOrderRow, type DispatchRow, type DueOrder, type SortDir, type SortKey } from './dispatchView'
import { uncoveredSkus, workSections, type WorkTarget } from './workView'
import type { PlannerResponse } from './types'

// Dispatch (Tahsin 2026-11-06): one row per product, one number per day, and everything about what is planned and what
// has gone in one view. Shipped comes from challans, so past days are locked. Filters use the list taken when clicked,
// so a row never vanishes or jumps while someone types in it.
const num = (n: number) => n.toLocaleString('en-IN')
const COLUMNS: [SortKey, string][] = [['ordered', 'Ordered'], ['planned', 'Planned'], ['shipped', 'Shipped'], ['stillToPlan', 'Still to plan'], ['stillToDeliver', 'Still to deliver'], ['pastDue', 'Past due']]
const LAST_TOTAL: SortKey = 'pastDue'
// Product and the totals stay put while the dates scroll under them, so each frozen column has a fixed width and offset.
const PRODUCT_W = 240, TOTAL_W = 66
const FROZEN_W = PRODUCT_W + COLUMNS.length * TOTAL_W
// Every column has a set width and the table is fixed-layout, so collapsing or expanding families (or filtering) never
// changes a column's width (Tahsin 2026-11-18).
const DAY_W = 116
const frozen = (i: number): React.CSSProperties => {   // -1 = Product, 0.. = the totals
  const w = i < 0 ? PRODUCT_W : TOTAL_W
  return { left: i < 0 ? 0 : PRODUCT_W + i * TOTAL_W, width: w, minWidth: w, maxWidth: w }
}
// Scrolling within this many pixels of either end loads STEP more days that way (the window slides; it stays 28 wide).
const EDGE_PX = 360, STEP = 7
const daysApart = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)
const SORT_HELP = 'Click: biggest first. Again: smallest first. Again: back to normal.'

const moveTo = (sku: string, dayIndex: number, dr: number, dc: number, rows: string[], dayCount: number) => {
  let r = rows.indexOf(sku) + dr, c = dayIndex + dc
  while (r >= 0 && r < rows.length && c >= 0 && c < dayCount) {
    const el = document.getElementById(`dsp-${rows[r]}-${c}`) as HTMLInputElement | null
    if (el && !el.disabled) { el.focus(); return }
    r += dr; c += dc
  }
}

type Pop = { order: DueOrder; product: string; x: number; y: number }

// Tag colours: the PO aggregator's shipped scale (planner.css .po-*), plus overdue red, closed grey and open purple.
const TAG_CLASS: Record<TagTone, string> = {
  sent: 'bg-[#2f6fdb] text-white', 'part-high': 'bg-[#f5a524] text-[#3b2300]', 'part-mid': 'bg-[#ea7a12] text-white', 'part-low': 'bg-[#c2410c] text-white',
  overdue: 'bg-bad text-white', closed: 'bg-surface-alt text-ink-soft line-through', open: 'bg-accent-soft text-accent-ink',
}

function DayCell({ row, day, index, dayCount, today, rowsRef, dimmed, onSave, onTag, onTagLeave }: {
  row: DispatchRow; day: DispatchDay; index: number; dayCount: number; today: string; rowsRef: { current: string[] }; dimmed: (o: DispatchOrder) => boolean
  onSave: (sku: string, date: string, units: number) => void
  onTag: (o: DueOrder, product: string, el: HTMLElement) => void; onTagLeave: () => void
}) {
  const value = day.planned ? String(day.planned) : ''
  const [text, setText] = useState(value)
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(value) }, [value])
  const commit = () => {
    const n = text.trim() === '' ? 0 : sumOf(text)
    if (n == null || n < 0) { setText(value); return }
    const units = Math.round(n)
    setText(units ? String(units) : '')
    if (units !== day.planned) onSave(row.ourSku, day.date, units)
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const m = ({ ArrowDown: [1, 0], Enter: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] } as Record<string, [number, number]>)[e.key]
    if (e.key === 'Escape') { setText(value); e.currentTarget.blur(); return }
    if (m) { e.preventDefault(); e.currentTarget.blur(); moveTo(row.ourSku, index, m[0], m[1], rowsRef.current, dayCount) }
  }
  const locked = day.locked || !row.canPlan
  const shipped = day.shipped
  const underPast = day.locked && day.planned > (shipped ?? 0)
  const shownText = locked ? (day.planned ? num(day.planned) : shipped != null ? '–' : '') : text
  const tone = shipped != null && shipped >= day.planned && day.planned > 0 ? 'text-good-ink' : underPast ? 'text-warn' : 'text-ink-soft'
  return (
    <td className={`border-b border-r border-line-soft px-1 py-0.5 align-middle ${day.date === today ? 'bg-accent-soft/40' : ''}`}>
      <div className="flex min-h-7 flex-wrap items-center justify-end gap-x-1 gap-y-0.5">
        {day.dues.map(o => (
          <button key={o.key} type="button" onMouseEnter={e => onTag(o, withPack(row.name, row.packSizeGrams), e.currentTarget)} onFocus={e => onTag(o, withPack(row.name, row.packSizeGrams), e.currentTarget)}
            onClick={e => onTag(o, withPack(row.name, row.packSizeGrams), e.currentTarget)} onMouseLeave={onTagLeave} onBlur={onTagLeave}
            className={`mr-auto rounded px-1 font-mono text-[10px] font-bold leading-4 ${dimmed(o) ? 'bg-surface-alt text-ink-soft' : TAG_CLASS[tagTone(o, today)]} ${!dimmed(o) && tagTone(o, today) === 'open' && o.short > 0 ? 'ring-2 ring-inset ring-bad' : ''}`}>
            {clientCode(o.channel)} {num(o.ordered)}
          </button>
        ))}
        <span className="flex items-center font-mono text-[13px] tabular-nums">
          {(shipped != null || underPast) && <span className={`font-bold ${tone}`}>{shipped != null ? num(shipped) : '–'}/</span>}
          <input id={`dsp-${row.ourSku}-${index}`} inputMode="numeric" disabled={locked} value={shownText}
            aria-label={`${withPack(row.name, row.packSizeGrams)}, ${fmtDayMonth(day.date)}, packs to dispatch`}
            title={locked ? (day.locked ? 'A past day: what shipped comes from challans' : 'This product has no SKU mapping yet') : 'Type packs. = takes the balance. 24+24= adds up.'}
            style={{ width: `${Math.max(shownText.length, 3) + 1.5}ch` }}
            className="rounded border-0 bg-transparent px-0.5 py-0.5 text-right font-mono text-[13px] font-semibold text-ink outline-none focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:font-normal disabled:text-ink-soft"
            onFocus={e => { focused.current = true; e.target.select() }}
            onChange={e => {
              const raw = e.target.value
              // A bare "=" takes the balance on top of what the cell holds.
              if (raw.trim() === '=') { setText(String(day.planned + row.stillToPlan)); return }
              setText(sumTyping(raw))
            }}
            onBlur={() => { focused.current = false; commit() }}
            onKeyDown={onKey} />
        </span>
      </div>
    </td>
  )
}

export function Menu({ label, active, wide, children }: { label: string; active: boolean; wide?: boolean; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', out); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', out); document.removeEventListener('keydown', esc) }
  }, [open])
  return (
    <div ref={box} className="relative">
      <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className={`${field} !py-1.5 font-bold ${active ? '!border-accent text-accent-ink' : ''}`}>{label} ▾</button>
      {open && <div className={`absolute left-0 z-40 mt-1 max-h-80 overflow-y-auto rounded-xl border border-line bg-surface-solid text-xs shadow-xl ${wide ? 'w-80' : 'w-56'}`}>{children(() => setOpen(false))}</div>}
    </div>
  )
}
const rowBtn = 'block w-full border-b border-line-soft px-3 py-2 text-left hover:bg-surface-alt'
const groupHead = 'border-b border-line-soft bg-surface-alt px-3 py-1 text-[10px] font-bold uppercase tracking-wide text-ink-soft'

// No date picker (Tahsin 2026-11-18): the page opens with yesterday as the first date in view and the dates scroll
// back and forward without end — near either edge the window slides by STEP days and the view stays where it was.
// Totals are every open PO, any date, and the whole plan from today on (`outside=1`): they never change with the scroll.
export default function DispatchSheet({ data: liveData, onSave, onOpenWork, onShift, onRefresh }: {
  data: PlannerResponse; onOpenWork: (product: string) => void
  onRefresh: () => Promise<unknown>
  onSave: (sku: string, date: string, units: number) => void
  onShift: (days: number) => Promise<unknown>
}) {
  const [orders, setOrders] = useState<{ start: string; rows: DispatchOrderRow[] } | null>(null)
  const [loadErr, setLoadErr] = useState(false)
  const ordersRef = useRef(orders)
  ordersRef.current = orders
  // Auto-refresh (Tahsin 2026-11-19): an open sheet went stale — a PO's date moved in the aggregator, or someone else's
  // plan, showed only after a reload. Every minute while the tab is visible, and on coming back to it, the plan and the
  // orders are read again. Not while a box is being typed in or the window is sliding; the scroll position is kept.
  const [tick, setTick] = useState(0)
  const refreshRef = useRef(onRefresh)
  refreshRef.current = onRefresh
  useEffect(() => {
    let last = Date.now()
    const go = () => {
      if (document.visibilityState !== 'visible' || shifting.current) return
      if (document.activeElement instanceof HTMLInputElement && document.activeElement.id.startsWith('dsp-')) return
      if (Date.now() - last < 15_000) return
      last = Date.now()
      setTick(t => t + 1)
      void refreshRef.current()
    }
    const id = setInterval(go, 60_000)
    const back = () => { if (document.visibilityState === 'visible') go() }
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', back); window.removeEventListener('focus', back) }
  }, [])
  useEffect(() => {
    let live = true
    const start = liveData.start
    // A failed background refresh keeps the table it has; only a window with nothing to show says it could not load.
    const background = ordersRef.current?.start === start
    if (!background) setLoadErr(false)
    apiGet<DispatchOrderRow[]>(`/planner/dispatch-orders?start=${start}&days=${liveData.dates.length}&outside=1`).then(r => { if (live) { setOrders({ start, rows: r }); setLoadErr(false) } }, () => { if (live && !background) setLoadErr(true) })
    return () => { live = false }
  }, [liveData.start, liveData.dates.length, tick])
  // While a slid window's orders are on their way, keep showing the last window that had both, so the table never
  // blanks out mid-scroll.
  const shown = useRef<PlannerResponse | null>(null)
  const ready = orders?.start === liveData.start
  if (ready) shown.current = liveData
  const data = ready ? liveData : shown.current ?? liveData

  const [workTargets, setWorkTargets] = useState<{ start: string; list: WorkTarget[] } | null>(null)
  useEffect(() => {
    let live = true
    apiGet<WorkTarget[]>(`/planner/targets?start=${liveData.start}`).then(r => { if (live) setWorkTargets({ start: liveData.start, list: r }) }, () => {})
    return () => { live = false }
  }, [liveData.start, tick])

  // Endless dates: slide the window, and when the new days land move the view by exactly the days added, from wherever
  // it is THEN — scrolling done while they loaded is kept (Tahsin 2026-11-18: remembering the spot at the start of the
  // load snapped the view back, so the range seemed to reset itself).
  const scroller = useRef<HTMLDivElement>(null)
  const shifting = useRef(false)
  const prevStart = useRef<string | null>(null)
  const shift = (n: number) => {
    if (!scroller.current || shifting.current) return
    shifting.current = true
    void onShift(n).then(r => { if (!r) shifting.current = false })
  }
  const onScroll = () => {
    const el = scroller.current
    if (!el || shifting.current) return
    if (el.scrollLeft < EDGE_PX) shift(-STEP)
    else if (el.scrollWidth - el.clientWidth - el.scrollLeft < EDGE_PX) shift(STEP)
  }
  const tableShown = !!orders && orders.start === data.start
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !tableShown) return
    const prev = prevStart.current
    prevStart.current = data.start
    if (prev && shifting.current) {
      // Every date moved by the days the start moved: keep the same dates in view.
      el.scrollLeft -= daysApart(prev, data.start) * DAY_W
    } else {
      const th = el.querySelector<HTMLElement>(`th[data-date="${addDays(data.today, -1)}"]`)   // a fresh window opens on yesterday
      if (th) el.scrollLeft = th.offsetLeft - FROZEN_W
    }
    shifting.current = false
  }, [data.start, tableShown]) // eslint-disable-line react-hooks/exhaustive-deps
  const [channels, setChannels] = usePersisted<string[]>('dsp-channels', [])
  // Kept across a reload (Tahsin 2026-11-19), like channel and product; the product lists are re-worked once orders load.
  const [status, setStatus] = usePersisted<{ key: string; ids: string[] } | null>('dsp-status', null)
  const [dayFilter, setDayFilter] = usePersisted<{ date: string; ids: string[] } | null>('dsp-day', null)
  const [product, setProduct] = usePersisted('dsp-product', '')
  const [poTicks, setPoTicks] = usePersisted<string[]>('dsp-po-ticks', [])
  const [poQuery, setPoQuery] = useState('')
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir; order: string[] } | null>(null)
  const [closed, setClosed] = usePersisted<string[]>('dsp-closed', [])
  const [pop, setPop] = useState<Pop | null>(null)
  const [copied, setCopied] = useState(false)
  const popTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const rows = useMemo(() => (orders?.start === data.start ? dispatchRows(data, orders.rows) : []), [data, orders])
  const allOrders = useMemo(() => rows.flatMap(r => r.orders.map(o => ({ ...o, sku: r.ourSku }))), [rows])
  const channelList = useMemo(() => {
    const m = new Map<string, { key: string; label: string; pos: Set<string>; skus: Set<string> }>()
    for (const o of allOrders) {
      const c = m.get(o.channelKey) ?? { key: o.channelKey, label: o.channel, pos: new Set(), skus: new Set() }
      o.poNumbers.forEach(p => c.pos.add(p)); c.skus.add(o.sku); m.set(o.channelKey, c)
    }
    return [...m.values()].sort((a, b) => a.label.localeCompare(b.label))
  }, [allOrders])
  const poList = useMemo(() => {
    const m = new Map<string, { po: string; date: string; channel: string; channelKey: string }>()
    for (const o of allOrders) for (const po of o.poNumbers) m.set(`${po}|${o.target}`, { po, date: o.target, channel: o.channel, channelKey: o.channelKey })
    return [...m.values()].sort((a, b) => a.date.localeCompare(b.date) || a.po.localeCompare(b.po))
  }, [allOrders])

  const tokens = product.toLowerCase().split(/\s+/).filter(Boolean)
  const hasChannel = channels.length > 0
  const tagDim = (o: DispatchOrder) => (hasChannel && !channels.includes(o.channelKey)) || (!!poTicks.length && !o.poNumbers.some(p => poTicks.includes(p)))
  // Dispatching on a day with a Channel or PO filter (Tahsin 2026-11-19): only products with a CHOSEN order due that day.
  // A day's plan is per product, not per client, so it cannot say which channel it is for — it does not count here.
  const dueChosenOn = (r: DispatchRow, date: string) => !!r.days.find(x => x.date === date)?.dues.some(o => !tagDim(o))
  const passes = (r: DispatchRow) =>
    tokens.every(t => withPack(r.name, r.packSizeGrams).toLowerCase().includes(t)) &&
    (!hasChannel || r.orders.some(o => channels.includes(o.channelKey))) &&
    (!poTicks.length || r.orders.some(o => o.poNumbers.some(p => poTicks.includes(p)))) &&
    (!status || status.ids.includes(r.ourSku)) &&
    (!dayFilter || (hasChannel || poTicks.length > 0 ? dueChosenOn(r, dayFilter.date) : dayFilter.ids.includes(r.ourSku)))
  const visible = rows.filter(passes)
  const filtered = hasChannel || !!poTicks.length || !!status || !!dayFilter || !!tokens.length

  const uncovered = useMemo(() => (orders?.start === data.start && workTargets?.start === data.start ? uncoveredSkus(workSections(data, rows, workTargets.list, 'plan')) : new Set<string>()), [data, orders, rows, workTargets])
  const orderScoped = hasChannel || poTicks.length > 0
  const summary = dispatchSummary(visible, o => !tagDim(o), orderScoped, data.today)
  // A channel or PO filter: every total column shows only the chosen orders' numbers.
  const tot = (r: DispatchRow): Totals => (orderScoped ? scopedTotals(r, o => !tagDim(o), data.today) : r)
  // Past due on hover (Tahsin 2026-11-18): each late order — packs, channel, PO, the day it was due — so it can be found.
  const pastDueHover = (r: DispatchRow) => {
    const late = r.orders.filter(o => o.target < data.today && o.owed > 0 && (!orderScoped || !tagDim(o))).sort((a, b) => a.target.localeCompare(b.target))
    if (!late.length) return 'Still owed on open orders due before today'
    const ago = (d: string) => Math.round((Date.parse(`${data.today}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 864e5)
    return ['Past due:', ...late.map(o => `${num(o.owed)} · ${o.channel} · PO ${o.poNumbers.join(', ')} · was due ${fmtDayMonth(o.target)} (${ago(o.target)} day${ago(o.target) === 1 ? '' : 's'} ago)`)].join('\n')
  }

  const famName = new Map(data.families.map(f => [f.id, f.name]))
  const famIndex = new Map(data.families.map((f, i) => [f.id, i]))
  const byId = new Map(rows.map(r => [r.ourSku, r]))
  const sections: { id: string; name: string; colour: number; rows: DispatchRow[] }[] = sort
    ? [{ id: '_sorted', name: `All products, ${sort.dir === 'desc' ? 'biggest' : 'smallest'} ${COLUMNS.find(c => c[0] === sort.key)![1]} first`, colour: -1,
        rows: sort.order.map(s => byId.get(s)).filter((r): r is DispatchRow => !!r && passes(r)) }]
    : [...data.families.map(f => f.id), null].map(id => ({
        id: id ?? '_none', name: id ? famName.get(id) ?? '' : 'No family', colour: id ? (famIndex.get(id) ?? 0) % 8 : -1,
        rows: visible.filter(r => r.familyId === id),
      })).filter(s => s.rows.length)
  const rowsRef = useRef<string[]>([])
  rowsRef.current = sections.flatMap(s => (closed.includes(s.id) ? [] : s.rows.map(r => r.ourSku)))

  const clickSort = (key: SortKey) => {
    const n = nextSort(sort && { key: sort.key, dir: sort.dir }, key)
    if (!n) { setSort(null); return }
    const sign = n.dir === 'desc' ? -1 : 1
    setSort({ ...n, order: [...rows].sort((a, b) => sign * (tot(a)[key] - tot(b)[key])).map(r => r.ourSku) })
  }
  const pickStatus = (key: string | null, close: () => void) => {
    const item = key ? statusItem(key) : null
    setStatus(item ? { key: item.key, ids: rows.filter(item.hit).map(r => r.ourSku) } : null)
    close()
  }
  // Dispatching on a day (Tahsin 2026-11-19): a product planned that day OR with a PO due that day — due-but-unplanned must show.
  const onDay = (r: DispatchRow, date: string) => { const d = r.days.find(x => x.date === date); return !!d && (d.planned > 0 || d.dues.length > 0) }
  const pickDay = (date: string | null, close: () => void) => {
    setDayFilter(date ? { date, ids: rows.filter(r => onDay(r, date)).map(r => r.ourSku) } : null)
    close()
  }
  // A kept Status or Dispatching-on choice: once the orders load, its products are worked out afresh from today's plan
  // and orders (the saved list may be stale); a day no longer on the sheet, or a status that no longer exists, is dropped.
  const reworked = useRef(false)
  useEffect(() => {
    if (reworked.current || !rows.length) return
    reworked.current = true
    if (status) { const item = statusItem(status.key); setStatus(item ? { key: item.key, ids: rows.filter(item.hit).map(r => r.ourSku) } : null) }
    if (dayFilter) setDayFilter(data.dates.includes(dayFilter.date) ? { date: dayFilter.date, ids: rows.filter(r => onDay(r, dayFilter.date)).map(r => r.ourSku) } : null)
  }, [rows]) // eslint-disable-line react-hooks/exhaustive-deps
  const clearAll = () => { setChannels([]); setStatus(null); setDayFilter(null); setProduct(''); setPoTicks([]); setPoQuery('') }

  const showPop = (order: DueOrder, productName: string, el: HTMLElement) => {
    clearTimeout(popTimer.current)
    const r = el.getBoundingClientRect()
    setCopied(false)
    setPop({ order, product: productName, x: Math.min(r.left, window.innerWidth - 300), y: r.bottom + 3 })
  }
  const hidePop = () => { clearTimeout(popTimer.current); popTimer.current = setTimeout(() => setPop(null), 250) }
  const copyPos = async () => {
    if (!pop) return
    try { await navigator.clipboard.writeText(pop.order.poNumbers.join('\n')); setCopied(true) } catch { /* the numbers can still be selected by hand */ }
  }
  // A scroll would leave the pop-up behind its tag.
  useEffect(() => { const off = () => setPop(null); window.addEventListener('scroll', off, true); return () => window.removeEventListener('scroll', off, true) }, [])

  // Headline counts follow the filters, like the table under them.
  const totalToPlan = summary.stillToPlan
  const totalToDeliver = summary.stillToDeliver
  const notStarted = visible.filter(r => { const t = tot(r); return t.stillToPlan > 0 && t.planned === 0 && t.shipped === 0 }).length
  const statusName = status ? statusItem(status.key)?.label ?? null : null
  const allClosed = sections.length > 0 && sections.every(s => closed.includes(s.id))
  const shownPos = poList.filter(p => (!hasChannel || channels.includes(p.channelKey)) && (!poQuery || p.po.toLowerCase().includes(poQuery.toLowerCase()) || p.channel.toLowerCase().includes(poQuery.toLowerCase())))
  const poDates = [...new Set(shownPos.map(p => p.date))]
  const productNames = [...new Set(rows.map(r => withPack(r.name, r.packSizeGrams)))]
  const productHits = productNames.filter(n => tokens.every(t => n.toLowerCase().includes(t)))
  const [productOpen, setProductOpen] = useState(false)

  if (loadErr) return <p className="text-sm text-bad">Could not load this week's orders.</p>
  if (!tableShown) return <p className="text-sm text-ink-faint">Loading orders…</p>

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <Menu label={hasChannel ? `Channel: ${channelList.filter(c => channels.includes(c.key)).map(c => c.label).join(', ')}` : 'Channel'} active={hasChannel}>
          {() => (<>
            {channelList.map(c => (
              <label key={c.key} className="flex cursor-pointer items-start gap-2 border-b border-line-soft px-3 py-2 hover:bg-surface-alt">
                <input type="checkbox" className="mt-0.5" checked={channels.includes(c.key)} onChange={e => setChannels(e.target.checked ? [...channels, c.key] : channels.filter(k => k !== c.key))} />
                <span><b>{c.label}</b><span className="block text-[11px] text-ink-soft">{c.pos.size} PO{c.pos.size === 1 ? '' : 's'} · {c.skus.size} product{c.skus.size === 1 ? '' : 's'}</span></span>
              </label>
            ))}
            {!channelList.length && <p className="px-3 py-2 text-ink-soft">No orders in these days.</p>}
          </>)}
        </Menu>
        <Menu label={statusName ? `Status: ${statusName}` : 'Status'} active={!!status}>
          {close => (<>
            <button type="button" className={`${rowBtn} font-bold`} onClick={() => pickStatus(null, close)}>{!status ? '✓ ' : ''}All products <span className="block text-[11px] font-normal text-ink-soft">{rows.length} products</span></button>
            {STATUS_OPTIONS.map(g => (
              <div key={g.group}>
                <div className={groupHead}>{g.group}</div>
                {g.items.map(i => (
                  <button key={i.key} type="button" className={`${rowBtn} font-bold`} onClick={() => pickStatus(i.key, close)}>
                    {status?.key === i.key ? '✓ ' : ''}{i.label}<span className="block text-[11px] font-normal text-ink-soft">{rows.filter(i.hit).length} products</span>
                  </button>
                ))}
              </div>
            ))}
          </>)}
        </Menu>
        <div className="relative">
          <input type="search" className={`${field} !py-1.5 w-52`} placeholder="Product: all" aria-label="Filter by product" value={product}
            onChange={e => { setProduct(e.target.value); setProductOpen(true) }} onFocus={() => setProductOpen(true)} onBlur={() => setTimeout(() => setProductOpen(false), 120)} />
          {productOpen && productHits.length > 0 && (
            <div className="absolute left-0 z-40 mt-1 max-h-72 w-72 overflow-y-auto rounded-xl border border-line bg-surface-solid text-xs shadow-xl">
              {productHits.map(n => <button key={n} type="button" className={`${rowBtn} font-bold`} onMouseDown={e => { e.preventDefault(); setProduct(n); setProductOpen(false) }}>{n}</button>)}
            </div>
          )}
        </div>
        <Menu label={poTicks.length ? `PO: ${poTicks.length === 1 ? poTicks[0] : `${poTicks.length} ticked`}` : 'PO'} active={!!poTicks.length} wide>
          {() => (<>
            <div className="sticky top-0 border-b border-line bg-surface-solid p-2">
              <input type="search" className={`${field} w-full`} placeholder="Search PO number or client" aria-label="Search POs" value={poQuery} onChange={e => setPoQuery(e.target.value)} />
            </div>
            {poDates.map(d => {
              const here = poList.filter(p => p.date === d)
              const ticked = here.filter(p => poTicks.includes(p.po)).length
              return (
                <div key={d}>
                  <label className={`${groupHead} flex cursor-pointer items-center gap-2 !text-[11px] !normal-case !tracking-normal`}>
                    <input type="checkbox" checked={ticked === here.length} onChange={() => {
                      const pos = here.map(p => p.po)
                      setPoTicks(ticked === here.length ? poTicks.filter(p => !pos.includes(p)) : [...new Set([...poTicks, ...pos])])
                    }} />
                    {fmtDayMonth(d)}{d === data.today ? ' · today' : ''} ({here.length}){ticked && ticked < here.length ? ` · ${ticked} ticked` : ''}
                  </label>
                  {shownPos.filter(p => p.date === d).map(p => (
                    <label key={p.po} className="flex cursor-pointer items-start gap-2 border-b border-line-soft py-1.5 pl-6 pr-3 hover:bg-surface-alt">
                      <input type="checkbox" className="mt-0.5" checked={poTicks.includes(p.po)} onChange={e => setPoTicks(e.target.checked ? [...poTicks, p.po] : poTicks.filter(x => x !== p.po))} />
                      <span><b className="font-mono">{p.po}</b><span className="block text-[11px] text-ink-soft">{p.channel}</span></span>
                    </label>
                  ))}
                </div>
              )
            })}
            {!poDates.length && <p className="px-3 py-2 text-ink-soft">No POs match.</p>}
          </>)}
        </Menu>
        <Menu label={dayFilter ? `Dispatching on: ${fmtDayMonth(dayFilter.date)}` : 'Dispatching on'} active={!!dayFilter}>
          {close => (<>
            <button type="button" className={`${rowBtn} font-bold`} onClick={() => pickDay(null, close)}>{!dayFilter ? '✓ ' : ''}All days</button>
            {data.dates.map(d => (
              <button key={d} type="button" className={`${rowBtn} font-bold`} onClick={() => pickDay(d, close)}>
                {dayFilter?.date === d ? '✓ ' : ''}{fmtDayMonth(d)}{d === data.today ? ' · today' : ''}
                <span className="block text-[11px] font-normal text-ink-soft">{rows.filter(r => (hasChannel || poTicks.length > 0 ? dueChosenOn(r, d) : onDay(r, d))).length} products</span>
              </button>
            ))}
          </>)}
        </Menu>
        <button type="button" className={btn} onClick={() => setClosed(allClosed ? [] : sections.map(s => s.id))}>{allClosed ? 'Expand all' : 'Collapse all'}</button>
      </div>

      <p className="text-xs font-bold text-ink-soft">
        {notStarted ? `${notStarted} product${notStarted === 1 ? '' : 's'} not started · ` : ''}
        {totalToPlan ? `${num(totalToPlan)} packs still to plan` : 'Everything is planned'} · {totalToDeliver ? `${num(totalToDeliver)} still to deliver` : 'everything shipped'}
      </p>

      {filtered && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <b>Showing {visible.length} of {rows.length} products</b>
          {[
            statusName && { label: statusName, off: () => setStatus(null) },
            tokens.length > 0 && { label: `Product: ${product}`, off: () => setProduct('') },
            hasChannel && { label: `Channel: ${channelList.filter(c => channels.includes(c.key)).map(c => c.label).join(', ')}`, off: () => setChannels([]) },
            poTicks.length > 0 && { label: poTicks.length === 1 ? `PO: ${poTicks[0]}` : `PO: ${poTicks.length} ticked`, off: () => setPoTicks([]) },
            dayFilter && { label: `Dispatching on: ${fmtDayMonth(dayFilter.date)}`, off: () => setDayFilter(null) },
          ].filter((x): x is { label: string; off: () => void } => !!x).map(f => (
            <button key={f.label} type="button" aria-label={`Remove filter ${f.label}`} onClick={f.off} className="rounded-md border border-accent bg-accent-soft px-2 py-1 font-bold text-accent-ink">{f.label} ×</button>
          ))}
          <button type="button" className={btn} onClick={clearAll}>Clear all</button>
          {(hasChannel || poTicks.length > 0) && <span className="basis-full text-[11px] text-ink-soft">Totals are for the chosen orders only. Plans are per product, so a product's plan is shared out to its orders earliest-due first; the date columns show the whole product. Tags show the chosen orders; other orders are grey.</span>}
        </div>
      )}

      <div ref={scroller} onScroll={onScroll} className="max-h-[calc(100vh-14rem)] overflow-auto rounded-xl border border-line bg-surface-solid">
        <table className="table-fixed border-separate border-spacing-0 text-[13px] tabular-nums" style={{ width: FROZEN_W + data.dates.length * DAY_W }}>
          <thead>
            <tr className="text-[11px] font-bold text-ink-soft">
              <th scope="col" style={frozen(-1)} className="sticky top-0 z-30 border-b border-r border-line dsp-head px-3 py-2 text-left">Product</th>
              {COLUMNS.map(([k, label], ci) => (
                <th key={k} scope="col" aria-sort={sort?.key === k ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'} style={frozen(ci)} className={`sticky top-0 z-30 border-b border-r border-line dsp-head-tot px-2 py-2 text-right ${k === LAST_TOTAL ? 'dsp-tot-end' : ''}`}>
                  <button type="button" title={SORT_HELP} className="font-bold hover:underline" onClick={() => clickSort(k)}>{label}{sort?.key === k ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''}</button>
                </th>
              ))}
              {data.dates.map(d => {
                // Follows the filters: only the rows showing, and of those only the chosen channels' and POs' orders.
                const due = visible.flatMap(r => r.orders).filter(o => o.target === d && !tagDim(o)).reduce((a, o) => a + o.ordered, 0)
                return (
                  <th key={d} scope="col" data-date={d} style={{ width: DAY_W }} className={`sticky top-0 z-20 border-b border-r border-line px-2 py-2 text-left ${d === data.today ? 'dsp-head-today text-accent-ink' : 'dsp-head'}`}>
                    {fmtDayMonth(d)}{d === data.today ? ' · today' : ''}
                    <span className="block text-[10px] font-semibold">{due ? `${num(due)} due` : 'nothing due'}</span>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {sections.map(s => {
              const isClosed = closed.includes(s.id)
              const sum = (f: (t: Totals) => number) => num(s.rows.reduce((a, r) => a + f(tot(r)), 0))
              const toneClass = s.colour >= 0 ? `dsp-fam dsp-fam-${s.colour}` : 'dsp-head'
              return (
                <FamilyRows key={s.id} toneClass={toneClass} name={s.name} isClosed={isClosed} sum={sum} dates={data.dates} rows={s.rows}
                  onToggle={() => setClosed(isClosed ? closed.filter(x => x !== s.id) : [...closed, s.id])}>
                  {!isClosed && s.rows.map(r => { const t = tot(r); return (
                    <tr key={r.ourSku}>
                      <th scope="row" style={frozen(-1)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid px-3 py-1 text-left font-semibold">
                        <span className="block truncate" title={r.canPlan ? withPack(r.name, r.packSizeGrams) : `${r.name}: no SKU mapping yet, so it can't be planned`}>{withPack(r.name, r.packSizeGrams)}</span>
                        {uncovered.has(r.ourSku) && r.planned > 0 && <button type="button" className="mt-0.5 block whitespace-nowrap rounded bg-warn-soft px-1 text-[10px] font-bold text-warn" title="Filling or a step doesn't cover this yet, or is too late. Open it on the Work tab." onClick={() => onOpenWork(withPack(r.name, r.packSizeGrams))}>work not covered</button>}
                      </th>
                      <td style={frozen(0)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">{num(t.ordered)}</td>
                      <td style={frozen(1)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">{num(t.planned)}</td>
                      <td style={frozen(2)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">{t.ordered > 0 && t.shipped >= t.ordered ? <span className="text-ink-faint">✓</span> : num(t.shipped)}</td>
                      <td style={frozen(3)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">
                        {t.stillToPlan > 0 && t.planned === 0 && t.shipped === 0 ? <span className="whitespace-nowrap font-bold text-bad">None yet</span> : t.stillToPlan ? <b className="text-warn">{num(t.stillToPlan)}</b> : <span className="text-ink-faint">✓</span>}
                      </td>
                      <td style={frozen(4)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">{t.stillToDeliver ? <b className="text-warn">{num(t.stillToDeliver)}</b> : <span className="text-ink-faint">✓</span>}</td>
                      <td style={frozen(5)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot dsp-tot-end px-2 text-right" title={pastDueHover(r)}>{t.pastDue ? <b className="text-bad">{num(t.pastDue)}</b> : <span className="text-ink-faint">–</span>}</td>
                      {r.days.map((d, i) => (
                        <DayCell key={d.date} row={r} day={d} index={i} dayCount={data.dates.length} today={data.today} rowsRef={rowsRef} dimmed={tagDim} onSave={onSave} onTag={showPop} onTagLeave={hidePop} />
                      ))}
                    </tr>
                  ) })}
                </FamilyRows>
              )
            })}
            {!sections.length && <tr><td colSpan={1 + COLUMNS.length + data.dates.length} className="px-3 py-6 text-center text-ink-soft">{rows.length ? 'No products match these filters.' : 'No orders or planned dispatches in these days.'}</td></tr>}
          </tbody>
          {visible.length > 0 && (
            <tfoot>
              <tr className="font-bold">
                <th scope="row" style={frozen(-1)} className="sticky bottom-0 z-30 border-r border-t border-line dsp-head px-3 py-1.5 text-left text-xs">
                  {filtered ? `Total for ${visible.length} product${visible.length === 1 ? '' : 's'} shown` : 'Total'}{summary.pctShipped != null ? ` · ${summary.pctShipped}% shipped` : ''}
                </th>
                {[summary.ordered, summary.planned, summary.shipped, summary.stillToPlan, summary.stillToDeliver, summary.pastDue].map((v, i) => (
                  <td key={i} style={frozen(i)} title={v == null ? 'Plans are per product, so they cannot be split by channel or PO' : undefined} className={`sticky bottom-0 z-30 border-r border-t border-line dsp-head-tot px-2 text-right ${i === COLUMNS.length - 1 ? 'dsp-tot-end' : ''}`}>{v == null ? '–' : num(v)}</td>
                ))}
                {data.dates.map((d, i) => {
                  const plan = visible.reduce((a, r) => a + r.days[i].planned, 0), went = visible.reduce((a, r) => a + (r.days[i].shipped ?? 0), 0)
                  return <td key={d} className="sticky bottom-0 z-10 border-r border-t border-line dsp-head px-2 text-right">{orderScoped ? '' : d <= data.today && (plan || went) ? `${num(went)} / ${num(plan)}` : plan ? num(plan) : ''}</td>
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-[11px] text-ink-soft print:hidden">Type packs on today or later; = takes the balance. Cells show shipped/planned; shipped comes from challans, and past days are locked. A tag is an order due that day: red means it isn't covered by then. Hover a tag for its PO numbers. Scroll sideways for earlier or later days — the totals never change with it: Ordered, Shipped and Still to deliver are every open PO, any date (a closed PO still shows its tag on its day but is not counted); Planned and Still to plan are the whole plan from today on; Past due is what open POs due before today still owe.</p>

      {pop && (
        <div role="tooltip" onMouseEnter={() => clearTimeout(popTimer.current)} onMouseLeave={hidePop}
          className="fixed z-50 w-72 select-text rounded-xl border border-line bg-surface-solid p-3 text-xs shadow-xl" style={{ left: Math.max(8, pop.x), top: pop.y }}>
          <b className="block text-sm">{pop.order.channel}</b>
          <span className="block text-ink-soft">{pop.product} · due {fmtDayMonth(pop.order.target)}</span>
          {pop.order.shippedOn && <span className="mt-1 block font-bold">Last shipped {fmtDayMonth(pop.order.shippedOn)}</span>}
          <span className="mt-1 block">{num(pop.order.ordered)} ordered · {num(pop.order.shipped)} shipped{pop.order.owed === 0 && pop.order.shipped < pop.order.ordered ? ' · PO closed' : ''}</span>
          <span className="mt-1.5 block font-mono font-bold">{pop.order.poNumbers.map(p => <span key={p} className="block">{p}</span>)}</span>
          {pop.order.short > 0 && <span className="mt-1 block font-bold text-bad">Short by {num(pop.order.short)}</span>}
          <button type="button" className={`${btn} mt-2`} onClick={() => void copyPos()}>{copied ? 'Copied' : pop.order.poNumbers.length > 1 ? 'Copy PO numbers' : 'Copy PO number'}</button>
        </div>
      )}
    </section>
  )
}

function FamilyRows({ toneClass, name, isClosed, sum, dates, rows, onToggle, children }: {
  toneClass: string; name: string; isClosed: boolean; sum: (f: (t: Totals) => number) => string; dates: string[]; rows: DispatchRow[]; onToggle: () => void; children: React.ReactNode
}) {
  return (
    <>
      <tr className={`font-bold ${toneClass}`}>
        <th scope="rowgroup" style={frozen(-1)} className={`sticky z-10 border-b border-r border-line px-2 py-1 text-left ${toneClass}`}>
          <button type="button" className="inline-flex items-center gap-1.5 font-bold" aria-expanded={!isClosed} onClick={onToggle}><span aria-hidden className="w-4 text-sm">{isClosed ? '▸' : '▾'}</span>{name}</button>
        </th>
        <td style={frozen(0)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot px-2 text-right`}>{sum(r => r.ordered)}</td>
        <td style={frozen(1)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot px-2 text-right`}>{sum(r => r.planned)}</td>
        <td style={frozen(2)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot px-2 text-right`}>{sum(r => r.shipped)}</td>
        <td style={frozen(3)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot px-2 text-right`}>{sum(r => r.stillToPlan)}</td>
        <td style={frozen(4)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot px-2 text-right`}>{sum(r => r.stillToDeliver)}</td>
        <td style={frozen(5)} className={`sticky z-10 border-b border-r border-line ${toneClass} dsp-tot dsp-tot-end px-2 text-right`}>{sum(r => r.pastDue)}</td>
        {dates.map((d, i) => <td key={d} className="border-b border-r border-line px-2 text-right">{(t => (t ? num(t) : ''))(rows.reduce((a, r) => a + r.days[i].planned, 0))}</td>)}
      </tr>
      {children}
    </>
  )
}
