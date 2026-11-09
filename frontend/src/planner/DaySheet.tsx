import { useEffect, useState } from 'react'
import { apiGet, apiPatch } from '../api/client'
import { STEP_LABEL, type DaySheetPerson, type DayTask } from './types'
import { fmtDayMonth } from './dates'
import { errorText, fmtHours, taskLabel, taskTip } from './view'
import { btn, btnPrimary, field } from './ui'
import { bySection, shareNote } from './crew'

export function TaskLine({ t, inSection = false }: { t: DayTask; inSection?: boolean }) {
  const note = shareNote(t)
  return (
    <li><b className="font-mono">{t.plannedUnits}</b> · {inSection ? <span>{t.displayName}</span> : <>{STEP_LABEL[t.step]} <span className="text-ink-soft print:text-black">— {t.displayName}</span></>}<span className="text-ink-soft print:text-black">{t.with.length ? ` (with ${t.with.join(', ')})` : ''}</span>
      {note && <span className="block text-[11px] text-ink-soft">{note}</span>}</li>
  )
}

/** A section's heading on a worker's sheet: its name and everyone on its crew. */
export function CrewHeading({ name, people }: { name: string; people: string[] }) {
  return <>{name}{people.length > 1 ? <span className="font-normal text-ink-soft print:text-black"> · crew: {people.join(', ')}</span> : null}</>
}

interface Props { dates: string[]; today: string; date: string; onDate: (d: string) => void }
const cellId = (t: DayTask) => `${t.ourSku}|${t.step}|${t.date}`

