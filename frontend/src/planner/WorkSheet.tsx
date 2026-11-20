import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { apiGet, apiPut } from '../api/client'
import { fmtDay, fmtDayMonth } from './dates'
import { Menu } from './DispatchSheet'
import { usePersisted } from './persist'
import { sumOf, sumTyping } from './sum'
import { btn, cellInput, field, withPack } from './ui'
import { dispatchRows, type DispatchOrderRow } from './dispatchView'
import { crewGrid, parsePaste, putAllPatches, sectionHours, workSections, type CrewRow, type WorkDay, type WorkRow, type WorkTarget } from './workView'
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
  ['Task', ''], ['Needed', 'What this week needs'], ['Planned', 'Sum of the plan boxes in these 7 days'], ['Completed', 'Sum of the done boxes in these 7 days'],
  ['Remaining', 'Still to make: Needed less Completed'], ['Dispatched', 'Packs that went out on challans on these 7 days'],
]
const totalsOf = (rows: WorkRow[]) => {
  const t = (f: (r: WorkRow) => number) => rows.reduce((a, r) => a + f(r), 0)
  const rem = t(r => r.remaining)
  return [num(t(r => r.needed)), num(t(r => r.planned)), num(t(r => r.completed)), rem ? num(rem) : '✓', num(t(r => r.dispatched))]
}
const frozen = (i: number) => ({ left: COL_LEFT[i], width: COL_W[i], minWidth: COL_W[i], maxWidth: COL_W[i] })
type Field = 'done' | 'plan'
export type CellSave = { ourSku: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null }
export type PlanPatch = { ourSku: string; step: Step; date: string; plannedUnits: number }

