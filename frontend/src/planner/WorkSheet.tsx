import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { apiGet, apiPut } from '../api/client'
import { addDays, fmtDay, fmtDayMonth } from './dates'
import { Menu } from './DispatchSheet'
import { usePersisted } from './persist'
import { sumOf, sumTyping } from './sum'
import { btn, cellInput, field, withPack } from './ui'
import { dispatchRows, type DispatchOrderRow } from './dispatchView'
import { crewGrid, parsePaste, putAllPatches, sectionHours, workSections, scopeToChannels, type CrewRow, type SinceOpen, type WorkDay, type WorkRow } from './workView'
import { nameOptions, overLimit } from './crew'
import WhoCell from './WhoCell'
import { PrintMenu, WorkPrintSheet, type PrintChoice } from './WorkPrint'
import { errorText, personName } from './view'
import type { PlannerResponse, Step } from './types'

// Work (Tahsin 2026-11-06): everything behind a dispatch, one section per task, listing only the products that need it,
// with a count per day. Nothing lands on a day by itself, except filling: the server places what a dispatch still needs
// filled on the working day before it (2026-11-19, plannerAutoFill), until someone changes it. Each day has two boxes, done / plan
// (one view since 2026-11-20, was a Plan/Actual toggle): done locks the days to come, plan the days gone by. Filters use the list taken when clicked, so a row never vanishes while typing.
const num = (n: number) => n.toLocaleString('en-IN')
// Frozen columns (Tahsin 2026-11-20, like Dispatch): Task and the five totals stay put; the days scroll under them.
const COL_W = [240, 84, 84, 96, 96, 96], DAY_W = 150
const COL_LEFT = COL_W.map((_, i) => COL_W.slice(0, i).reduce((a, w) => a + w, 0))
const FROZEN_W = COL_W.reduce((a, w) => a + w, 0)
const HEADS: [string, string][] = [
  ['Task', ''], ['Needed', 'Ordered on open POs: shipped and still owed'], ['Planned', 'Every plan box since the oldest open PO came in'], ['Completed', 'Every done box since the oldest open PO came in'],
  ['Remaining', 'Still to make: Needed less Completed'], ['Dispatched', 'Shipped against open POs'],
]
const totalsOf = (rows: WorkRow[]) => {
  const t = (f: (r: WorkRow) => number) => rows.reduce((a, r) => a + f(r), 0)
  const rem = t(r => r.remaining)
  return [num(t(r => r.ordered)), num(t(r => r.planned)), num(t(r => r.completed)), rem ? num(rem) : '✓', num(t(r => r.dispatched))]
}
const frozen = (i: number) => ({ left: COL_LEFT[i], width: COL_W[i], minWidth: COL_W[i], maxWidth: COL_W[i] })
type Field = 'done' | 'plan'
export type CellSave = { ourSku: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null }
export type PlanPatch = { ourSku: string; step: Step; date: string; plannedUnits: number }

/** The Work tab's orders and crews for the loaded days. Orders come with every open PO outside them too (outside=1),
 *  so the totals are on open POs, like Dispatch's, and never change with the scroll (Tahsin 2026-11-20). */
export function useWorkData(start: string, days: number) {
  const [orders, setOrders] = useState<{ start: string; rows: DispatchOrderRow[] } | null>(null)
  const [crews, setCrews] = useState<{ start: string; rows: CrewRow[] } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setFailed(false)
    apiGet<DispatchOrderRow[]>(`/planner/dispatch-orders?start=${start}&days=${days}&outside=1`).then(r => { if (live) setOrders({ start, rows: r }) }, () => { if (live) setFailed(true) })
    // The Who row is extra: an older backend without crews still shows the counts.
    apiGet<CrewRow[]>(`/planner/crews?start=${start}&days=${days}`).then(r => { if (live) setCrews({ start, rows: r }) }, () => { if (live) setCrews({ start, rows: [] }) })
    return () => { live = false }
  }, [start, days])
  return {
    failed,
    ordersFor: orders,
    crewsFor: crews,
    setCrewsLocal: (f: (c: CrewRow[]) => CrewRow[]) => setCrews(c => (c ? { ...c, rows: f(c.rows) } : c)),
  }
}

