import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { STEP_LABEL, STEPS, type Cell, type PlannerResponse, type PlanTask, type Step } from './types'
import { addDays, fmtDateMonth, fmtDayMonth, fmtWeekday } from './dates'
import { fmtHours, personName, taskLabel, taskTip } from './view'
import { btn, btnPrimary, popover, withPack } from './ui'
import { usePersisted } from './persist'
import { CARD_TONE, STEP_STRIPE, TASK_STRIPE, cellTone, type Tone } from './cellTone'
import { sumOf, sumTyping } from './sum'
import AddForPerson, { type TaskAdd, type WorkAdd } from './AddForPerson'
import WallChart from './WallChart'

// The week by person: on screen, where the day sheets' counts are ticked off; printed, the wall chart.
// Each line is one planned cell or task. A cell two people share is ONE count — it shows on both rows and a
// change on either updates both, and the plan grid's actual (it is the same PlanCell).
//   ✓ = done as planned · a number = partly done · ✗ = not done. Today and earlier only.
// + Add on a person's day records what they say they did (packs, planned or not) or adds a task.
// Copy on a card, then Paste on any day from today: the same line or task for that person (Tahsin 2026-10-18).
export interface DoneEntry { ourSku: string; step: Step; date: string; doneUnits: number; person?: string }
export type Line =
  // person: one person's own share of a split line (their target and count); key then ends in |person.
  | { kind: 'work'; key: string; ourSku: string; step: Step; date: string; label: string; planned: number; done: number | null; people: string[]; hours: number; person?: string }
  // units: a counted task's target (Stickering / Batch-coding), count its actual; both null on a tick-done task.
  | { kind: 'routine' | 'order'; key: string; id: string; date: string; label: string; done: boolean; people: string[]; hours: number; units: number | null; count: number | null }

