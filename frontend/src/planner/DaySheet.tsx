import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { STEP_LABEL, type DaySheetPerson, type DayTask } from './types'
import { fmtDayMonth } from './dates'
import { btnPrimary, field } from './ui'

export function TaskLine({ t }: { t: DayTask }) {
  return (
    <li><b className="font-mono">{t.plannedUnits}</b> · {STEP_LABEL[t.step]} <span className="text-ink-soft print:text-black">— {t.displayName}{t.with.length ? ` (with ${t.with.join(', ')})` : ''}</span></li>
  )
}

interface Props { dates: string[]; today: string; date: string; onDate: (d: string) => void }

// The same plan read by person. Everyone shows on screen; people with no work don't print.
export default function DaySheet({ dates, today, date, onDate }: Props) {
  const [people, setPeople] = useState<DaySheetPerson[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setPeople(null)
    apiGet<{ people: DaySheetPerson[] }>(`/planner/day-sheet?date=${date}`)
      .then(r => { if (live) { setPeople(r.people); setErr(null) } })
      .catch(() => { if (live) setErr('Could not load the day sheet.') })
    return () => { live = false }
  }, [date])
  const options = dates.includes(date) ? dates : [date, ...dates]
  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-2.5">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight">Day sheet · {fmtDayMonth(date)} {date.slice(0, 4)}</h2>
          <p className="text-xs text-ink-faint print:hidden">One card per person. Hand it out at the start of the shift.</p>
        </div>
        <div className="flex gap-2 print:hidden">
          <select className={field} aria-label="Day" value={date} onChange={e => onDate(e.target.value)}>
            {options.map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === today ? ' (today)' : ''}</option>)}
          </select>
          <button type="button" className={btnPrimary} onClick={() => window.print()}>Print day sheet</button>
        </div>
      </div>
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
      {!people && !err && <p className="mt-3 text-sm text-ink-soft">Loading…</p>}
      <div className="mt-3.5 grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3.5">
        {people?.map(p => (
          <div key={p.userId} className={`day-card flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface p-3.5 shadow-sm backdrop-blur-lg ${p.tasks.length ? '' : 'empty text-ink-faint print:hidden'}`}>
            <h3 className="m-0 flex justify-between gap-2 font-display text-base font-bold">
              <span>{p.name}{p.guest && <span className="ml-1.5 font-sans text-[10px] font-medium text-ink-faint print:text-black">not in MFlow</span>}</span> <small className="font-sans text-xs font-medium text-ink-soft print:text-black">{p.tasks.length ? `${p.tasks.length} task${p.tasks.length > 1 ? 's' : ''}` : 'no work planned'}</small>
            </h3>
            {p.tasks.length > 0 && <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-[18px] text-[13px]">{p.tasks.map((t, i) => <TaskLine key={i} t={t} />)}</ol>}
          </div>
        ))}
      </div>
      <div className="mt-2 hidden gap-10 text-xs print:flex">
        <span className="min-w-[180px] border-t border-black pt-1">Planned by</span>
        <span className="min-w-[180px] border-t border-black pt-1">Supervisor</span>
      </div>
    </section>
  )
}