// Arrow keys walk boxes in order: Needed, then each day's done and plan. Position 0 is Needed.
const posOf = (col: number, f: Field) => 1 + col * 2 + (f === 'plan' ? 1 : 0)
const LAST_POS = posOf(6, 'plan')
const cellId = (rowKey: string, pos: number) => `wrk-${rowKey}-${pos}`
const focusCell = (rows: string[], rowKey: string, pos: number, dr: number, dc: number) => {
  let r = rows.indexOf(rowKey) + dr, c = pos + dc
  while (r >= 0 && r < rows.length && c >= 0 && c <= LAST_POS) {
    const el = document.getElementById(cellId(rows[r], c)) as HTMLInputElement | null
    if (el && !el.disabled) { el.focus(); return }
    r += dr; c += dc
  }
}
const ARROW: Record<string, [number, number]> = { ArrowDown: [1, 0], Enter: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }

type BoxProps = {
  row: WorkRow; day: WorkDay; col: number; today: string; rowsRef: { current: string[] }
  onSave: (v: CellSave) => void; onPaste: (e: ClipboardEvent<HTMLInputElement>, row: WorkRow, col: number, field: Field) => void
}

function Box({ row, day, col, field, today, rowsRef, onSave, onPaste }: BoxProps & { field: Field }) {
  const isDone = field === 'done'
  const value = isDone ? (day.done == null ? '' : String(day.done)) : day.planned ? String(day.planned) : ''
  const [text, setText] = useState(value)
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(value) }, [value])
  const locked = day.split || (isDone ? day.date > today : day.date < today)
  const pos = posOf(col, field)
  const commit = () => {
    const t = text.trim()
    const n = t === '' ? null : sumOf(t)
    if (t !== '' && (n == null || n < 0)) { setText(value); return }
    const units = n == null ? null : Math.round(n)
    setText(units == null || (!isDone && !units) ? '' : String(units))
    if (isDone ? units === day.done : (units ?? 0) === day.planned) return
    onSave({ ourSku: row.ourSku, step: row.step, date: day.date, plannedUnits: isDone ? day.planned : units ?? 0, doneUnits: isDone ? units : day.done })
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { setText(value); e.currentTarget.blur(); return }
    const m = ARROW[e.key]
    if (m) { e.preventDefault(); e.currentTarget.blur(); focusCell(rowsRef.current, row.key, pos, m[0], m[1]) }
  }
  const shown = locked ? (isDone ? value : day.planned ? num(day.planned) : '') : text
  const under = day.done != null && day.done < day.planned && day.date < today
  const met = day.done != null && day.planned > 0 && day.done >= day.planned
  const tone = isDone && !focused.current ? (met ? '!text-good-ink' : under ? '!text-warn' : '') : ''
  const what = isDone ? 'done' : 'plan'
  return (
    <input id={cellId(row.key, pos)} inputMode="numeric" disabled={locked} value={shown} placeholder={isDone && day.planned && !locked ? '–' : ''}
      aria-label={`${withPack(row.name, row.packSizeGrams)}, ${row.step}, ${fmtDayMonth(day.date)}, ${what}`}
      title={day.split ? 'Split by person: each person has their own count, so it cannot be typed in here'
        : locked ? (isDone ? 'A day still to come: nothing to count yet' : 'A past day: its plan is history')
        : isDone ? 'Done: what was actually made. = takes the plan. 24+24= adds up.' : 'Plan: what to make this day. = takes what is left. 24+24= adds up.'}
      style={{ width: `${Math.max(shown.length, 3) + 2}ch` }}
      className={`${cellInput} ${tone}`}
      onFocus={e => { focused.current = true; e.target.select() }}
      onChange={e => {
        if (e.target.value.trim() === '=') { setText(String(isDone ? day.planned : day.planned + row.left)); return }
        setText(sumTyping(e.target.value))
      }}
      onBlur={() => { focused.current = false; commit() }} onKeyDown={onKey} onPaste={e => onPaste(e, row, col, field)} />
  )
}

function DayCell(p: BoxProps) {
  const { day, today } = p
  const countable = day.date <= today   // a done box only from today back
  return (
    <td className={`border-b border-r border-line-soft px-1 py-0.5 ${day.date === today ? 'bg-accent-soft/40' : ''}`}>
      <div className="flex min-h-7 items-center justify-end gap-0.5 font-mono text-[13px] tabular-nums">
        {day.auto && day.planned > 0 && <span className="mr-auto rounded bg-surface-alt px-1 text-[9px] font-bold uppercase text-ink-soft"
          title="Placed by the app on the working day before the dispatch. It moves with the dispatch until you change it.">auto</span>}
        {countable && <><Box {...p} field="done" /><span className="text-ink-faint">/</span></>}
        <Box {...p} field="plan" />
      </div>
    </td>
  )
}

