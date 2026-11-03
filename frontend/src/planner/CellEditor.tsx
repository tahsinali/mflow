import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { STEP_LABEL, type Person, type PlannerRow, type Share, type Step } from './types'
import { fmtDay, fmtDayMonth, moveDays } from './dates'
import { cellOf, personName, poTarget, poTargetNote } from './view'
import { btn, btnPrimary, eyebrow, numField, popover } from './ui'
import PersonPicker from './PersonPicker'
import { sumOf, sumTyping } from './sum'

interface Props {
  row: PlannerRow; step: Step; date: string; today: string; people: Person[]; guests: string[]; anchor: DOMRect
  seed?: string   // a digit typed on the selected cell: Planned starts with it, ready to keep typing
  onSave: (v: { plannedUnits: number; doneUnits: number | null; assignees: string[]; shares?: Share[] }) => void
  onMove?: (to: string) => void   // what is left of the line → another day (carry over / pull earlier)
  onClose: () => void
}

// Digits and "+": a box adds up as you type ("24+24=" → 48); a sum left without "=" is added up on save (sum.ts).
const digits = (s: string) => sumTyping(s)
const num = (s: string) => sumOf(s) ?? 0

export default function CellEditor({ row, step, date, today, people, guests, anchor, seed, onSave, onMove, onClose }: Props) {
  const c = cellOf(row, step, date)
  // No plan yet: start from what the POs need (editable). A typed digit or an existing plan wins.
  const po = seed == null && !c?.plannedUnits ? poTarget(row, step, date, today) : null
  const [planned, setPlanned] = useState(seed ?? (c?.plannedUnits ? String(c.plannedUnits) : po ? String(po.units) : ''))
  const [done, setDone] = useState(c?.doneUnits == null ? '' : String(c.doneUnits))
  const [who, setWho] = useState<string[]>(c?.assignees ?? [])
  // Split by person (Tahsin 2026-10-18): each person's own target and count. null = one shared line.
  type Row = { person: string; planned: string; done: string }
  const [split, setSplit] = useState<Row[] | null>(c?.shares?.length ? c.shares.map(x => ({ person: x.person, planned: String(x.plannedUnits), done: x.doneUnits == null ? '' : String(x.doneUnits) })) : null)
  const names = new Map(people.map(p => [p.userId, p.name]))
  const splitIt = () => {
    // Even shares of the plan (the first takes the remainder); a count already entered stays with the first person.
    const n = Math.max(1, who.length), total = num(planned), each = Math.floor(total / n)
    setSplit(who.map((p, i) => ({ person: p, planned: String(i === 0 ? total - each * (n - 1) : each), done: i === 0 ? done : '' })))
  }
  const ref = useRef<HTMLFormElement>(null)
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 6 })

  // Open under the cell, or above it when there is no room; never off-screen.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth, h = el.offsetHeight
    setPos({
      left: Math.min(window.innerWidth - w - 12, Math.max(12, anchor.left)),
      top: anchor.bottom + 6 + h > window.innerHeight ? Math.max(12, anchor.top - h - 6) : anchor.bottom + 6,
    })
    const first = el.querySelector<HTMLInputElement>('input')
    first?.focus()
    // A typed digit keeps going (caret at the end); otherwise select the count so typing replaces it.
    if (first && seed != null) first.setSelectionRange(first.value.length, first.value.length); else first?.select()
  }, [anchor])

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose() }
    document.addEventListener('keydown', key, true)
    document.addEventListener('mousedown', down)
    return () => { document.removeEventListener('keydown', key, true); document.removeEventListener('mousedown', down) }
  }, [onClose])

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (split) {
      const shares = split.map(x => ({ person: x.person, plannedUnits: num(x.planned), doneUnits: sumOf(x.done) }))
      const counted = shares.filter(x => x.doneUnits != null)
      onSave({ plannedUnits: shares.reduce((a, x) => a + x.plannedUnits, 0), doneUnits: counted.length ? counted.reduce((a, x) => a + (x.doneUnits ?? 0), 0) : null, assignees: shares.map(x => x.person), shares })
      return
    }
    onSave({ plannedUnits: num(planned), doneUnits: sumOf(done), assignees: who })
  }
  // What a move takes: planned less done when counted, else the whole plan. Shipped dispatch follows its challans.
  const left = !c || c.shipped ? 0 : c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : c.plannedUnits
  const after = !!row.lastTarget && date > row.lastTarget
  const targets = row.sos.filter(s => s.target).sort((a, b) => a.target!.localeCompare(b.target!))

  return (
    <form ref={ref} onSubmit={submit} role="dialog" aria-label="Edit assignment" style={{ left: pos.left, top: pos.top }}
      className={`${popover} fixed z-50 flex ${split ? 'w-[340px]' : 'w-[260px]'} flex-col gap-2.5 p-3.5 print:hidden`}>
      <div>
        <div className="font-display text-sm font-bold">{STEP_LABEL[step]} · {fmtDayMonth(date)}</div>
        <div className="text-xs text-ink-faint">{row.displayName}{after ? ' · after every dispatch target' : ''}</div>
      </div>
      {/* The product's dispatch targets, as the same red flags the grid shows — the editor covers the row,
          so without these you'd set a day's plan blind. The flag on this cell's own day is ringed. */}
      {targets.length > 0 && (
        <div className="flex flex-wrap gap-0.5" aria-label="Dispatch targets for this product">
          {targets.map(s => (
            <span key={s.key} className={`planner-flag ${s.missed ? 'missed' : ''} ${s.target === date ? 'ring-2 ring-ink ring-offset-1 ring-offset-surface-solid' : ''}`}>
              ⚑ {s.brand} · {s.units} · {fmtDay(s.target!)}{s.missed ? ' · missed' : ''}
            </span>
          ))}
        </div>
      )}
      {split ? (
        <div className="flex flex-col gap-1.5">
          <span className={eyebrow}>Split by person · each their own target{date <= today ? ' and count' : ''}</span>
          {split.map((x, i) => (
            <div key={x.person} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-sm font-bold">{personName(x.person, names)}</span>
              <input className={`${numField} w-20 !text-sm`} inputMode="numeric" aria-label={`Target for ${personName(x.person, names)}`} placeholder="0" value={x.planned}
                onChange={e => setSplit(split.map((y, j) => (j === i ? { ...y, planned: digits(e.target.value) } : y)))} />
              {date <= today && <input className={`${numField} w-20 !text-sm`} inputMode="numeric" aria-label={`Done by ${personName(x.person, names)}`} placeholder="done" value={x.done}
                onChange={e => setSplit(split.map((y, j) => (j === i ? { ...y, done: digits(e.target.value) } : y)))} />}
              <button type="button" className="text-ink-faint hover:text-bad" title={`Take ${personName(x.person, names)} off this line`} onClick={() => setSplit(split.filter((_, j) => j !== i))}>×</button>
            </div>
          ))}
          <span className="text-xs text-ink-soft">Line total <b className="font-mono">{split.reduce((a, x) => a + num(x.planned), 0).toLocaleString('en-IN')}</b></span>
          <PersonPicker people={people} guests={guests} value={[]} onChange={v => { const add = v.filter(p => !split.some(x => x.person === p)); if (add.length) setSplit([...split, ...add.map(p => ({ person: p, planned: '', done: '' }))]) }} />
        </div>
      ) : (<>
      <label className={`flex flex-col gap-1 ${eyebrow}`}>Planned (units)
        <input className={numField} inputMode="numeric" placeholder="0" value={planned} onChange={e => setPlanned(digits(e.target.value))} />
      </label>
      {po && planned === String(po.units) && <span className="-mt-1.5 text-xs text-ink-soft">{poTargetNote(po, fmtDayMonth)}</span>}
      {date <= today && (c?.shipped ? (
        // Recorded dispatches are the actual; a typed count would never show, so there is none to type.
        <div className="flex flex-col gap-1">
          <span className={eyebrow}>Actually shipped</span>
          <span className="font-mono text-base font-bold">{(c.doneUnits ?? 0).toLocaleString('en-IN')}</span>
          <span className="text-xs text-ink-soft">From the recorded dispatches{c.movedFrom?.length ? ` · planned ${c.movedFrom.map(m => fmtDayMonth(m.date)).join(', ')}; saving moves that plan here` : ''}.</span>
        </div>
      ) : (
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Actually done
          <input className={numField} inputMode="numeric" placeholder="not entered yet" value={done} onChange={e => setDone(digits(e.target.value))} />
        </label>
      ))}
      <div className={eyebrow}>Assigned to</div>
      <PersonPicker people={people} guests={guests} value={who} onChange={setWho} />
      {who.length > 1 && step !== 'dispatch' && !c?.shipped && (
        <button type="button" className="self-start text-xs font-bold text-accent-ink underline" title="Give each person their own target and count instead of one shared count (hand work side by side)" onClick={splitIt}>Split by person</button>
      )}
      </>)}
      {onMove && left > 0 && (
        <label className={`flex flex-col gap-1 ${eyebrow}`}>{c?.doneUnits != null ? `Move what's left (${left.toLocaleString('en-IN')}) to` : 'Move to another day'}
          <select className="rounded-lg border border-line bg-surface-solid px-2 py-1 text-xs normal-case text-ink" title="Moves what is left to that day, adding to anything already planned there; the people go with it" value=""
            onChange={e => { if (e.target.value) onMove(e.target.value) }}>
            <option value="">Pick a day…</option>
            {moveDays(today, date).map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === today ? ' · today' : ''}</option>)}
          </select>
        </label>
      )}
      <div className="flex justify-end gap-2">
        {/* Delete (was Clear) removes the plan and the people but KEEPS an entered actual, exactly like bulk Clear
            (Task 12). An actual is history; to correct one, edit the "Actually done" box instead. */}
        <button type="button" onClick={() => onSave({ plannedUnits: 0, doneUnits: c?.doneUnits ?? null, assignees: [] })}
          className={`${btn} text-bad`} title="Removes the plan and the people; a count already entered stays">Delete</button>
        <button type="submit" className={btnPrimary} title="Save and close">Done</button>
      </div>
    </form>
  )
}