// The same plan read by person, printed as the daily count sheet: each line has a tick box, the planned count,
// a blank for the count done and the estimated hours; routine tasks and material orders follow. Everyone shows
// on screen; people with no work don't print, and neither do people unticked here.
// Counts come back on the week board, not here.
export default function DaySheet({ dates, today, date, onDate }: Props) {
  const [people, setPeople] = useState<DaySheetPerson[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  // Kept as the people LEFT OUT, so a new day (or a newly planned person) prints by default.
  const [skipped, setSkipped] = useState<Set<string>>(new Set())
  const [n, setN] = useState(0)   // reload trigger
  useEffect(() => {
    let live = true
    setPeople(null)
    apiGet<{ people: DaySheetPerson[] }>(`/planner/day-sheet?date=${date}`)
      .then(r => { if (live) { setPeople(r.people); setErr(null) } })
      .catch(() => { if (live) setErr('Could not load the day sheet.') })
    return () => { live = false }
  }, [date, n])
  const options = dates.includes(date) ? dates : [date, ...dates]
  const has = (p: DaySheetPerson) => p.tasks.length + p.other.length > 0
  const working = people?.filter(has) ?? []
  const printing = working.filter(p => !skipped.has(p.userId)).length
  const toggle = (id: string, on: boolean) => setSkipped(s => { const x = new Set(s); if (on) x.delete(id); else x.add(id); return x })

  const tickTask = async (id: string, done: boolean) => {
    try { await apiPatch(`/planner/tasks/${id}/done`, { done }); setN(x => x + 1) } catch (e) { setErr(errorText(e)) }
  }

  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-2.5">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight">Day sheet · {fmtDayMonth(date)} {date.slice(0, 4)}</h2>
          <p className="text-xs text-ink-faint print:hidden">One card per person. Hand it out at the start of the shift; collect the counts at the end.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {working.length > 0 && (
            <span className="flex items-center gap-1.5 text-xs text-ink-soft">
              Printing {printing} of {working.length}
              <button type="button" className={btn} onClick={() => setSkipped(new Set())}>All</button>
              <button type="button" className={btn} onClick={() => setSkipped(new Set(working.map(p => p.userId)))}>None</button>
            </span>
          )}
          <select className={field} aria-label="Day" value={date} onChange={e => onDate(e.target.value)}>
            {options.map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === today ? ' (today)' : ''}</option>)}
          </select>
          <button type="button" className={btnPrimary} disabled={working.length > 0 && printing === 0} onClick={() => window.print()}>Print Task Sheet</button>
        </div>
      </div>
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
      {!people && !err && <p className="mt-3 text-sm text-ink-soft">Loading…</p>}
      <div className="mt-3.5 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3.5">
        {people?.map(p => {
          const on = has(p) && !skipped.has(p.userId)
          const total = p.tasks.reduce((a, t) => a + t.hours, 0) + p.other.reduce((a, t) => a + t.hours, 0)
          return (
          <div key={p.userId} className={`day-card flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface p-3.5 shadow-sm backdrop-blur-lg ${on ? '' : 'print:hidden'} ${has(p) ? (on ? '' : 'opacity-50') : 'empty text-ink-faint'}`}>
            <h3 className="m-0 flex justify-between gap-2 font-display text-base font-bold">
              <span className="flex items-center gap-2">
                {has(p) && <input type="checkbox" className="accent-accent print:hidden" aria-label={`Print ${p.name}`} checked={on} onChange={e => toggle(p.userId, e.target.checked)} />}
                <span>{p.name}{p.guest && <span className="ml-1.5 font-sans text-[10px] font-medium text-ink-faint print:text-black">not in MFlow</span>}</span>
              </span>
              <small className="font-sans text-xs font-medium text-ink-soft print:text-black">{has(p) ? `~${fmtHours(total)} h planned` : 'no work planned'}</small>
            </h3>
            {has(p) && (
              <table className="w-full text-[13px] tabular-nums">
                <thead><tr className="text-[10px] uppercase tracking-wide text-ink-faint print:text-black">
                  <th className="w-5" /><th className="text-left">Task</th><th className="text-right">Plan</th><th className="text-right">Done</th><th className="text-right">~h</th>
                </tr></thead>
                <tbody>
                  {bySection(p.tasks, p.crews).flatMap(g => [
                    ...(g.name ? [
                      <tr key={`sec-${g.section}`} className="border-t-2 border-line">
                        <td colSpan={5} className="pt-1.5 text-[11px] font-bold uppercase tracking-wide text-ink-soft print:text-black"><CrewHeading name={g.name} people={g.people} /></td>
                      </tr>,
                    ] : []),
                    ...g.tasks.map(t => (
                    <tr key={cellId(t)} className="border-t border-line-soft align-top">
                      <td className="py-1"><span className="inline-block h-3.5 w-3.5 rounded-sm border-[1.5px] border-ink print:border-black" /></td>
                      <td className="py-1 pr-1">{g.name ? '' : `${STEP_LABEL[t.step]} · `}<b>{t.displayName}</b>
                        {shareNote(t) && <span className="block text-[11px] text-ink-soft print:text-black">{shareNote(t)}</span>}
                        {t.with.length ? <span className="block text-[11px] text-ink-soft print:text-black">with {t.with.join(', ')}</span> : null}</td>
                      <td className="py-1 text-right font-mono font-bold">{t.plannedUnits.toLocaleString('en-IN')}</td>
                      <td className="py-1 pl-1 text-right">
                        {t.doneUnits != null ? <span className="font-mono">{t.doneUnits.toLocaleString('en-IN')}</span>
                          : <span className="inline-block h-4 w-14 border-b border-ink print:border-black" />}
                      </td>
                      <td className="w-9 py-1 pl-1.5 text-right font-mono text-ink-soft print:text-black">{t.hours ? fmtHours(t.hours) : ''}</td>
                    </tr>
                  )),
                    // Stickering / batch-coding: the day's total closes the group.
                    ...((g.section === 'stickering' || g.section === 'batch_coding') && g.tasks.length > 1 ? [
                      <tr key={`total-${g.section}`} className="border-t border-line">
                        <td /><td className="py-1 font-bold">Total {g.name?.toLowerCase()}</td>
                        <td className="py-1 text-right font-mono font-bold">{g.tasks.reduce((a, t) => a + t.plannedUnits, 0).toLocaleString('en-IN')}</td>
                        <td /><td className="py-1 text-right font-mono text-ink-soft print:text-black">{fmtHours(g.tasks.reduce((a, t) => a + t.hours, 0))}</td>
                      </tr>,
                    ] : []),
                  ])}
                  {p.other.map(t => (
                    <tr key={t.id} className="border-t border-line-soft align-top">
                      <td className="py-1"><input type="checkbox" className="accent-accent print:hidden" checked={t.done} aria-label={`Done: ${t.task}`} onChange={e => void tickTask(t.id, e.target.checked)} />
                        <span className="hidden h-3.5 w-3.5 border-[1.5px] border-black print:inline-block" /></td>
                      <td className="py-1 pr-1" colSpan={3}>
                        <span className={t.kind === 'order' ? 'font-bold' : 'italic'} title={taskTip(t)}>{taskLabel(t)}</span>
                        {t.units != null && <span className="block text-[11px] print:text-black">target <b className="font-mono">{t.units.toLocaleString('en-IN')}</b> · done <span className="inline-block w-16 border-b border-ink-faint align-bottom font-mono">{t.doneUnits != null ? t.doneUnits.toLocaleString('en-IN') : ''}</span></span>}
                        {t.neededBy && <span className="block text-[11px] text-ink-soft print:text-black">needed by {fmtDayMonth(t.neededBy)}</span>}
                        {t.with.length ? <span className="block text-[11px] text-ink-soft print:text-black">with {t.with.join(', ')}</span> : null}
                      </td>
                      <td className="py-1 text-right font-mono text-ink-soft print:text-black">{t.hours ? fmtHours(t.hours) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          )
        })}
      </div>
      <div className="mt-2 hidden gap-10 text-xs print:flex">
        <span className="min-w-[180px] border-t border-black pt-1">Planned by</span>
        <span className="min-w-[180px] border-t border-black pt-1">Supervisor</span>
      </div>
    </section>
  )
}