function NeedCell({ row, inRange, rowsRef, anchor, onRange, onCopy }: {
  row: WorkRow; inRange: boolean; rowsRef: { current: string[] }; anchor: { current: string | null }
  onRange: (to: string | null, from?: string) => void; onCopy: (e: ClipboardEvent<HTMLInputElement>) => void
}) {
  const shift = useRef(false)
  // Read-only (Tahsin 2026-11-20): what the open POs ordered. Focusable so rows can be selected and copied into a day.
  return (
    <td style={frozen(1)} className={`sticky z-10 border-b border-r border-line-soft px-1 text-right ${inRange ? 'bg-accent-soft' : 'bg-surface-solid dsp-tot'}`}>
      <input id={cellId(row.key, 0)} readOnly inputMode="numeric" value={row.ordered ? num(row.ordered) : '–'}
        aria-label={`${withPack(row.name, row.packSizeGrams)}, needed`}
        title="Ordered on open POs (shipped and still owed). Copy it into a day; Shift+arrows selects several rows."
        className="w-full rounded border-0 bg-transparent py-0.5 text-right font-mono text-[13px] font-semibold text-ink outline-none focus:ring-2 focus:ring-accent"
        onMouseDown={(e: MouseEvent) => { shift.current = e.shiftKey }}
        onFocus={e => { e.target.select(); if (!shift.current) { anchor.current = row.key; onRange(null) } }}
        onClick={() => { if (shift.current && anchor.current) onRange(row.key); shift.current = false }}
        onCopy={onCopy}
        onKeyDown={e => {
          const m = ARROW[e.key]
          if (!m) return
          e.preventDefault()
          if (e.shiftKey && m[0]) { onRange('step', String(m[0])); return }
          e.currentTarget.blur(); focusCell(rowsRef.current, row.key, 0, m[0], m[1])
        }} />
    </td>
  )
}

const EDGE_PX = 360, STEP = 7
const daysApart = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)

