import { useState } from 'react'
import type { Person, PlanTask } from './types'
import { fmtDayMonth } from './dates'
import PersonPicker from './PersonPicker'
import { btn, btnPrimary, eyebrow, field, popover } from './ui'

// Add or edit a task with no product (routine / material order) on one day, from the grid's Other tasks row.
// Saving a rhythm task takes it over, so a refill keeps it.
export default function TaskEditor({ date, task, people, guests, onSave, onDelete, onClose }: {
  date: string; task: PlanTask | null; people: Person[]; guests: string[]
  onSave: (t: { task: string; assignees: string[]; hours: number; done: boolean }) => void
  onDelete?: () => void; onClose: () => void
}) {
  const [v, setV] = useState({ task: task?.task ?? '', assignees: task?.assignees ?? [], hours: task?.hours ?? 1, done: task?.done ?? false })
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={onClose}>
      <form className={`${popover} flex w-full max-w-md flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}
        onSubmit={e => { e.preventDefault(); if (v.task.trim()) onSave(v) }}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-bold">{task ? 'Edit task' : 'New task'}</h2>
          <span className="text-xs text-ink-faint">{fmtDayMonth(date)}{task?.kind === 'order' ? ' · material order' : task?.fromRhythm ? ' · from the rhythm' : ''}</span>
        </div>
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Task
          <input autoFocus className={field} maxLength={120} value={v.task} placeholder="e.g. Clean the grinder" onChange={e => setV({ ...v, task: e.target.value })} />
        </label>
        {task?.neededBy && <span className="-mt-2 text-xs text-ink-soft">Needed by {fmtDayMonth(task.neededBy)}</span>}
        <label className={`flex w-28 flex-col gap-1 ${eyebrow}`}>Hours
          <input type="number" min={0} max={24} step={0.25} className={field} value={v.hours} onChange={e => setV({ ...v, hours: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
        <div className="flex flex-col gap-1.5"><span className={eyebrow}>People</span>
          <PersonPicker people={people} guests={guests} value={v.assignees} onChange={a => setV({ ...v, assignees: a })} />
        </div>
        {task && (
          <label className="inline-flex items-center gap-2 text-sm"><input type="checkbox" className="accent-accent" checked={v.done} onChange={e => setV({ ...v, done: e.target.checked })} /> Done</label>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={btnPrimary} disabled={!v.task.trim()}>{task ? 'Save' : 'Add'}</button>
          <button type="button" className={btn} onClick={onClose}>Cancel</button>
          {onDelete && <button type="button" className={`${btn} ml-auto text-bad`} onClick={onDelete}>Remove</button>}
        </div>
      </form>
    </div>
  )
}
