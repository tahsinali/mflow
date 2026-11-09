import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import type { DayCrew, DayOtherTask, DayTask } from './types'
import { addDays, fmtDayMonth } from './dates'
import { CrewHeading, TaskLine } from './DaySheet'
import { bySection } from './crew'
import { btn } from './ui'
import { taskLabel, taskTip } from './view'

// A floor worker's own assignments for a day. Read-only; the server only ever returns the caller's.
export default function MyDayPage() {
  const [date, setDate] = useState<string | null>(null)
  const [tasks, setTasks] = useState<DayTask[] | null>(null)
  const [other, setOther] = useState<DayOtherTask[]>([])
  const [crews, setCrews] = useState<DayCrew[]>([])
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    apiGet<{ date: string; tasks: DayTask[]; other?: DayOtherTask[]; crews?: DayCrew[] }>(`/planner/my-day${date ? `?date=${date}` : ''}`)
      .then(r => { if (live) { setTasks(r.tasks); setOther(r.other ?? []); setCrews(r.crews ?? []); setErr(null); if (!date) setDate(r.date) } })
      .catch(() => { if (live) setErr('Could not load your day.') })
    return () => { live = false }
  }, [date])
  return (
    <div className="mx-auto flex max-w-md flex-col gap-3 px-4 py-5">
      <h1 className="font-display text-xl font-bold tracking-tight">My day</h1>
      {date && (
        <div className="flex items-center gap-2">
          <button type="button" className={btn} aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>‹</button>
          <span className="flex-1 text-center font-display text-sm font-bold">{fmtDayMonth(date)}</span>
          <button type="button" className={btn} aria-label="Next day" onClick={() => setDate(addDays(date, 1))}>›</button>
        </div>
      )}
      {err && <p className="text-xs text-bad">{err}</p>}
      {tasks && (tasks.length + other.length
        ? <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4 text-sm shadow-sm backdrop-blur-lg">
            {bySection(tasks, crews).map((g, gi) => (
              <div key={gi} className="flex flex-col gap-1.5">
                {g.name && <span className="text-xs font-bold uppercase tracking-wide text-ink-soft"><CrewHeading name={g.name} people={g.people} /></span>}
                <ul className="flex list-disc flex-col gap-2 pl-5">{g.tasks.map((t, i) => <TaskLine key={i} t={t} inSection={!!g.name} />)}</ul>
              </div>
            ))}
            {other.length > 0 && (
              <ul className="flex list-disc flex-col gap-2 pl-5">
                {other.map(t => <li key={t.id} className={t.kind === 'order' ? 'font-bold' : 'italic'} title={taskTip(t)}>{taskLabel(t)}{t.units != null ? ` · target ${t.units.toLocaleString('en-IN')}${t.doneUnits != null ? ` · done ${t.doneUnits.toLocaleString('en-IN')}` : ''}` : t.done ? ' ✓' : ''}</li>)}
              </ul>
            )}
          </div>
        : <p className="rounded-2xl border border-line bg-surface p-4 text-sm text-ink-faint shadow-sm backdrop-blur-lg">Nothing planned for you on this day.</p>)}
    </div>
  )
}