export default function WorkSheet({ data: liveData, onSave, onBatch, onCrewSaved, onShift }: {
  data: PlannerResponse; onShift: (days: number) => Promise<unknown>
  onSave: (v: CellSave) => void; onBatch: (patches: PlanPatch[], done: string, label: string) => void
  onCrewSaved: () => void   // a crew is copied onto the cells (and changes their hours): reload the plan
}) {
  const { ordersFor, crewsFor, failed, setCrewsLocal } = useWorkData(liveData.start, liveData.dates.length)
  // While a slid window's orders are on their way, keep showing the last window that had them (as Dispatch does).
  const shown = useRef<{ data: PlannerResponse; orders: DispatchOrderRow[] } | null>(null)
  if (ordersFor?.start === liveData.start) shown.current = { data: liveData, orders: ordersFor.rows }
  const data = shown.current?.data ?? liveData
  const orderRows = shown.current?.orders ?? null
  const crews = crewsFor?.start === data.start ? crewsFor.rows : null

  // Endless days, like Dispatch: near either edge the window slides by a week, and the view keeps the same dates.
  const scroller = useRef<HTMLDivElement>(null)
  const shifting = useRef(false)
  const prevStart = useRef<string | null>(null)
  const onScroll = () => {
    const el = scroller.current
    if (!el || shifting.current) return
    const n = el.scrollLeft < EDGE_PX ? -STEP : el.scrollWidth - el.clientWidth - el.scrollLeft < EDGE_PX ? STEP : 0
    if (!n) return
    shifting.current = true
    void onShift(n).then(r => { if (!r) shifting.current = false })
  }
  const tableShown = !!orderRows
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !tableShown) return
    const prev = prevStart.current
    prevStart.current = data.start
    if (prev && shifting.current) el.scrollLeft -= daysApart(prev, data.start) * DAY_W
    else if (!prev) {
      const th = el.querySelector<HTMLElement>(`th[data-date="${addDays(data.today, -1)}"]`)   // opens on yesterday
      if (th) el.scrollLeft = th.offsetLeft - FROZEN_W
    }
    shifting.current = false
  }, [data.start, tableShown]) // eslint-disable-line react-hooks/exhaustive-deps
  const [channels, setChannels] = usePersisted<string[]>('dsp-chan-groups', [])   // new key 2026-11-19: channel group × city (old PAN keys dropped)
  const [search, setSearch] = usePersisted('wrk-search', '')
  const [closed, setClosed] = usePersisted<string[]>('wrk-closed', [])
  // Products grouped by family inside each task (Tahsin 2026-11-20: too much at once). Families start closed; open ones are kept.
  const [famOpen, setFamOpen] = usePersisted<string[]>('wrk-fam-open', [])
  const [range, setRange] = useState<{ from: string; to: string } | null>(null)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [printing, setPrinting] = useState<PrintChoice | null>(null)
  const anchor = useRef<string | null>(null)

  const dispatch = useMemo(() => (orderRows ? dispatchRows(data, orderRows) : []), [data, orderRows])
  const sinceOpen: SinceOpen = useMemo(() => new Map((orderRows ?? []).filter(r => r.work).map(r => [r.ourSku, r.work!])), [orderRows])
  const allSections = useMemo(() => (orderRows ? workSections(data, dispatch, [], 'plan', sinceOpen) : []), [data, dispatch, orderRows, sinceOpen])
  const channelList = useMemo(() => {
    const m = new Map<string, { key: string; label: string; skus: Set<string> }>()
    for (const r of dispatch) for (const o of r.orders) {
      const c = m.get(o.channelKey) ?? { key: o.channelKey, label: o.channelKey, skus: new Set() }
      c.skus.add(r.ourSku); m.set(o.channelKey, c)
    }
    return [...m.values()].sort((a, b) => a.label.localeCompare(b.label))
  }, [dispatch])
  const tokens = search.toLowerCase().split(/\s+/).filter(Boolean)
  const passes = (r: WorkRow) => tokens.every(t => withPack(r.name, r.packSizeGrams).toLowerCase().includes(t))
    && (!channels.length || r.channels.some(c => channels.includes(c)))
  // Channel filter: the rows' order numbers (Needed, Dispatched, Remaining) count only the ticked clients' orders.
  const ordersOf = new Map(dispatch.map(x => [x.ourSku, x.orders]))
  const scoped = (r: WorkRow) => scopeToChannels(r, ordersOf.get(r.ourSku) ?? [], channels)
  const sections = allSections.map(s => ({ ...s, rows: s.rows.filter(passes).map(scoped) })).filter(s => s.rows.length)
  const rowsRef = useRef<string[]>([])
  const famName = new Map(data.families.map(f => [f.id, f.name]))
  const famIndex = new Map(data.families.map((f, i) => [f.id, i]))
  const groupsOf = (rows: WorkRow[], section: string) => [...data.families.map(f => f.id), null]
    .map(id => ({ id: `${section}|${id ?? '_none'}`, name: id ? famName.get(id) ?? '' : 'No family', colour: id ? (famIndex.get(id) ?? 0) % 8 : -1, rows: rows.filter(r => r.familyId === id) }))
    .filter(g => g.rows.length)
  const famIsOpen = (id: string) => famOpen.includes(id) || tokens.length > 0   // a search opens every family it finds
  rowsRef.current = sections.flatMap(s => (closed.includes(s.def.key) ? [] : groupsOf(s.rows, s.def.key).flatMap(g => (famIsOpen(g.id) ? g.rows.map(r => r.key) : []))))
  const rowOf = new Map(sections.flatMap(s => s.rows).map(r => [r.key, r]))   // the rows as shown (copy / paste)
  const totalLeft = sections.reduce((a, s) => a + s.rows.reduce((b, r) => b + r.left, 0), 0)
  const allClosed = sections.length > 0 && sections.every(s => closed.includes(s.def.key))
  const crewOf = useMemo(() => crewGrid(crews ?? [], data.dates), [crews, data.dates])
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const options = useMemo(() => nameOptions(data.people, data.guests), [data.people, data.guests])
  const limit = data.workdayHours ?? 8
  const hoursOf = useMemo(() => new Map(allSections.map(s => [s.def.key, sectionHours(s, data)])), [allSections, data])
  // One section's crew on some days. Shows at once; the server's answer (Same all week leaves people off on their
  // weekly off) replaces it, then the plan reloads because the cells and their hours changed.
  const saveCrew = async (section: string, dates: string[], assignees: string[], skipOffs = false) => {
    setSaveErr(null)
    const before = crews ?? []
    const put = (days: { date: string; assignees: string[] }[]) => setCrewsLocal(list => [
      ...list.filter(c => !(c.section === section && days.some(d => d.date === c.date))),
      ...days.filter(d => d.assignees.length).map(d => ({ section, ...d })),
    ])
    put(dates.map(date => ({ date, assignees })))
    try {
      const r = await apiPut<{ days: { date: string; assignees: string[] }[] }>('/planner/crews', { section, dates, assignees, skipOffs })
      put(r.days)
      onCrewSaved()
    } catch (e) {
      setCrewsLocal(() => before)
      setSaveErr(`Who works was not saved. ${errorText(e)}`)
    }
  }

  const rangeKeys = useCallback((): string[] => {
    if (!range) return []
    const list = rowsRef.current, a = list.indexOf(range.from), b = list.indexOf(range.to)
    return a < 0 || b < 0 ? [] : list.slice(Math.min(a, b), Math.max(a, b) + 1)
  }, [range])
  const onRange = (to: string | null, step?: string) => {
    if (to == null) { setRange(null); return }
    const list = rowsRef.current
    const from = range?.from ?? anchor.current
    if (!from) return
    if (to === 'step') {
      const next = list[list.indexOf(range?.to ?? from) + Number(step)]
      if (next) setRange({ from, to: next })
      return
    }
    setRange({ from, to })
  }
  const copyNeeded = (e: ClipboardEvent<HTMLInputElement>) => {
    const keys = rangeKeys()
    if (keys.length < 2) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', keys.map(k => rowOf.get(k)?.ordered ?? 0).join('\n'))
  }
  const onPaste = (e: ClipboardEvent<HTMLInputElement>, row: WorkRow, col: number, field: Field) => {
    const isDone = field === 'done'
    const grid = parsePaste(e.clipboardData.getData('text'))
    if (grid.length === 1 && grid[0].length === 1) return   // one value: an ordinary paste into this box
    e.preventDefault()
    const start = rowsRef.current.indexOf(row.key)
    const planPatches: PlanPatch[] = []
    grid.forEach((line, i) => {
      const r = rowOf.get(rowsRef.current[start + i])
      if (!r) return
      line.forEach((units, j) => {
        const d = r.days[col + j]
        if (!d || d.split || (isDone ? d.date > data.today : d.date < data.today)) return
        if (isDone) onSave({ ourSku: r.ourSku, step: r.step, date: d.date, plannedUnits: d.planned, doneUnits: units })
        else planPatches.push({ ourSku: r.ourSku, step: r.step, date: d.date, plannedUnits: units })
      })
    })
    if (planPatches.length) onBatch(planPatches, `Pasted ${planPatches.length} count${planPatches.length === 1 ? '' : 's'}`, 'the paste')
  }


  const dispatchOf = (sku: string) => dispatch.find(x => x.ourSku === sku)
  // Printing is for one week from today (the loaded days run 4 weeks): every per-day list is cut to the same 7 days.
  const p0 = Math.max(0, data.dates.indexOf(data.today)), cut = <T,>(a: T[]) => a.slice(p0, p0 + 7)
  const printCtx = { sections: allSections.map(s => ({ ...s, rows: s.rows.map(r => ({ ...r, days: cut(r.days) })) })), dates: cut(data.dates), today: data.today,
    crewOf: new Map([...crewOf].map(([k, v]) => [k, cut(v)])), hoursOf: new Map([...hoursOf].map(([k, v]) => [k, cut(v)])), dispatchOf,
    nameOf: (id: string) => personName(id, names), label: (r: WorkRow) => withPack(r.name, r.packSizeGrams) }
  const hideOnPrint = printing ? 'print:hidden' : ''

  if (failed) return <p className="text-sm text-bad">Could not load this week's orders.</p>
  if (!orderRows) return <p className="text-sm text-ink-faint">Loading work…</p>

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <Menu label={channels.length ? `Channel: ${channelList.filter(c => channels.includes(c.key)).map(c => c.label).join(', ')}` : 'Channel'} active={channels.length > 0}>
          {() => (<>
            {channelList.map(c => (
              <label key={c.key} className="flex cursor-pointer items-start gap-2 border-b border-line-soft px-3 py-2 hover:bg-surface-alt">
                <input type="checkbox" className="mt-0.5" checked={channels.includes(c.key)} onChange={e => setChannels(e.target.checked ? [...channels, c.key] : channels.filter(k => k !== c.key))} />
                <span><b>{c.label}</b><span className="block text-[11px] text-ink-soft">{c.skus.size} product{c.skus.size === 1 ? '' : 's'}</span></span>
              </label>
            ))}
            {!channelList.length && <p className="px-3 py-2 text-ink-soft">No orders in these days.</p>}
          </>)}
        </Menu>
        <input type="search" className={`${field} !py-1.5 w-52`} placeholder="Product: all" aria-label="Find a product" value={search} onChange={e => setSearch(e.target.value)} />
        <button type="button" className={btn} onClick={() => setClosed(allClosed ? [] : sections.map(s => s.def.key))}>{allClosed ? 'Expand all' : 'Collapse all'}</button>
        <PrintMenu ctx={printCtx} onPrint={setPrinting} />
      </div>

      {printing && <WorkPrintSheet ctx={printCtx} choice={printing} />}
      <p className={`text-xs font-bold text-ink-soft ${hideOnPrint}`}>{totalLeft ? `${num(totalLeft)} units of work still to place` : 'All work is placed'}<span className="font-normal"> · each day reads <b>done / plan</b>; days to come have only a plan box</span></p>
      {channels.length > 0 && <p className={`text-[11px] text-ink-soft ${hideOnPrint}`}>Needed, Dispatched and Remaining are for the chosen channels' orders only. Planned and Completed are for the whole product (one pouch serves every order); Completed is shared out to orders earliest-due first to work out Remaining.</p>}
      {saveErr && <p role="alert" className="text-xs text-bad">{saveErr}</p>}

      <div ref={scroller} onScroll={onScroll} className={`grid-scroll max-h-[calc(100vh-14rem)] overflow-auto rounded-xl border border-line bg-surface-solid ${hideOnPrint}`}>
        <table className="table-fixed border-separate border-spacing-0 text-[13px] tabular-nums" style={{ width: FROZEN_W + data.dates.length * DAY_W }}>
          <thead>
            <tr className="text-[11px] font-bold text-ink-soft">
              {HEADS.map(([label, help], i) => (
                <th key={label} scope="col" style={frozen(i)} title={help} className={`sticky top-0 z-30 border-b border-r border-line px-2 py-2 ${i ? 'text-right' : 'px-3 text-left'} dsp-head-tot ${i === 5 ? 'dsp-tot-end' : ''}`}>{label}</th>
              ))}
              {data.dates.map(d => (
                <th key={d} scope="col" data-date={d} style={{ width: DAY_W }} className={`sticky top-0 z-20 border-b border-r border-line px-2 py-2 text-left ${d === data.today ? 'dsp-head-today text-accent-ink' : 'dsp-head'}`}>{fmtDay(d)}{d === data.today ? ' · today' : ''}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sections.map((s, si) => {
              const open = !closed.includes(s.def.key)
              const tone = `dsp-fam dsp-fam-${si % 8}`
              const left = s.rows.reduce((a, r) => a + r.left, 0)
              const tot = totalsOf(s.rows)
              return [
                <tr key={s.def.key} className={`font-bold ${tone}`}>
                  <th scope="rowgroup" style={frozen(0)} className={`sticky top-[33px] z-[17] border-b border-r border-line px-2 py-1 text-left ${tone}`}>
                    <button type="button" className="inline-flex items-center gap-1.5 font-bold" aria-expanded={open} onClick={() => setClosed(open ? [...closed, s.def.key] : closed.filter(k => k !== s.def.key))}>
                      <span aria-hidden className="w-4 text-sm">{open ? '▾' : '▸'}</span>{s.def.name}
                    </button>
                  </th>
                  {tot.map((v, i) => <td key={i} style={frozen(i + 1)} className={`sticky top-[33px] z-[17] border-b border-r border-line px-2 text-right ${tone} ${i === 4 ? 'dsp-tot-end' : ''}`}>{v}</td>)}
                  {data.dates.map((d, i) => {
                    const total = s.rows.reduce((a, r) => a + r.days[i].planned, 0), done = s.rows.reduce((a, r) => a + (r.days[i].done ?? 0), 0)
                    return (
                      <td key={d} className={`sticky top-[33px] z-[15] border-b border-r border-line px-1.5 py-1 ${tone} ${d === data.today ? 'wrk-today' : ''}`}>
                        <div className="flex items-center justify-between gap-1">
                          {left > 0 && d >= data.today
                            ? <button type="button" title={`Put everything left in ${s.def.name} on ${fmtDayMonth(d)}`} className="rounded border border-ink/40 bg-surface-solid px-1.5 py-0.5 text-[10px] font-bold text-ink hover:bg-surface-alt"
                                onClick={() => onBatch(putAllPatches(s.rows, d), `Put ${num(left)} of ${s.def.name} on ${fmtDayMonth(d)}`, 'put all here')}>Put all here</button>
                            : <span />}
                          <span className="font-mono text-xs">{total ? (d <= data.today ? `${num(done)}/${num(total)}` : num(total)) : ''}</span>
                        </div>
                      </td>
                    )
                  })}
                </tr>,
                ...(open ? [
                  <tr key={`${s.def.key}-who`}>
                    <th scope="row" style={{ left: 0, width: FROZEN_W }} colSpan={6} className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid px-3 py-1 text-left text-[11px] font-bold text-ink-soft"
                      title="Who works this section each day. The crew goes on every product's line in it.">Who</th>
                    {data.dates.map((d, i) => {
                      const crew = crewOf.get(s.def.key)?.[i] ?? []
                      const later = data.dates.filter(x => x >= data.today && x >= d).slice(0, 7)
                      // Offered only while a later day has a different crew, so it isn't repeated on every day.
                      const same = (x: string[]) => x.length === crew.length && x.every(a => crew.includes(a))
                      const differs = later.some(x => !same(crewOf.get(s.def.key)?.[data.dates.indexOf(x)] ?? []))
                      return (
                        <td key={d} className={`border-b border-r border-line-soft px-1 py-0.5 align-top ${d === data.today ? 'bg-accent-soft/40' : ''}`}>
                          <WhoCell value={crew} options={options} nameOf={id => personName(id, names)} locked={d < data.today} label={`${s.def.name}, ${fmtDayMonth(d)}`}
                            onChange={next => void saveCrew(s.def.key, [d], next)}
                            onAllWeek={later.length > 1 && differs ? () => void saveCrew(s.def.key, later, crew, true) : undefined} />
                        </td>
                      )
                    })}
                  </tr>,
                  <tr key={`${s.def.key}-hours`}>
                    <th scope="row" style={{ left: 0, width: FROZEN_W }} colSpan={6} className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid px-3 py-1 text-left text-[11px] font-bold text-ink-soft"
                      title={`How long the planned work takes. ${s.def.key === 'ffs' ? 'FFS machine hours, changeovers included.' : s.def.key === 'small' ? 'Small machine hours.' : 'Hand work for the people on it, working together (as if one person when nobody is named).'} Orange above ${limit} h (set in Setup → Machines).`}>Hours</th>
                    {data.dates.map((d, i) => {
                      const h = hoursOf.get(s.def.key)?.[i] ?? 0
                      const over = overLimit(h, limit)
                      return (
                        <td key={d} className={`border-b border-r border-line-soft px-2 py-0.5 text-right font-mono text-[12px] ${over ? 'bg-warn-soft font-bold text-warn' : `text-ink-soft ${d === data.today ? 'bg-accent-soft/40' : ''}`}`}
                          title={over ? `${h.toFixed(1)} h is more than the ${limit} h day` : undefined}>{h ? `${h.toFixed(1)} h` : ''}</td>
                      )
                    })}
                  </tr>,
                  ...groupsOf(s.rows, s.def.key).flatMap(g => {
                    const gOpen = famIsOpen(g.id)
                    // Family rows are neutral: colour is for the task section headers only (Tahsin 2026-11-20).
                    const gTone = 'dsp-head'
                    return [
                      <tr key={g.id} className="text-[12px] font-semibold">
                        <th scope="rowgroup" style={frozen(0)} className={`sticky z-10 border-b border-r border-line-soft py-1 pl-6 pr-2 text-left ${gTone}`}>
                          <button type="button" className="inline-flex items-center gap-1.5 font-semibold" aria-expanded={gOpen} onClick={() => setFamOpen(gOpen ? famOpen.filter(k => k !== g.id) : [...famOpen, g.id])}>
                            <span aria-hidden className="w-4 text-sm">{gOpen ? '▾' : '▸'}</span>{g.name}<span className="font-normal text-ink-soft">· {g.rows.length}</span>
                          </button>
                        </th>
                        {totalsOf(g.rows).map((v, i) => <td key={i} style={frozen(i + 1)} className={`sticky z-10 border-b border-r border-line-soft px-2 text-right font-mono ${gTone} ${i === 4 ? 'dsp-tot-end' : ''}`}>{v}</td>)}
                        {data.dates.map((d, i) => {
                          const total = g.rows.reduce((a, r) => a + r.days[i].planned, 0), done = g.rows.reduce((a, r) => a + (r.days[i].done ?? 0), 0)
                          return <td key={d} className={`border-b border-r border-line-soft px-2 text-right font-mono text-xs text-ink-soft ${d === data.today ? 'bg-accent-soft/40' : ''}`}>{total ? (d <= data.today ? `${num(done)}/${num(total)}` : num(total)) : ''}</td>
                        })}
                      </tr>,
                      ...(gOpen ? g.rows.map(r => (
                        <tr key={r.key}>
                          <th scope="row" style={frozen(0)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid py-1 pl-10 pr-2 text-left font-semibold">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate" title={withPack(r.name, r.packSizeGrams)}>{withPack(r.name, r.packSizeGrams)}</span>
                              {r.late && <span className="whitespace-nowrap rounded bg-warn-soft px-1 text-[10px] font-bold text-warn" title={r.step === 'filling_casing' ? 'Filling is behind the dispatch plan' : 'This is behind the filling that depends on it'}>too late</span>}
                            </span>
                          </th>
                          <NeedCell row={r} inRange={rangeKeys().includes(r.key)} rowsRef={rowsRef} anchor={anchor} onRange={onRange} onCopy={copyNeeded} />
                          <td style={frozen(2)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right font-mono">{r.planned ? num(r.planned) : <span className="text-ink-faint">–</span>}</td>
                          <td style={frozen(3)} className={`sticky z-10 border-b border-r border-line-soft px-2 text-right font-mono ${r.dispatched > r.completed ? 'bg-warn-soft font-bold text-warn' : 'bg-surface-solid dsp-tot'}`}
                            title={r.dispatched > r.completed ? `${num(r.dispatched)} went out but only ${num(r.completed)} is counted done: done counts are missing` : undefined}>{r.completed ? num(r.completed) : <span className="text-ink-faint">–</span>}</td>
                          <td style={frozen(4)} className="sticky z-10 border-b border-r border-line-soft bg-surface-solid dsp-tot px-2 text-right">{r.remaining ? <b className="text-warn">{num(r.remaining)}</b> : <span className="text-ink-faint">✓</span>}</td>
                          <td style={frozen(5)} className={`sticky z-10 border-b border-r border-line-soft dsp-tot-end px-2 text-right font-mono ${r.dispatched > r.completed ? 'bg-warn-soft font-bold text-warn' : 'bg-surface-solid dsp-tot'}`}
                            title={r.dispatched > r.completed ? `More went out than is counted done (${num(r.completed)}): done counts are missing` : undefined}>{r.dispatched ? num(r.dispatched) : <span className="text-ink-faint">–</span>}</td>
                          {r.days.map((d, i) => <DayCell key={d.date} row={r} day={d} col={i} today={data.today} rowsRef={rowsRef} onSave={onSave} onPaste={onPaste} />)}
                        </tr>
                      )) : []),
                    ]
                  }),
                ] : []),
              ]
            })}
            {!sections.length && <tr><td colSpan={6 + data.dates.length} className="px-3 py-6 text-center text-ink-soft">{allSections.length ? 'No work matches these filters.' : 'No work needed in these days yet. Plan dispatches first.'}</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-ink-soft print:hidden">Each day has two boxes, <b>done / plan</b>: plan what to make in the right box, and type what was made in the left one (today and earlier). Bordered boxes can be typed in. = takes what is left. <b>Put all here</b> puts everything left in that section on that day. Copy from Needed and paste into a day; Shift+arrows selects several rows. Needed, Planned, Completed, Remaining and Dispatched are for open POs, whatever days are showing: Planned and Completed count from the day the oldest open PO came in. Scroll sideways for more days. Filling is placed by itself (<b>auto</b>) on the working day before each dispatch and follows the dispatch; type it on another day to move it, and it stays where you put it. <b>Print…</b> makes the sheets for the floor.</p>
    </section>
  )
}
