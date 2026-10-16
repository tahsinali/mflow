import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { PlannerResponse, PlanTask } from './types'
import { fmtDay, fmtDayMonth } from './dates'
import { fmtHours, personName } from './view'
import PersonPicker from './PersonPicker'
import { btn, btnPrimary, eyebrow, field } from './ui'

// Tasks with no product on the shown days: routine ones from the rhythm, material orders from a ticked box,
// and any added here. They print on the assignees' day sheets. Editing a rhythm task keeps it on a refill.
export default function OtherTasks({ data, onAdd, onSave, onDelete }: {
  data: PlannerResponse
  onAdd: (t: { date: string; task: string; assignees: string[]; hours: number }) => void
  onSave: (t: PlanTask) => void
  onDelete: (id: string) => void
}) {
  const names = new Map(data.people.map(p => [p.userId, p.name]))
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState({ date: data.dates.includes(data.today) ? data.today : data.dates[0], task: '', assignees: [] as string[], hours: 1 })
  return (
    <section className="rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg print:hidden" aria-label="Other tasks">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-base font-bold">Other tasks</h2>
          <p className="text-xs text-ink-faint">Routine tasks from the rhythm, material orders from a ticked Raw / Pack box, and anything added here. They print on day sheets.</p>
        </div>
        {!adding && <button type="button" className={btn} onClick={() => setAdding(true)}>+ Add task</button>}
      </div>
      {adding && (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (draft.task.trim()) { onAdd(draft); setAdding(false); setDraft(d => ({ ...d, task: '', assignees: [] })) } }}>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Day
            <select className={field} value={draft.date} onChange={e => setDraft(d => ({ ...d, date: e.target.value }))}>
              {data.dates.map(d => <option key={d} value={d}>{fmtDay(d)}</option>)}
            </select>
          </label>
          <label className={`flex flex-1 flex-col gap-1 ${eyebrow}`}>Task
            <input className={`${field} min-w-[200px]`} value={draft.task} maxLength={120} placeholder="e.g. Clean the grinder" onChange={e => setDraft(d => ({ ...d, task: e.target.value }))} />
          </label>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Hours
            <input type="number" min={0} max={24} step={0.5} className={`${field} w-20`} value={draft.hours} onChange={e => setDraft(d => ({ ...d, hours: Number(e.target.value) || 0 }))} />
          </label>
          <div className="min-w-[220px]"><PersonPicker people={data.people} guests={data.guests} value={draft.assignees} onChange={a => setDraft(d => ({ ...d, assignees: a }))} /></div>
          <button type="submit" className={btnPrimary}>Add</button>
          <button type="button" className={btn} onClick={() => setAdding(false)}>Cancel</button>
        </form>
      )}
      {data.tasks.length > 0 ? (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead><tr className={eyebrow}><th className="py-1 text-left">Day</th><th className="text-left">Task</th><th className="text-left">Who</th><th className="text-left">Hours</th><th className="text-left">From</th><th className="text-left">Done</th><th /></tr></thead>
            <tbody>
              {data.tasks.map(t => (
                <tr key={t.id} className="border-t border-line-soft">
                  <td className="py-1.5 pr-2 whitespace-nowrap">{fmtDay(t.date)}</td>
                  <td className="pr-2">
                    <input className={`${field} w-full min-w-[180px] ${t.kind === 'order' ? 'font-bold' : ''}`} defaultValue={t.task} aria-label="Task"
                      onBlur={e => { const v = e.target.value.trim(); if (v && v !== t.task) onSave({ ...t, task: v }) }} />
                    {t.neededBy && <span className="text-[11px] text-ink-faint">needed by {fmtDayMonth(t.neededBy)}</span>}
                  </td>
                  <td className="pr-2">{t.assignees.length ? t.assignees.map(a => personName(a, names)).join(', ') : <span className="text-bad">nobody</span>}</td>
                  <td className="pr-2 font-mono">{fmtHours(t.hours)}</td>
                  <td className="pr-2 text-xs text-ink-soft">{t.kind === 'order' ? 'material box' : t.fromRhythm ? 'rhythm' : 'added'}</td>
                  <td><input type="checkbox" className="accent-accent" checked={t.done} aria-label="Done" onChange={e => onSave({ ...t, done: e.target.checked })} /></td>
                  <td><button type="button" className="rounded-lg p-1 text-ink-faint hover:text-bad" aria-label="Remove task" onClick={() => onDelete(t.id)}><Trash2 className="h-4 w-4" /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="mt-2 text-xs text-ink-faint">No other tasks on these days.</p>}
    </section>
  )
}
