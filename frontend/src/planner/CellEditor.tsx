import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { STEP_LABEL, type Person, type PlannerRow, type Step } from './types'
import { fmtDay, fmtDayMonth, moveDays } from './dates'
import { cellOf } from './view'
import { btn, btnPrimary, eyebrow, numField, popover } from './ui'
import PersonPicker from './PersonPicker'

interface Props {
  row: PlannerRow; step: Step; date: string; today: string; people: Person[]; guests: string[]; anchor: DOMRect
  seed?: string   // a digit typed on the selected cell: Planned starts with it, ready to keep typing
  onSave: (v: { plannedUnits: number; doneUnits: number | null; assignees: string[] }) => void
  onMove?: (to: string) => void   // what is left of the line → another day (carry over / pull earlier)
  onClose: () => void
}

const digits = (s: string) => s.replace(/\D/g, '')

export default function CellEditor({ row, step, date, today, people, guests, anchor, seed, onSave, onMove, onClose }: Props) {
  const c = cellOf(row, step, date)
  const [planned, setPlanned] = useState(seed ?? (c?.plannedUnits ? String(c.plannedUnits) : ''))
  const [done, setDone] = useState(c?.doneUnits == null ? '' : String(c.doneUnits))
  const [who, setWho] = useState<string[]>(c?.assignees ?? [])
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
    onSave({ plannedUnits: Number(planned) || 0, doneUnits: done === '' ? null : Number(done), assignees: who })
  }
  // What a move takes: planned less done when counted, else the whole plan. Shipped dispatch follows its challans.
  const left = !c || c.shipped ? 0 : c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : c.plannedUnits
  const after = !!row.lastTarget && date > row.lastTarget
  const targets = row.sos.filter(s => s.target).sort((a, b) => a.target!.localeCompare(b.target!))

  return (
    <form ref={ref} onSubmit={submit} role="dialog" aria-label="Edit assignment" style={{ left: pos.left, top: pos.top }}
      className={`${popover} fixed z-50 flex w-[260px] flex-col gap-2.5 p-3.5 print:hidden`}>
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
      <label className={`flex flex-col gap-1 ${eyebrow}`}>Planned (units)
        <input className={numField} inputMode="numeric" placeholder="0" value={planned} onChange={e => setPlanned(digits(e.target.value))} />
      </label>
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
