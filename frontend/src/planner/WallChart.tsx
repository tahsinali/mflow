import { STEP_LABEL, STEPS, type PlannerResponse, type Step } from './types'
import { fmtDateMonth, fmtDayMonth, fmtWeekday } from './dates'
import { fmtHours } from './view'
import { withPack } from './ui'
import type { Line } from './WeekBoard'

// The printed wall chart: the whole team's week on one landscape page, for the manager to walk the team
// through it (Tahsin 2026-10-18) — where we are short or thin, who is on overtime, who must show up.
// Top: a "Watch" row per day (orders not covered, work nobody is on, overtime, people booked on their day
// off). Then one row per person: per kind of work a total (not every product — person sheets have those),
// their hours against their day, OFF days, and a box where they are booked on a day off.
type Work = Extract<Line, { kind: 'work' }>
interface Props {
  data: PlannerResponse
  lines: Line[]
  who: (id: string) => string
  groups: { name: string; ids: string[] }[]
  unassigned: { date: string }[]
  capOf: (id: string, d: string) => number
  hoursOf: (id: string, d: string) => number
}

const OVER = 0.01
const n = (x: number) => x.toLocaleString('en-IN')

export default function WallChart({ data, lines, who, groups, unassigned, capOf, hoursOf }: Props) {
  const busyIds = new Set(lines.flatMap(l => l.people))
  const teams = groups.map(g => ({ ...g, ids: g.ids.filter(id => busyIds.has(id)) })).filter(g => g.ids.length)
  const everyone = teams.flatMap(g => g.ids)
  const name = (ourSku: string) => { const r = data.products.find(p => p.ourSku === ourSku); return r ? withPack(r.displayName, r.packSizeGrams) : ourSku }

  const watch = (d: string) => {
    const short = data.short.filter(s => s.target === d)
    const prep = data.prepShort.filter(s => s.by === d)
    const nobody = unassigned.filter(u => u.date === d).length
    const ot = everyone.map(id => ({ id, h: hoursOf(id, d) - capOf(id, d), cap: capOf(id, d) })).filter(x => x.cap > 0 && x.h > OVER)
    const offBooked = everyone.filter(id => capOf(id, d) === 0 && lines.some(l => l.date === d && l.people.includes(id)))
    return { short, prep, nobody, ot, offBooked }
  }

  return (
    <div className="wall-chart hidden text-black print:block">
      <div className="mb-1.5 flex items-baseline justify-between gap-2 border-b-2 border-black pb-1">
        <h2 className="font-display text-lg font-bold">Week plan · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} {data.dates[6].slice(0, 4)}</h2>
        <span className="text-[9px]">Numbers are packs (done / target on days gone) · hours = planned / their day · <b>+h</b> overtime · OFF day off · <b className="border border-black px-0.5">boxed</b> booked on a day off</span>
      </div>
      <table className="w-full table-fixed border-collapse text-[9px] leading-tight">
        <thead>
          <tr>
            <th className="w-[13%] border border-neutral-500 bg-neutral-100 p-1 text-left">Person</th>
            {data.dates.map(d => (
              <th key={d} className={`border border-neutral-500 p-1 text-center ${d === data.today ? 'bg-neutral-300' : 'bg-neutral-100'}`}>
                {fmtWeekday(d)} {fmtDateMonth(d)}{d === data.today ? ' · today' : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="break-inside-avoid">
            <td className="border border-neutral-500 bg-neutral-200 p-1 align-top font-bold">Watch</td>
            {data.dates.map(d => {
              const w = watch(d)
              const quiet = !w.short.length && !w.prep.length && !w.nobody && !w.ot.length && !w.offBooked.length
              const otTotal = w.ot.reduce((a, x) => a + x.h, 0)
              return (
                <td key={d} className="border border-neutral-500 bg-neutral-50 p-1 align-top">
                  {quiet ? <span className="text-neutral-500">—</span> : (
                    <div className="flex flex-col gap-0.5">
                      {w.short.slice(0, 3).map((s, i) => <div key={i}><b>Short</b> {name(s.ourSku)} {n(s.units)} · {s.brand}</div>)}
                      {w.short.length > 3 && <div>+ {w.short.length - 3} more orders short</div>}
                      {w.prep.slice(0, 2).map((s, i) => <div key={i}><b>Prep short</b> {STEP_LABEL[s.step]} {name(s.ourSku)} {n(s.units)}</div>)}
                      {w.prep.length > 2 && <div>+ {w.prep.length - 2} more prep short</div>}
                      {w.nobody > 0 && <div><b>Nobody on</b> {w.nobody} line{w.nobody > 1 ? 's' : ''}</div>}
                      {w.ot.length > 0 && <div><b>Overtime {fmtHours(otTotal)} h</b>: {w.ot.map(x => `${who(x.id)} +${fmtHours(x.h)}`).join(', ')}</div>}
                      {w.offBooked.length > 0 && <div><b>On day off</b>: {w.offBooked.map(who).join(', ')}</div>}
                    </div>
                  )}
                </td>
              )
            })}
          </tr>
          {teams.map(g => [
            <tr key={`t-${g.name}`} className="break-inside-avoid"><td colSpan={8} className="border border-neutral-500 bg-neutral-200 px-1 py-0.5 text-[8.5px] font-bold uppercase tracking-wide">{g.name}</td></tr>,
            ...g.ids.map(id => {
              const weekH = data.dates.reduce((a, d) => a + hoursOf(id, d), 0), weekCap = data.dates.reduce((a, d) => a + capOf(id, d), 0)
              return (
                <tr key={id} className="break-inside-avoid">
                  <td className="border border-neutral-500 p-1 align-top">
                    <b className="text-[10px]">{who(id)}</b>
                    <span className="block">{fmtHours(weekH)} / {fmtHours(weekCap)} h{weekH > weekCap + OVER ? <b> · +{fmtHours(weekH - weekCap)}</b> : ''}</span>
                  </td>
                  {data.dates.map(d => {
                    const mine = lines.filter(l => l.date === d && l.people.includes(id))
                    const cap = capOf(id, d), h = hoursOf(id, d)
                    if (!mine.length) return <td key={d} className={`border border-neutral-500 p-1 align-top ${cap ? '' : 'bg-neutral-200 text-center font-bold'}`}>{cap ? '' : 'OFF'}</td>
                    const work = mine.filter((l): l is Work => l.kind === 'work')
                    const tasks = mine.filter(l => l.kind !== 'work')
                    const gone = d <= data.today
                    return (
                      <td key={d} className={`border border-neutral-500 p-1 align-top ${cap ? '' : 'outline outline-2 -outline-offset-2 outline-black'}`}>
                        {!cap && <b className="block">DAY OFF — booked</b>}
                        {STEPS.map(st => {
                          const ws = work.filter(l => l.step === st)
                          if (!ws.length) return null
                          const plan = ws.reduce((a, l) => a + l.planned, 0)
                          const counted = ws.filter(l => l.done != null)
                          const done = counted.reduce((a, l) => a + (l.done ?? 0), 0), target = counted.reduce((a, l) => a + l.planned, 0)
                          return (
                            <div key={st}>
                              {short(st)} <b className="font-mono">{gone && counted.length ? `${n(done)}/${n(target)}` : n(plan)}</b>
                              {ws.length > 1 && <span className="text-neutral-600"> ({ws.length})</span>}
                            </div>
                          )
                        })}
                        {tasks.length > 0 && <div className="italic">{tasks.length === 1 ? tasks[0].label : `${tasks.length} tasks`}</div>}
                        <div className={h > cap + OVER && cap ? 'font-bold' : 'text-neutral-600'}>
                          {fmtHours(h)}/{fmtHours(cap)} h{h > cap + OVER && cap ? ` · +${fmtHours(h - cap)} OT` : ''}
                        </div>
                      </td>
                    )
                  })}
                </tr>
              )
            }),
          ])}
        </tbody>
      </table>
    </div>
  )
}

// Short step names: the wall chart's cells are narrow.
const SHORT: Record<Step, string> = { stickering: 'Sticker', batch_coding: 'Batch', grinding: 'Grind', mixing: 'Mix', making: 'Make', filling_casing: 'Fill', dispatch: 'Dispatch' }
const short = (st: Step) => SHORT[st]