export default function WeekBoard({ data, onDone, onTaskDone, onTaskCount, onAddWork, onAddTask, onOpenCell, onOpenTask, onGiveTo, onPaste, onStart, onLikeLastWeek }: {
  data: PlannerResponse
  onDone: (entries: DoneEntry[]) => Promise<void>
  onTaskDone: (id: string, done: boolean) => Promise<void>
  onTaskCount: (id: string, doneUnits: number) => Promise<void>   // a counted task's actual
  onAddWork: (w: WorkAdd) => Promise<void>
  onAddTask: (t: TaskAdd) => Promise<void>
  // A card opens the same editor as the plan grid: target, count, people (Tahsin 2026-10-18).
  onOpenCell: (key: string, rect: DOMRect) => void
  onOpenTask: (date: string, task: PlanTask) => void
  onGiveTo: (line: { key: string } | { taskId: string }, person: string) => void
  onPaste: (line: Line, person: string, date: string, cut: boolean) => void
  onStart: (start: string) => void   // the same 7-day window as the plan grid (one window, both tabs)
  onLikeLastWeek: () => void
}) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const who = (u: string) => personName(u, names)
  const [busy, setBusy] = useState<string | null>(null)
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [search, setSearch] = usePersisted('rosterSearch', '')
  const [adding, setAdding] = useState<{ person: string; date: string } | null>(null)
  // The copied line or task. It stays until cleared, so one copy can be pasted on several days.
  // cut: pasting moves it (to another day / person) instead of repeating it, and clears the clipboard.
  const [clip, setClip] = useState<(Line & { cut?: boolean }) | null>(null)
  // Drag and drop (desktop, Tahsin 2026-10-18): a card (or a group's lines) onto a person's day moves it there, as
  // Cut → Paste here does; Option/Alt held copies it, as Copy → Paste. Same days allowed as for a paste.
  const dragging = useRef<{ lines: Line[]; from: string } | null>(null)
  const [dropAt, setDropAt] = useState<string | null>(null)
  const canDrop = (id: string, d: string) => { const g = dragging.current; return !!g && g.lines.every(l => (d >= data.today || d === l.date) && !(l.date === d && l.people.includes(id))) }
  const dragFrom = (lines: Line[], from: string) => (e: React.DragEvent) => {
    dragging.current = { lines, from }
    e.dataTransfer.effectAllowed = 'copyMove'
    e.dataTransfer.setData('text/plain', lines.map(l => l.label).join('\n'))
  }
  const dropZone = (id: string, d: string) => ({
    onDragOver: (e: React.DragEvent) => { if (!canDrop(id, d)) return; e.preventDefault(); e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move'; if (dropAt !== `${id}|${d}`) setDropAt(`${id}|${d}`) },
    onDragLeave: (e: React.DragEvent) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropAt(x => (x === `${id}|${d}` ? null : x)) },
    onDrop: (e: React.DragEvent) => {
      const g = dragging.current
      dragging.current = null; setDropAt(null)
      if (!g || !g.lines.every(l => (d >= data.today || d === l.date) && !(l.date === d && l.people.includes(id)))) return
      e.preventDefault()
      for (const l of g.lines) onPaste(l, id, d, !e.altKey)
    },
  })
  // A person's day groups 2+ lines of one kind of work into one card; this is the open group's pop-up.
  const [group, setGroup] = useState<{ person: string; date: string; step: Step } | null>(null)
  // Two printouts: the wall chart (whole team, one page) and person sheets (one page each, every product).
  const [printing, setPrinting] = useState<'wall' | 'people'>('wall')
  const print = (mode: 'wall' | 'people') => {
    setPrinting(mode)
    const title = document.title
    document.title = `${mode === 'wall' ? 'Weekly chart' : 'Weekly plan by person'} ${fmtDateMonth(data.dates[0])} - ${fmtDateMonth(data.dates[6])}`
    window.addEventListener('afterprint', () => { document.title = title }, { once: true })
    requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }
  useEffect(() => {
    if (!group) return
    // The cell editor opened from the pop-up takes Esc first (capture) and closes only itself.
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setGroup(null) }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [group])
  useEffect(() => {
    if (!clip) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setClip(null) }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [clip])
  // Today on, and the copied card's own day (copy once, paste on each person that day — Tahsin 2026-10-18).
  const pasteHere = (id: string, d: string) => !!clip && (d >= data.today || d === clip.date) && !(clip.date === d && clip.people.includes(id))
  const pasteBtn = (id: string, d: string) => pasteHere(id, d) && (
    <button type="button" className="self-start rounded-md border border-dashed border-accent px-1.5 py-0.5 text-[10px] font-bold text-accent-ink hover:bg-accent-soft print:hidden"
      title={clip!.cut ? `Move ${clip!.label} to ${who(id)} on ${fmtDayMonth(d)}` : `Paste ${clip!.label} for ${who(id)} on ${fmtDayMonth(d)}${clip!.kind === 'work' ? ' — if that line is already planned that day, its target stays and they join it' : ''}`} onClick={() => { onPaste(clip!, id, d, !!clip!.cut); if (clip!.cut) setClip(null) }}>{clip!.cut ? 'Paste here' : 'Paste'}</button>
  )

  const lines = useMemo(() => {
    const out: Line[] = []
    for (const r of data.products) for (const s of r.steps) if (s.on) for (const c of s.cells)
      if ((c.plannedUnits > 0 || (c.doneUnits ?? 0) > 0) && c.assignees.length)
        if (c.shares?.length) {
          // Split by person: a card each, with their own target and count (Tahsin 2026-10-18).
          for (const x of c.shares) if (x.plannedUnits > 0 || (x.doneUnits ?? 0) > 0)
            out.push({ kind: 'work', key: `${r.ourSku}|${s.step}|${c.date}|${x.person}`, ourSku: r.ourSku, step: s.step, date: c.date, label: `${STEP_LABEL[s.step]} · ${withPack(r.displayName, r.packSizeGrams)}`, planned: x.plannedUnits, done: x.doneUnits, people: [x.person], hours: 0, person: x.person })
        } else
        out.push({ kind: 'work', key: `${r.ourSku}|${s.step}|${c.date}`, ourSku: r.ourSku, step: s.step, date: c.date, label: `${STEP_LABEL[s.step]} · ${withPack(r.displayName, r.packSizeGrams)}`, planned: c.plannedUnits, done: c.doneUnits, people: c.assignees, hours: c.hours ?? 0 })
    for (const t of data.tasks) if (t.assignees.length)
      out.push({ kind: t.kind, key: t.id, id: t.id, date: t.date, label: taskLabel(t), done: t.done, people: t.assignees, hours: t.hours, units: t.units ?? null, count: t.doneUnits ?? null })
    // A person's day grouped by kind of work, in work order — all their filling together, all their dispatch
    // together — then material orders, then other tasks; by name within a group (Tahsin 2026-10-18). A fixed
    // order, so cards never jump when a count is entered.
    const rank = (l: Line) => (l.kind === 'work' ? STEPS.indexOf(l.step) : l.kind === 'order' ? STEPS.length : STEPS.length + 1)
    return out.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
  }, [data])
  // Needs someone: planned work with nobody on it, today on — a manager plans by person, so work that is
  // on the grid but on no one's card has to show here (Tahsin 2026-10-18). Dispatch of a product in a family
  // is left out: the family's routine dispatch task covers it, as on the grid (never 'short' there either).
  const unassigned = useMemo(() => {
    const famIds = new Set(data.families.map(f => f.id))
    const out: { key: string; date: string; label: string; planned: number; taskId?: string; step?: Step }[] = []
    for (const r of data.products) for (const s of r.steps) if (s.on && !(s.step === 'dispatch' && r.familyId && famIds.has(r.familyId)))
      for (const c of s.cells) if (c.date >= data.today && c.plannedUnits > 0 && !c.assignees.length)
        out.push({ key: `${r.ourSku}|${s.step}|${c.date}`, date: c.date, label: `${STEP_LABEL[s.step]} · ${withPack(r.displayName, r.packSizeGrams)}`, planned: c.plannedUnits, step: s.step })
    for (const t of data.tasks) if (t.date >= data.today && !t.assignees.length) out.push({ key: t.id, taskId: t.id, date: t.date, label: taskLabel(t), planned: 0 })
    return out
  }, [data])
  const everyone = [...data.people.map(p => p.userId), ...data.guests].sort((a, b) => who(a).localeCompare(who(b)))
  // Target vs actual per person, for the window's days up to today, per kind of work — packs of different steps
  // are never summed (filling 1,000 and dispatching the same 1,000 is not 2,000). Only counted lines score, so
  // today's open work and a missed count don't drag the % down; they show as 'not counted'. A crew line counts
  // in full for each of its people (Tahsin 2026-10-18).
  const scoreOf = (person: string) => {
    const mine = lines.filter(l => l.date <= data.today && l.people.includes(person))
    const steps = STEPS.map(st => {
      const w = mine.filter((l): l is Extract<Line, { kind: 'work' }> => l.kind === 'work' && l.step === st && l.done != null)
      return { st, target: w.reduce((a, l) => a + l.planned, 0), done: w.reduce((a, l) => a + (l.done ?? 0), 0), n: w.length }
    }).filter(x => x.n)
    const tasks = mine.filter(l => l.kind !== 'work')
    const open = mine.filter(l => l.kind === 'work' && l.done == null).length
    return { steps, tasks: { done: tasks.filter(t => t.done).length, of: tasks.length }, open }
  }
  const of = (person: string, d: string) => lines.filter(l => l.date === d && l.people.includes(person))
  const busyPeople = new Set(lines.flatMap(l => l.people))
  const groups = [
    ...data.teams.map(t => ({ id: t.id as string | null, name: t.name, ids: t.members })),
    { id: null, name: 'Others', ids: [...busyPeople].filter(u => !data.teams.some(t => t.members.includes(u))) },
  ].filter(g => g.ids.length)
  // Everyone else on the roster (and named guests) last, so + Add reaches anyone, not only the planned.
  const listed = new Set(groups.flatMap(g => g.ids))
  const rest = [...data.people.map(p => p.userId), ...data.guests].filter(u => !listed.has(u)).sort((a, b) => who(a).localeCompare(who(b)))
  if (rest.length) groups.push({ id: null, name: 'Nothing planned this week', ids: rest })
  // Printed wall chart: one person per page (the date header repeats on each), only people with work this
  // week — an empty page per idle person wastes paper (Tahsin 2026-10-18).
  const worksThisWeek = (id: string) => lines.some(l => l.people.includes(id))
  const q = search.trim().toLowerCase()
  const shown = q ? groups.map(g => ({ ...g, ids: g.ids.filter(id => who(id).toLowerCase().includes(q)) })).filter(g => g.ids.length) : groups
  const printed = shown.flatMap((g, gi) => g.ids.filter(worksThisWeek).map(id => ({ id, gi })))
  const lastPrinted = printed[printed.length - 1]?.id, lastGroup = printed[printed.length - 1]?.gi
  const capOf = (id: string, d: string) => data.hours.people.find(p => p.id === id)?.cap[data.dates.indexOf(d)] ?? 8
  const hoursOf = (id: string, d: string) => data.hours.people.find(p => p.id === id)?.hours[data.dates.indexOf(d)] ?? 0
  const bufferOf = (teamId: string | null, d: string) => data.buffers.find(b => b.teamId === teamId && b.weekday === new Date(`${d}T00:00:00Z`).getUTCDay())

  const run = async (key: string, fn: () => Promise<void>) => { setBusy(key); try { await fn() } finally { setBusy(null) } }
  const setWork = (l: Extract<Line, { kind: 'work' }>, doneUnits: number) => run(l.key, async () => {
    await onDone([{ ourSku: l.ourSku, step: l.step, date: l.date, doneUnits, person: l.person }])
    setTyped(t => { const n = { ...t }; delete n[l.key]; return n })
  })
  const allAsPlanned = (person: string, d: string) => run(`${person}|${d}`, async () => {
    const open = of(person, d).filter(l => (l.kind === 'work' ? l.done == null : l.units != null ? l.count == null : !l.done))
    const work = open.filter((l): l is Extract<Line, { kind: 'work' }> => l.kind === 'work')
    if (work.length) await onDone(work.map(l => ({ ourSku: l.ourSku, step: l.step, date: l.date, doneUnits: l.planned, person: l.person })))
    for (const t of open) if (t.kind !== 'work') await (t.units != null ? onTaskCount(t.id, t.units) : onTaskDone(t.id, true))
  })
  // Status = the plan grid's colours (cellTone): purple planned, green done, amber part done, red none done,
  // dashed grey = a past day not counted. Kind of work = the stripe on the left (Tahsin 2026-10-18).
  const tone = (l: Line) => {
    const t: Tone = l.kind === 'work'
      ? cellTone({ date: l.date, plannedUnits: l.planned, doneUnits: l.done, assignees: l.people } as Cell, data.today)
      : l.units != null ? cellTone({ date: l.date, plannedUnits: l.units, doneUnits: l.count, assignees: l.people } as Cell, data.today)
      : l.done ? 'met' : l.date < data.today ? 'nodone' : 'planned'
    return `${CARD_TONE[t]} border-l-4 ${l.kind === 'work' ? STEP_STRIPE[l.step] : TASK_STRIPE[l.kind]}`
  }
  const ctl = 'h-6 w-6 rounded-md border border-line text-[11px] font-bold disabled:opacity-40'
  type Work = Extract<Line, { kind: 'work' }>
  const workTone = (l: Work): Tone => cellTone({ date: l.date, plannedUnits: l.planned, doneUnits: l.done, assignees: l.people } as Cell, data.today)
  // A group's colour: the worst of its lines — any not counted reads as not counted, then part, all done = done.
  const groupTone = (ws: Work[], d: string): Tone => {
    if (d > data.today) return 'planned'
    if (ws.some(l => l.done == null)) return d < data.today ? 'nodone' : 'planned'
    const ts = ws.map(workTone)
    return ts.every(t => t === 'met') ? 'met' : ts.every(t => t === 'zero') ? 'zero' : 'under'
  }
  const DOT: Record<Tone, string> = { empty: 'bg-accent', planned: 'bg-accent', met: 'bg-good', under: 'bg-warn', zero: 'bg-bad', nodone: 'border border-dashed border-ink-soft bg-transparent' }
  const sums = (ws: Work[]) => {
    const c = ws.filter(l => l.done != null)
    return { plan: ws.reduce((a, l) => a + l.planned, 0), target: c.reduce((a, l) => a + l.planned, 0), done: c.reduce((a, l) => a + (l.done ?? 0), 0), counted: c.length, open: ws.length - c.length }
  }
  const pctTone = (p: number) => (p >= 100 ? 'text-good-ink' : p > 0 ? 'text-warn' : 'text-bad')
  // Each line counted as planned, for a group's ✓ all: only the ones not counted yet.
  const groupAll = (ws: Work[], key: string) => run(key, async () => {
    const open = ws.filter(l => l.done == null)
    if (open.length) await onDone(open.map(l => ({ ourSku: l.ourSku, step: l.step, date: l.date, doneUnits: l.planned, person: l.person })))
  })

  // One line's card: on the day (a line alone of its kind), in the printout (every line), and in a group's pop-up.
  const lineCard = (l: Line, id: string, extra = '') => {
    const others = l.people.filter(p => p !== id)
    const past = l.date <= data.today
    return (
      <div key={l.key} draggable onDragStart={dragFrom([l], id)} onDragEnd={() => { dragging.current = null; setDropAt(null) }}
        title="Drag to another person or day to move it (hold Option/Alt to copy)"
        className={`cursor-grab rounded-lg border px-1.5 py-1 active:cursor-grabbing ${tone(l)} ${extra} print:border-0 print:bg-transparent print:p-0`}>
        <div className={`${l.kind === 'order' ? 'font-bold' : l.kind === 'routine' ? 'italic' : ''}`}>
          <button type="button" title="Open it: change the target, the count or the people, move it to another day, or delete it" className="text-left hover:underline print:no-underline"
            onClick={e => {
              if (l.kind === 'work') onOpenCell(`${l.ourSku}|${l.step}|${l.date}`, e.currentTarget.getBoundingClientRect())
              else { const t = data.tasks.find(x => x.id === l.id); if (t) onOpenTask(t.date, t) }
            }}>{l.label}</button>
          {l.kind === 'work' && (l.planned > 0
            ? <b className="font-mono"> {l.done != null && past ? `${l.done.toLocaleString('en-IN')} / ` : ''}{l.planned.toLocaleString('en-IN')}</b>
            : <><b className="font-mono"> {(l.done ?? 0).toLocaleString('en-IN')}</b> <span className="text-[10px] text-ink-faint">not planned</span></>)}
          {l.kind !== 'work' && l.units != null && <b className="font-mono" title={taskTip({ task: l.label, units: l.units })}> {l.count != null && past ? `${l.count.toLocaleString('en-IN')} / ` : ''}{l.units.toLocaleString('en-IN')}</b>}
        </div>
        {others.length > 0 && <div className="text-[10px] text-accent-ink print:text-black">↔ with {others.map(who).join(', ')}{l.kind === 'work' ? ' · one count' : ''}</div>}
        {l.kind === 'work' && l.person && (() => {
          // A split line: this is their own share; the others on the same product and step that day have theirs.
          const c = data.products.find(r => r.ourSku === l.ourSku)?.steps.find(x => x.step === l.step)?.cells.find(x => x.date === l.date)
          const rest = (c?.shares ?? []).filter(x => x.person !== l.person)
          return rest.length ? <div className="text-[10px] text-ink-soft print:text-black">own count · also {rest.map(x => `${who(x.person)} ${x.plannedUnits.toLocaleString('en-IN')}`).join(', ')}</div> : null
        })()}
        <span className="mt-1 inline-flex gap-1 print:hidden">
          {([false, true] as const).map(cut => {
            const on = clip?.key === l.key && !!clip.cut === cut
            return (
              <button key={String(cut)} type="button" className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${on ? 'border-accent bg-accent text-white' : 'border-line bg-surface-solid text-accent-ink hover:border-accent'}`}
                title={on ? 'Click Paste where it goes. Click again to stop.' : cut ? 'Cut: then click Paste on another day or person to move it there' : 'Copy this line, then click Paste on another day or person to repeat it'}
                onClick={() => { setClip(on ? null : { ...l, cut }); if (!on) setGroup(null) }}>{on ? (cut ? 'Cut ✓' : 'Copied ✓') : cut ? '✂ Cut' : '⧉ Copy'}</button>
            )
          })}
        </span>
        {past && (
          <div className="mt-1 flex items-center gap-1 print:hidden">
            {!(l.kind === 'work' && l.planned === 0) && <button type="button" className={`${ctl} ${(l.kind === 'work' ? l.done != null && l.done >= l.planned : l.units != null ? l.count != null && l.count >= l.units : l.done) ? 'border-good bg-good text-white' : 'bg-surface-solid text-ink-soft hover:border-good'}`}
              disabled={busy === l.key} aria-label={`Done: ${l.label}`} title={l.kind === 'work' ? `Done as planned: count it as ${l.planned.toLocaleString('en-IN')}` : 'Mark the task done'}
              onClick={() => void (l.kind === 'work' ? setWork(l, l.planned) : l.units != null ? run(l.key, () => onTaskCount(l.id, l.units!)) : run(l.key, () => onTaskDone(l.id, true)))}>✓</button>}
            {l.kind !== 'work' && l.units != null && (
              <input inputMode="numeric" aria-label={`Partly done: ${l.label}`} title="Partly done: type how many were done, then Enter" placeholder="part"
                className="h-6 w-14 rounded-md border border-line bg-surface-solid px-1 text-right font-mono text-[11px] text-ink"
                value={typed[l.key] ?? (l.count != null && l.count > 0 && l.count < l.units ? String(l.count) : '')}
                onChange={e => setTyped(t => ({ ...t, [l.key]: sumTyping(e.target.value) }))}
                onBlur={e => { const v = sumOf(e.target.value); if (v != null && v !== l.count) void run(l.key, async () => { await onTaskCount(l.id, Math.max(0, Math.round(v))); setTyped(t => { const n = { ...t }; delete n[l.key]; return n }) }) }}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
            )}
            {l.kind === 'work' && (
              <input inputMode="numeric" aria-label={`Partly done: ${l.label}`} title="Partly done: type how many packs were done, then Enter" placeholder="part"
                className="h-6 w-14 rounded-md border border-line bg-surface-solid px-1 text-right font-mono text-[11px] text-ink"
                value={typed[l.key] ?? (l.done != null && l.done > 0 && (l.done < l.planned || l.planned === 0) ? String(l.done) : '')}
                onChange={e => setTyped(t => ({ ...t, [l.key]: sumTyping(e.target.value) }))}
                onBlur={e => { const v = sumOf(e.target.value); if (v != null && v !== l.done) void setWork(l, Math.max(0, Math.round(v))) }}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
            )}
            <button type="button" className={`${ctl} ${(l.kind === 'work' ? l.done === 0 : l.count === 0) ? 'border-bad bg-bad text-white' : 'bg-surface-solid text-ink-soft hover:border-bad'}`}
              disabled={busy === l.key} aria-label={`Not done: ${l.label}`} title={l.kind === 'work' ? 'Not done: count it as 0' : 'Mark the task not done'}
              onClick={() => void (l.kind === 'work' ? setWork(l, 0) : l.units != null ? run(l.key, () => onTaskCount(l.id, 0)) : run(l.key, () => onTaskDone(l.id, false)))}>✗</button>
          </div>
        )}
      </div>
    )
  }

  // 2+ lines of one kind of work on a person's day = one card (Tahsin 2026-10-18: less to read). Its total, a dot per
  // product, ✓ all; click opens the pop-up with each line and the usual controls. Screen only — the printout lists
  // every product, which the floor needs.
  const groupCard = (ws: Work[], id: string, d: string) => {
    const st = ws[0].step, t = sums(ws), key = `grp|${id}|${d}|${st}`
    const pct = d <= data.today && t.target ? Math.round(t.done / t.target * 100) : null
    const crew = [...new Set(ws.flatMap(l => l.people))].filter(p => p !== id)
    return (
      <div key={key} draggable onDragStart={dragFrom(ws, id)} onDragEnd={() => { dragging.current = null; setDropAt(null) }}
        title="Drag to another person or day to move all of these (hold Option/Alt to copy)"
        className={`cursor-grab rounded-lg border px-1.5 py-1 active:cursor-grabbing print:hidden ${CARD_TONE[groupTone(ws, d)]} border-l-4 ${STEP_STRIPE[st]}`}>
        <button type="button" className="text-left font-bold hover:underline" title="Open: each product, with its target, count, people, move and delete"
          onClick={() => setGroup({ person: id, date: d, step: st })}>{STEP_LABEL[st]} · {ws.length} products</button>
        <div className="font-mono font-bold">
          {d <= data.today && t.counted
            ? <>{t.done.toLocaleString('en-IN')} / {t.target.toLocaleString('en-IN')}{pct != null && <span className={pctTone(pct)}> · {pct}%</span>}</>
            : t.plan.toLocaleString('en-IN')}
          {d <= data.today && t.open > 0 && t.counted > 0 && <span className="font-sans text-[10px] font-normal text-ink-faint"> · {t.open} not counted</span>}
        </div>
        <div className="mt-0.5 flex flex-wrap gap-0.5" aria-hidden>
          {ws.map(l => <span key={l.key} className={`inline-block h-2 w-2 rounded-full ${DOT[workTone(l)]}`} title={`${l.label}: ${l.done != null && d <= data.today ? `${l.done.toLocaleString('en-IN')} / ` : ''}${l.planned.toLocaleString('en-IN')}`} />)}
        </div>
        {crew.length > 0 && <div className="text-[10px] text-accent-ink">↔ with {crew.map(who).join(', ')}</div>}
        <div className="mt-1 flex items-center gap-1">
          <button type="button" className="rounded-md border border-line bg-surface-solid px-1.5 py-0.5 text-[10px] font-bold text-accent-ink hover:border-accent"
            title="See and edit each product" onClick={() => setGroup({ person: id, date: d, step: st })}>Open ▸</button>
          {d <= data.today && t.open > 0 && (
            <button type="button" className="h-6 rounded-md border border-line bg-surface-solid px-1.5 text-[10px] font-bold text-ink-soft hover:border-good disabled:opacity-40" disabled={busy === key}
              title={`Count every product not counted yet as done as planned (${t.open})`} onClick={() => void groupAll(ws, key)}>✓ all</button>
          )}
        </div>
      </div>
    )
  }

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2 print:hidden">
        <p className="max-w-3xl text-xs text-ink-faint">
          <b>+ Add</b> gives someone a target or a task · click a line to change, move or delete it · <b>Needs someone</b> is work
          nobody is on · tick off with <b>✓</b>, a number, or <b>✗</b>. A line two people share is one target and one count.
          <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden">
            {([['planned', 'Planned / not counted yet'], ['met', 'Done'], ['under', 'Part done'], ['zero', 'None done'], ['nodone', 'Past, not counted']] as [Tone, string][]).map(([t, n]) => (
              <span key={t} className="inline-flex items-center gap-1"><span className={`inline-block h-3 w-4 rounded border ${CARD_TONE[t]}`} />{n}</span>
            ))}
            <span className="text-line">|</span>
            {(['filling_casing', 'stickering', 'batch_coding', 'grinding', 'mixing', 'making', 'dispatch'] as Step[]).map(st => (
              <span key={st} className="inline-flex items-center gap-1"><span className={`inline-block h-3 w-1 rounded-sm border-l-4 ${STEP_STRIPE[st]}`} />{STEP_LABEL[st]}</span>
            ))}
            <span className="inline-flex items-center gap-1"><span className={`inline-block h-3 w-1 rounded-sm border-l-4 ${TASK_STRIPE.routine}`} />Task</span>
            <span className="inline-flex items-center gap-1"><span className={`inline-block h-3 w-1 rounded-sm border-l-4 ${TASK_STRIPE.order}`} />Material order</span>
          </span>
        </p>
        {clip && (
          <div className="flex items-center gap-2 rounded-xl border border-accent bg-accent-soft px-3 py-1.5 text-xs text-accent-ink">
            <span>{clip.cut ? 'Cut' : 'Copied'} <b>{clip.label}</b>{clip.kind === 'work' && clip.planned > 0 ? ` · ${clip.planned.toLocaleString('en-IN')}` : ''} — click <b>{clip.cut ? 'Paste here' : 'Paste'}</b> {clip.cut ? 'where it goes' : 'on a day'}</span>
            <button type="button" className="font-bold hover:underline" title="Stop pasting: clears what you copied (Esc does the same)" onClick={() => setClip(null)}>Done</button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {/* Same window as the plan grid: moving it here moves it there too (Tahsin 2026-10-18). */}
          <div className="flex items-center gap-1" aria-label="Dates shown">
            <button type="button" className={btn} aria-label="Previous 7 days" title="Show the 7 days before" onClick={() => onStart(addDays(data.start, -7))}>‹</button>
            <input type="date" className="h-9 rounded-xl border border-line bg-surface-solid px-2 text-sm text-ink" aria-label="Start date" title="First day shown"
              value={data.start} onChange={e => e.target.value && onStart(e.target.value)} />
            <span className="px-1 font-display text-sm font-bold">→ {fmtDayMonth(data.dates[6])}</span>
            <button type="button" className={btn} aria-label="Next 7 days" title="Show the next 7 days" onClick={() => onStart(addDays(data.start, 7))}>›</button>
          </div>
          <button type="button" className={btn} title="Plan these 7 days from the open orders, with the people of last week or of the weekly rhythm — preview first (overtime, days off, what does not fit)" onClick={onLikeLastWeek}>Plan the week</button>
          <input type="search" aria-label="Find a person" placeholder="Find a person…" value={search}
            onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setSearch('') }}
            className="h-9 w-48 rounded-xl border border-line bg-surface-solid px-3 text-sm text-ink" />
          <button type="button" className={btnPrimary} title="The whole team's week on one landscape page: totals per kind of work, hours and overtime, days off, and what to watch (orders short, work nobody is on)" onClick={() => print('wall')}>Print weekly chart</button>
          <button type="button" className={btn} title="One page per person with every product line — only people with work this week" onClick={() => print('people')}>Print weekly plan by person</button>
        </div>
      </div>
      {printing === 'wall' && <WallChart data={data} lines={lines} who={who} groups={groups} unassigned={unassigned} capOf={capOf} hoursOf={hoursOf} />}
      {/* Scrolls in its own window-sized box so the day row stays pinned at its top (Tahsin 2026-10-18). */}
      <div className={`max-h-[calc(100vh-120px)] overflow-auto rounded-2xl border border-line bg-surface-solid print:max-h-none print:overflow-visible print:rounded-none print:border-0 ${printing === 'wall' ? 'print:hidden' : ''}`}>
        <div className="hidden items-baseline justify-between gap-2 border-b-2 border-black pb-1.5 print:flex">
          <h2 className="font-display text-lg font-bold">Weekly roster · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} {data.dates[6].slice(0, 4)}</h2>
          <span className="text-[11px]">Bold = place an order that day · italic = routine task · numbers are packs</span>
        </div>
        <table className="w-full min-w-[1100px] table-fixed border-separate border-spacing-0 text-[11.5px] leading-snug print:min-w-0 print:border-collapse print:text-[10px]">
          <thead><tr>
            <th className="sticky left-0 top-0 z-30 w-36 border-b border-r border-line bg-surface-solid p-2 text-left text-[11px] font-bold uppercase tracking-wide text-ink-faint print:static print:border-neutral-400 print:bg-neutral-100">Person</th>
            {data.dates.map(d => (
              <th key={d} className={`sticky top-0 z-20 border-b border-r border-line bg-surface-solid p-2 text-center print:static print:border-neutral-400 print:bg-neutral-100 ${d === data.today ? 'text-warn' : 'text-ink'}`}>
                <span className="text-[11px] font-bold uppercase tracking-wide">{fmtWeekday(d)}{d === data.today ? ' · today' : ''}</span>
                <b className="block font-display text-sm">{fmtDateMonth(d)}</b>
              </th>
            ))}
          </tr></thead>
          <tbody>
            {unassigned.length > 0 && !q && (
              <tr className="print:hidden">
                <td className="sticky left-0 z-10 border-b border-r border-line bg-warn-soft p-2 align-top">
                  <span className="font-display text-[13px] font-bold">Needs someone</span>
                  <span className="block text-[10px] text-ink-soft">{unassigned.length} planned, nobody on {unassigned.length > 1 ? 'them' : 'it'}</span>
                </td>
                {data.dates.map(d => (
                  <td key={d} className="border-b border-r border-line bg-warn-soft/40 p-1.5 align-top">
                    <div className="flex flex-col gap-1">
                      {unassigned.filter(u => u.date === d).map(u => (
                        <div key={u.key} className={`rounded-lg border border-l-4 border-dashed border-warn bg-surface-solid px-1.5 py-1 ${u.step ? STEP_STRIPE[u.step] : TASK_STRIPE.routine}`}>
                          <button type="button" title="Open it: change the target, add people, move it to another day or delete it" className="text-left hover:underline"
                            onClick={e => {
                              if (!u.taskId) onOpenCell(u.key, e.currentTarget.getBoundingClientRect())
                              else { const t = data.tasks.find(x => x.id === u.taskId); if (t) onOpenTask(t.date, t) }
                            }}>{u.label}</button>
                          {u.planned > 0 && <b className="font-mono"> {u.planned.toLocaleString('en-IN')}</b>}
                          <select aria-label={`Give ${u.label} to`} title="Pick a person: the line moves onto their card" value="" className="mt-1 block h-6 w-full rounded-md border border-line bg-surface-solid px-1 text-[11px] text-ink"
                            onChange={e => { const p = e.target.value; if (p) onGiveTo(u.taskId ? { taskId: u.taskId } : { key: u.key }, p) }}>
                            <option value="">Give to…</option>
                            {everyone.map(p => <option key={p} value={p}>{who(p)}</option>)}
                          </select>
                        </div>
                      ))}
                    </div>
                  </td>
                ))}
              </tr>
            )}
            {shown.map((g, gi) => [
              <tr key={`g-${g.name}`} className={g.ids.some(worksThisWeek) ? '' : 'print:hidden'}><td colSpan={8} className="border-b border-line bg-surface-alt px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-ink-faint print:border-neutral-400 print:bg-neutral-200 print:text-black">{g.name}</td></tr>,
              ...g.ids.map(id => (
                <tr key={id} className={!worksThisWeek(id) ? 'print:hidden' : id === lastPrinted && gi === lastGroup ? '' : 'print:break-after-page'}>
                  <td className="sticky left-0 z-10 border-b border-r border-line bg-surface-solid p-2 align-top print:static print:border-neutral-400">
                    <div className="font-display text-[13px] font-bold">{who(id)}</div>
                    {(sc => (sc.steps.length || sc.tasks.of || sc.open) ? (
                      <div className="mt-1 flex flex-col gap-0.5 text-[10px] leading-tight text-ink-soft print:hidden" title="Up to today, this window: counted lines only">
                        {sc.steps.map(x => {
                          const pct = x.target ? Math.round(x.done / x.target * 100) : null
                          return (
                            <div key={x.st} className={`border-l-2 pl-1 ${STEP_STRIPE[x.st]}`}>
                              {STEP_LABEL[x.st]}
                              <span className="block font-mono text-ink">{x.done.toLocaleString('en-IN')} / {x.target.toLocaleString('en-IN')}
                                {pct != null && <b className={pct >= 100 ? 'text-good-ink' : pct > 0 ? 'text-warn' : 'text-bad'}> · {pct}%</b>}</span>
                            </div>
                          )
                        })}
                        {sc.tasks.of > 0 && <div className={`border-l-2 pl-1 ${TASK_STRIPE.routine}`}>Tasks <span className="font-mono text-ink">{sc.tasks.done} / {sc.tasks.of}</span></div>}
                        {sc.open > 0 && <div className="italic text-ink-faint">{sc.open} not counted</div>}
                      </div>
                    ) : null)(scoreOf(id))}
                  </td>
                  {data.dates.map(d => {
                    const ls = of(id, d)
                    const off = !capOf(id, d) && !ls.length
                    const open = ls.filter(l => (l.kind === 'work' ? l.done == null : !l.done)).length
                    return (
                      <td key={d} {...dropZone(id, d)} className={`border-b border-r border-line p-1.5 align-top print:border-neutral-400 ${dropAt === `${id}|${d}` ? 'bg-accent-soft outline-2 -outline-offset-2 outline-dashed outline-accent' : off ? 'bg-surface-alt text-ink-faint' : d === data.today ? 'bg-warn-soft/30' : ''}`}>
                        {off ? (
                          <div className="flex items-center justify-between gap-1">
                            <span>Off</span>
                            {pasteBtn(id, d)}
                            <button type="button" className="text-[10px] font-bold text-accent-ink hover:underline print:hidden" title={`Give ${who(id)} a target or a task for ${fmtDayMonth(d)}, or record packs they did`} onClick={() => setAdding({ person: id, date: d })}>+ Add</button>
                          </div>
                        ) : (
                          <div className="flex flex-col gap-1">
                            {pasteBtn(id, d)}
                            {/* Work grouped by kind (a group of 2+ = one card on screen), then tasks. */}
                            {(() => {
                              const out: ReactNode[] = []
                              const work = ls.filter((l): l is Work => l.kind === 'work')
                              for (const st of STEPS) {
                                const ws = work.filter(l => l.step === st)
                                if (ws.length > 1) {
                                  out.push(groupCard(ws, id, d))
                                  out.push(...ws.map(l => lineCard(l, id, 'hidden print:block')))
                                } else out.push(...ws.map(l => lineCard(l, id)))
                              }
                              out.push(...ls.filter(l => l.kind !== 'work').map(l => lineCard(l, id)))
                              return out
                            })()}
                            {/* Printout: the day's total per kind of work (on screen the group cards carry it) — the name cell
                                sums the week. Today and earlier: done / target over counted lines; later days: the target. */}
                            {(() => {
                              const work = ls.filter((l): l is Extract<Line, { kind: 'work' }> => l.kind === 'work')
                              const rows = STEPS.map(st => {
                                const w = work.filter(l => l.step === st)
                                const c = w.filter(l => l.done != null)
                                return { st, n: w.length, plan: w.reduce((a, l) => a + l.planned, 0), target: c.reduce((a, l) => a + l.planned, 0), done: c.reduce((a, l) => a + (l.done ?? 0), 0), counted: c.length }
                              }).filter(x => x.n)
                              if (!rows.length) return null
                              return (
                                <div className="mt-0.5 hidden flex-col gap-0.5 border-t border-line pt-1 text-[10px] leading-tight print:flex print:border-neutral-400">
                                  {rows.map(x => {
                                    const pct = d <= data.today && x.target ? Math.round(x.done / x.target * 100) : null
                                    return (
                                      <div key={x.st} className={`border-l-2 pl-1 ${STEP_STRIPE[x.st]}`}>
                                        <span className="text-ink-soft print:text-black">{STEP_LABEL[x.st]}</span>{' '}
                                        {d <= data.today && x.counted
                                          ? <span className="font-mono font-bold">{x.done.toLocaleString('en-IN')} / {x.target.toLocaleString('en-IN')}
                                              {pct != null && <span className={pct >= 100 ? 'text-good-ink' : pct > 0 ? 'text-warn' : 'text-bad'}> · {pct}%</span>}</span>
                                          : <span className="font-mono font-bold">{x.plan.toLocaleString('en-IN')}</span>}
                                      </div>
                                    )
                                  })}
                                </div>
                              )
                            })()}
                            {bufferOf(g.id, d) && <span className="rounded-md border border-dashed border-line px-1 text-[10px] text-ink-soft print:border-neutral-500 print:text-black">+ {fmtHours(bufferOf(g.id, d)!.hours)} h buffer: ask the supervisor</span>}
                            {ls.length > 0 && (
                              <div className="flex items-center justify-between gap-1 text-[10px] text-ink-faint print:text-neutral-600">
                                {/* Hours against what the person works that day (HR hours / rhythm), so a manager sees who
                                    has room before giving more (Tahsin 2026-10-18). Over = red. */}
                                <span>
                                  <span className={hoursOf(id, d) > capOf(id, d) + 0.01 ? 'font-bold text-bad print:text-black' : ''}
                                    title={hoursOf(id, d) > capOf(id, d) + 0.01 ? `Over by ${fmtHours(hoursOf(id, d) - capOf(id, d))} h` : `${fmtHours(Math.max(0, capOf(id, d) - hoursOf(id, d)))} h free`}>
                                    ~{fmtHours(hoursOf(id, d))} / {fmtHours(capOf(id, d))} h{hoursOf(id, d) > capOf(id, d) + 0.01 ? (capOf(id, d) ? ' · over' : ' · day off') : ''}
                                  </span>
                                  {d <= data.today ? ` · ${open ? `${open} not counted` : 'all counted'}` : ''}
                                </span>
                                {d <= data.today && open > 0 && (
                                  <button type="button" className={`${btn} px-2 py-0.5 text-[10px] print:hidden`} title={`Everything ${who(id)} has not counted on ${fmtDayMonth(d)}: lines done as planned, tasks done`} disabled={busy === `${id}|${d}`} onClick={() => void allAsPlanned(id, d)}>✓ all</button>
                                )}
                              </div>
                            )}
                            {!ls.length && data.hours.people.some(p => p.id === id) && <span className="text-[10px] text-ink-faint print:hidden">{fmtHours(capOf(id, d))} h free</span>}
                            <button type="button" className="self-start text-[10px] font-bold text-accent-ink hover:underline print:hidden" onClick={() => setAdding({ person: id, date: d })}>+ Add</button>
                          </div>
                        )}
                      </td>
                    )
                  })}
                </tr>
              )),
            ])}
            {!groups.length && <tr><td colSpan={8} className="p-4 text-center text-ink-faint">No one has work on these days yet.</td></tr>}
            {groups.length > 0 && !shown.length && <tr><td colSpan={8} className="p-4 text-center text-ink-faint">No one matches “{search.trim()}”.</td></tr>}
          </tbody>
        </table>
      </div>
      {group && (() => {
        const ws = lines.filter((l): l is Work => l.kind === 'work' && l.date === group.date && l.step === group.step && l.people.includes(group.person))
        const t = sums(ws), key = `grp|${group.person}|${group.date}|${group.step}`
        const pct = group.date <= data.today && t.target ? Math.round(t.done / t.target * 100) : null
        return (
          <div className="fixed inset-0 z-40 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={() => setGroup(null)}>
            <div role="dialog" aria-label={`${STEP_LABEL[group.step]} for ${who(group.person)}`} className={`${popover} flex max-h-[85vh] w-full max-w-4xl flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}>
              <div className={`flex flex-wrap items-baseline justify-between gap-2 border-l-4 pl-2 ${STEP_STRIPE[group.step]}`}>
                <h2 className="font-display text-base font-bold">{STEP_LABEL[group.step]} · {who(group.person)} · {fmtDayMonth(group.date)}</h2>
                <span className="font-mono text-sm font-bold">
                  {group.date <= data.today && t.counted
                    ? <>{t.done.toLocaleString('en-IN')} / {t.target.toLocaleString('en-IN')}{pct != null && <span className={pctTone(pct)}> · {pct}%</span>}</>
                    : <>{t.plan.toLocaleString('en-IN')} planned</>}
                  {group.date <= data.today && t.open > 0 && <span className="font-sans text-xs font-normal text-ink-faint"> · {t.open} not counted</span>}
                </span>
              </div>
              {ws.length ? (
                <div className="grid grid-cols-1 gap-2 overflow-y-auto text-[12.5px] sm:grid-cols-2 lg:grid-cols-3">
                  {ws.map(l => lineCard(l, group.person, 'p-2'))}
                </div>
              ) : <p className="text-sm text-ink-faint">Nothing left here.</p>}
              <div className="flex flex-wrap items-center gap-2">
                {group.date <= data.today && t.open > 0 && (
                  <button type="button" className={btnPrimary} disabled={busy === key} title={`Count the ${t.open} not counted yet as done as planned`} onClick={() => void groupAll(ws, key)}>✓ All done as planned</button>
                )}
                <span className="text-xs text-ink-faint">Click a product's name to change its target or people, move it to another day, or delete it.</span>
                <button type="button" className={`${btn} ml-auto`} title="Close" onClick={() => setGroup(null)}>Close</button>
              </div>
            </div>
          </div>
        )
      })()}
      {adding && (
        <AddForPerson key={`${adding.person}|${adding.date}`} data={data} person={adding.person} name={who(adding.person)} date={adding.date}
          onClose={() => setAdding(null)}
          onWork={w => { setAdding(null); void onAddWork(w) }}
          onTask={t => { setAdding(null); void onAddTask(t) }} />
      )}
    </section>
  )
}
