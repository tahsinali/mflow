import { useState } from 'react'
import type { Person, PlanTask } from './types'
import { fmtDayMonth, moveDays } from './dates'
import PersonPicker from './PersonPicker'
import NumberField from './NumberField'
import { sumOf, sumTyping } from './sum'
import { btn, btnPrimary, eyebrow, field, popover } from './ui'
import { taskTip } from './view'

// Add or edit a task with no product (routine / material order) on one day, from the grid's Other tasks row.
// Saving a rhythm task takes it over, so a refill keeps it.
export default function TaskEditor({ date, today, task, people, guests, onSave, onDelete, onClose }: {
  date: string; today: string; task: PlanTask | null; people: Person[]; guests: string[]
  onSave: (t: { task: string; assignees: string[]; hours: number; done: boolean; date: string; units?: number | null; doneUnits?: number | null }) => void
  onDelete?: () => void; onClose: () => void
}) {
  const [v, setV] = useState({ task: task?.task ?? '', assignees: task?.assignees ?? [], hours: task?.hours ?? 1, done: task?.done ?? false, date })
  // A counted task (Stickering / Batch-coding): a target and an actual, like a product line — not a tick.
  const counted = task?.units != null
  const [target, setTarget] = useState(task?.units ?? 0)
  const [actual, setActual] = useState(task?.doneUnits == null ? '' : String(task.doneUnits))
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={onClose}>
      <form className={`${popover} flex w-full max-w-md flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}
        onSubmit={e => {
          e.preventDefault()
          if (!v.task.trim()) return
          const a = sumOf(actual)   // "24+24" adds up (sum.ts)
          onSave(counted ? { ...v, units: target, doneUnits: a == null ? null : Math.max(0, Math.round(a)) } : v)
        }}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-bold">{task ? 'Edit task' : 'New task'}</h2>
          <span className="text-xs text-ink-faint">{fmtDayMonth(date)}{task?.kind === 'order' ? ' · material order' : task?.fromRhythm ? ' · from the rhythm' : ''}</span>
        </div>
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Task
          <input autoFocus className={field} maxLength={120} value={v.task} placeholder="e.g. Clean the grinder" onChange={e => setV({ ...v, task: e.target.value })} />
        </label>
        {task?.neededBy && <span className="-mt-2 text-xs text-ink-soft">Needed by {fmtDayMonth(task.neededBy)}</span>}
        <label className={`flex w-28 flex-col gap-1 ${eyebrow}`}>Hours
          <NumberField min={0} max={24} step={0.25} className={field} value={v.hours} onValue={n => setV(x => ({ ...x, hours: n }))} />
        </label>
        <div className="flex flex-col gap-1.5"><span className={eyebrow}>People</span>
          <PersonPicker people={people} guests={guests} value={v.assignees} onChange={a => setV({ ...v, assignees: a })} />
        </div>
        {/* Move: carry an unfinished task over, or pull it earlier (Tahsin 2026-10-18). Saves with Save. */}
        {task && (
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Day
            <select className={`${field} normal-case`} title="Move the task to another day (saves with Save)" value={v.date} onChange={e => setV({ ...v, date: e.target.value })}>
              <option value={date}>{fmtDayMonth(date)} (as now)</option>
              {moveDays(today, date).map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === today ? ' · today' : ''}</option>)}
            </select>
          </label>
        )}
        {counted && (
          <div className="flex flex-wrap gap-3">
            <label className={`flex w-32 flex-col gap-1 ${eyebrow}`} title={taskTip(task!)}>Target
              <NumberField min={0} step={1} className={field} value={target} onValue={n => setTarget(Math.max(0, Math.round(n)))} />
            </label>
            <label className={`flex w-32 flex-col gap-1 ${eyebrow}`} title="How many were actually done. Leave blank until counted.">Actual
              <input inputMode="numeric" className={field} placeholder="not entered yet" value={actual} onChange={e => setActual(sumTyping(e.target.value))} />
            </label>
          </div>
        )}
        {task && !counted && (
          <label className="inline-flex items-center gap-2 text-sm"><input type="checkbox" className="accent-accent" checked={v.done} onChange={e => setV({ ...v, done: e.target.checked })} /> Done</label>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={btnPrimary} disabled={!v.task.trim()} title={v.task.trim() ? 'Save and close' : 'Type the task first'}>{task ? 'Save' : 'Add'}</button>
          <button type="button" className={btn} title="Close without saving" onClick={onClose}>Cancel</button>
          {onDelete && <button type="button" className={`${btn} ml-auto text-bad`} title="Delete this task for everyone on it" onClick={onDelete}>Delete</button>}
        </div>
      </form>
    </div>
  )
}