/** Orders and edited targets for a window: the Work tab, and Dispatch's "work not covered" tag. */
export function useWorkData(start: string) {
  const [orders, setOrders] = useState<{ start: string; rows: DispatchOrderRow[] } | null>(null)
  const [targets, setTargets] = useState<{ start: string; rows: WorkTarget[] } | null>(null)
  const [crews, setCrews] = useState<{ start: string; rows: CrewRow[] } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setFailed(false)
    apiGet<DispatchOrderRow[]>(`/planner/dispatch-orders?start=${start}`).then(r => { if (live) setOrders({ start, rows: r }) }, () => { if (live) setFailed(true) })
    apiGet<WorkTarget[]>(`/planner/targets?start=${start}`).then(r => { if (live) setTargets({ start, rows: r }) }, () => { if (live) setFailed(true) })
    // The Who row is extra: an older backend without crews still shows the counts.
    apiGet<CrewRow[]>(`/planner/crews?start=${start}`).then(r => { if (live) setCrews({ start, rows: r }) }, () => { if (live) setCrews({ start, rows: [] }) })
    return () => { live = false }
  }, [start])
  return {
    failed,
    orderRows: orders?.start === start ? orders.rows : null,
    targets: targets?.start === start ? targets.rows : null,
    setTargetsLocal: (f: (t: WorkTarget[]) => WorkTarget[]) => setTargets(t => (t ? { ...t, rows: f(t.rows) } : t)),
    crews: crews?.start === start ? crews.rows : null,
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

function NeedCell({ row, inRange, rowsRef, anchor, onRange, onCopy, onTarget }: {
  row: WorkRow; inRange: boolean; rowsRef: { current: string[] }; anchor: { current: string | null }
  onRange: (to: string | null, from?: string) => void; onCopy: (e: ClipboardEvent<HTMLInputElement>) => void; onTarget: (row: WorkRow, units: number | null) => void
}) {
  const value = String(row.needed)
  const [text, setText] = useState(value)
  const focused = useRef(false)
  const shift = useRef(false)
  useEffect(() => { if (!focused.current) setText(value) }, [value])
  const commit = () => {
    if (!row.canEditTarget) return
    const t = text.trim()
    if (t === '') { setText(String(row.poQty)); if (row.targetEdited) onTarget(row, null); return }
    const n = sumOf(t)
    if (n == null || n < 0) { setText(value); return }
    const units = Math.round(n)
    setText(String(units))
    if (units !== row.needed) onTarget(row, units)
  }
  return (
    <td style={frozen(1)} className={`sticky z-10 border-b border-r border-line-soft px-1 text-right ${inRange ? 'bg-accent-soft' : 'bg-surface-solid dsp-tot'}`}>
      <input id={cellId(row.key, 0)} readOnly={!row.canEditTarget} inputMode="numeric" value={text}
        aria-label={`${withPack(row.name, row.packSizeGrams)}, needed`}
        title={row.canEditTarget ? `From POs in these 7 days: ${num(row.poQty)}. Type to change; clear to go back. Shift+arrows selects rows to copy.` : 'What the Dispatch tab plans. Copy it into a day; Shift+arrows selects several rows.'}
        className={`w-full rounded py-0.5 text-right font-mono text-[13px] outline-none focus:ring-2 focus:ring-accent ${row.canEditTarget ? 'border border-ink/30 bg-surface-solid px-1 hover:border-ink/60 focus:border-accent' : 'border-0 bg-transparent'} ${row.targetEdited ? 'font-bold text-accent-ink' : 'font-semibold text-ink'}`}
        onMouseDown={(e: MouseEvent) => { shift.current = e.shiftKey }}
        onFocus={e => { focused.current = true; e.target.select(); if (!shift.current) { anchor.current = row.key; onRange(null) } }}
        onClick={() => { if (shift.current && anchor.current) onRange(row.key); shift.current = false }}
        onChange={e => setText(sumTyping(e.target.value))} onBlur={() => { focused.current = false; commit() }} onCopy={onCopy}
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

export default function WorkSheet({ data, onSave, onBatch, onCrewSaved, windowControls }: {
  data: PlannerResponse; windowControls: React.ReactNode
  onSave: (v: CellSave) => void; onBatch: (patches: PlanPatch[], done: string, label: string) => void
  onCrewSaved: () => void   // a crew is copied onto the cells (and changes their hours): reload the plan
}) {
  const { orderRows, targets, failed, setTargetsLocal, crews, setCrewsLocal } = useWorkData(data.start)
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
  const allSections = useMemo(() => (orderRows && targets ? workSections(data, dispatch, targets, 'plan') : []), [data, dispatch, orderRows, targets])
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
  const sections = allSections.map(s => ({ ...s, rows: s.rows.filter(passes) })).filter(s => s.rows.length)
  const rowsRef = useRef<string[]>([])
  const famName = new Map(data.families.map(f => [f.id, f.name]))
  const famIndex = new Map(data.families.map((f, i) => [f.id, i]))
  const groupsOf = (rows: WorkRow[], section: string) => [...data.families.map(f => f.id), null]
    .map(id => ({ id: `${section}|${id ?? '_none'}`, name: id ? famName.get(id) ?? '' : 'No family', colour: id ? (famIndex.get(id) ?? 0) % 8 : -1, rows: rows.filter(r => r.familyId === id) }))
    .filter(g => g.rows.length)
  const famIsOpen = (id: string) => famOpen.includes(id) || tokens.length > 0   // a search opens every family it finds
  rowsRef.current = sections.flatMap(s => (closed.includes(s.def.key) ? [] : groupsOf(s.rows, s.def.key).flatMap(g => (famIsOpen(g.id) ? g.rows.map(r => r.key) : []))))
  const rowOf = useMemo(() => new Map(allSections.flatMap(s => s.rows).map(r => [r.key, r])), [allSections])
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
    e.clipboardData.setData('text/plain', keys.map(k => rowOf.get(k)?.needed ?? 0).join('\n'))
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
  const onTarget = async (row: WorkRow, units: number | null) => {
    setSaveErr(null)
    try {
      await apiPut('/planner/targets', { ourSku: row.ourSku, step: row.step, start: data.start, units })
      setTargetsLocal(list => {
        const rest = list.filter(t => !(t.ourSku === row.ourSku && t.step === row.step))
        return units == null ? rest : [...rest, { ourSku: row.ourSku, step: row.step, units }]
      })
    } catch { setSaveErr(`Could not save the target for ${row.name}.`) }
  }

  const dispatchOf = (sku: string) => dispatch.find(x => x.ourSku === sku)
  const printCtx = { sections: allSections, dates: data.dates, today: data.today, crewOf, hoursOf, dispatchOf,
    nameOf: (id: string) => personName(id, names), label: (r: WorkRow) => withPack(r.name, r.packSizeGrams) }
  const hideOnPrint = printing ? 'print:hidden' : ''

  if (failed) return <p className="text-sm text-bad">Could not load this week's orders.</p>
  if (!orderRows || !targets) return <p className="text-sm text-ink-faint">Loading work…</p>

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
        <span className="ml-auto flex flex-wrap items-center gap-2">{windowControls}</span>
      </div>

      {printing && <WorkPrintSheet ctx={printCtx} choice={printing} />}
      <p className={`text-xs font-bold text-ink-soft ${hideOnPrint}`}>{totalLeft ? `${num(totalLeft)} units of work still to place` : 'All work is placed'}<span className="font-normal"> · each day reads <b>done / plan</b>; days to come have only a plan box</span></p>
      {saveErr && <p role="alert" className="text-xs text-bad">{saveErr}</p>}

      <div className={`max-h-[calc(100vh-14rem)] overflow-auto rounded-xl border border-line bg-surface-solid ${hideOnPrint}`}>
        <table className="table-fixed border-separate border-spacing-0 text-[13px] tabular-nums" style={{ width: FROZEN_W + data.dates.length * DAY_W }}>
          <thead>
            <tr className="text-[11px] font-bold text-ink-soft">
              {HEADS.map(([label, help], i) => (
                <th key={label} scope="col" style={frozen(i)} title={help} className={`sticky top-0 z-30 border-b border-r border-line px-2 py-2 ${i ? 'text-right' : 'px-3 text-left'} dsp-head-tot ${i === 5 ? 'dsp-tot-end' : ''}`}>{label}</th>
              ))}
              {data.dates.map(d => (
                <th key={d} scope="col" style={{ width: DAY_W }} className={`sticky top-0 z-20 border-b border-r border-line px-2 py-2 text-left ${d === data.today ? 'dsp-head-today text-accent-ink' : 'dsp-head'}`}>{fmtDay(d)}{d === data.today ? ' · today' : ''}</th>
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
                      <td key={d} className={`sticky top-[33px] z-[15] border-b border-r border-line px-1.5 py-1 ${tone}`}>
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
                      const later = data.dates.filter(x => x >= data.today && x >= d)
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
                        <td key={d} className={`border-b border-r border-line-soft px-2 py-0.5 text-right font-mono text-[12px] ${over ? 'bg-warn-soft font-bold text-warn' : 'text-ink-soft'}`}
                          title={over ? `${h.toFixed(1)} h is more than the ${limit} h day` : undefined}>{h ? `${h.toFixed(1)} h` : ''}</td>
                      )
                    })}
                  </tr>,
                  ...groupsOf(s.rows, s.def.key).flatMap(g => {
                    const gOpen = famIsOpen(g.id)
                    const gTone = g.colour >= 0 ? `dsp-fam dsp-fam-${g.colour}` : 'dsp-head'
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
                          return <td key={d} className="border-b border-r border-line-soft px-2 text-right font-mono text-xs text-ink-soft">{total ? (d <= data.today ? `${num(done)}/${num(total)}` : num(total)) : ''}</td>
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
                          <NeedCell row={r} inRange={rangeKeys().includes(r.key)} rowsRef={rowsRef} anchor={anchor} onRange={onRange} onCopy={copyNeeded} onTarget={(x, u) => void onTarget(x, u)} />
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
      <p className="text-[11px] text-ink-soft print:hidden">Each day has two boxes, <b>done / plan</b>: plan what to make in the right box, and type what was made in the left one (today and earlier). Bordered boxes can be typed in. = takes what is left. <b>Put all here</b> puts everything left in that section on that day. Copy from Needed and paste into a day; Shift+arrows selects several rows. Stickering and Batch-coding targets start from POs in these 7 days and can be edited; other steps need what Dispatch plans. Filling is placed by itself (<b>auto</b>) on the working day before each dispatch and follows the dispatch; type it on another day to move it, and it stays where you put it. <b>Print…</b> makes the sheets for the floor.</p>
    </section>
  )
}
