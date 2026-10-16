import { useMemo } from 'react'
import { STEP_LABEL, type PlannerResponse } from './types'
import { fmtDateMonth, fmtDayMonth, fmtWeekday } from './dates'
import { fmtHours, personName } from './view'
import { btnPrimary } from './ui'

// The week on one A4 landscape page for the floor wall: people down the side (by team), days across, each
// square that person's work that day. Material orders are bold, routine tasks italic. Day sheets carry counts.
export default function WallChart({ data }: { data: PlannerResponse }) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const work = useMemo(() => {
    const out = new Map<string, { text: string; units?: number; kind: 'work' | 'order' | 'routine' }[]>()
    const push = (who: string, d: string, x: { text: string; units?: number; kind: 'work' | 'order' | 'routine' }) => {
      const k = `${who}|${d}`; out.set(k, [...(out.get(k) ?? []), x])
    }
    for (const r of data.products) for (const s of r.steps) if (s.on) for (const c of s.cells)
      if (c.plannedUnits > 0) for (const a of c.assignees) push(a, c.date, { text: `${STEP_LABEL[s.step]} · ${r.displayName}`, units: c.plannedUnits, kind: 'work' })
    for (const t of data.tasks) for (const a of t.assignees) push(a, t.date, { text: t.task, kind: t.kind })
    return out
  }, [data])
  const busy = new Set([...work.keys()].map(k => k.slice(0, k.indexOf('|'))))
  const groups = [
    ...data.teams.map(t => ({ name: t.name, ids: t.members, cap: (d: string) => t.hours[new Date(`${d}T00:00:00Z`).getUTCDay()] ?? 0, id: t.id as string | null })),
    { name: 'Others', ids: [...busy].filter(u => !data.teams.some(t => t.members.includes(u))), cap: () => 8, id: null },
  ].filter(g => g.ids.length)
  const hoursOf = (id: string, d: string) => data.hours.people.find(p => p.id === id)?.hours[data.dates.indexOf(d)] ?? 0
  const isBuffer = (teamId: string | null, d: string) => !!teamId && data.buffer.teamId === teamId && data.buffer.weekday === new Date(`${d}T00:00:00Z`).getUTCDay()
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2 print:hidden">
        <p className="text-xs text-ink-faint">Print on Wednesday afternoon and pin it on the floor wall: everyone sees the whole week.</p>
        <button type="button" className={btnPrimary} onClick={() => window.print()}>Print wall chart</button>
      </div>
      <div className="overflow-x-auto rounded-xl bg-white p-4 text-black shadow print:overflow-visible print:p-0 print:shadow-none">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b-2 border-black pb-1.5">
          <h2 className="font-display text-lg font-bold">Week plan · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} {data.dates[6].slice(0, 4)}</h2>
          <span className="text-[11px]">Bold = place an order that day · italic = routine task · numbers are packs</span>
        </div>
        <table className="w-full min-w-[900px] table-fixed border-collapse text-[10.5px] leading-snug print:min-w-0">
          <thead><tr>
            <th className="w-24 border border-neutral-400 bg-neutral-100 p-1" />
            {data.dates.map(d => <th key={d} className="border border-neutral-400 bg-neutral-100 p-1 text-center font-bold">{fmtWeekday(d)} {fmtDateMonth(d)}</th>)}
          </tr></thead>
          <tbody>
            {groups.map(g => [
              <tr key={`g-${g.name}`}><td colSpan={8} className="border border-neutral-400 bg-neutral-200 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide">{g.name}</td></tr>,
              ...g.ids.map(id => (
                <tr key={id}>
                  <td className="border border-neutral-400 p-1 align-top font-display text-[12px] font-bold">{personName(id, names)}</td>
                  {data.dates.map(d => {
                    const items = work.get(`${id}|${d}`) ?? []
                    const off = !g.cap(d) && !items.length
                    return (
                      <td key={d} className={`border border-neutral-400 p-1 align-top ${off ? 'bg-neutral-100 text-neutral-500' : ''}`}>
                        {off ? 'Off' : items.map((x, i) => (
                          <span key={i} className={`mb-0.5 block ${x.kind === 'order' ? 'font-bold' : x.kind === 'routine' ? 'italic' : ''}`}>
                            {x.text}{x.units ? <b className="font-mono"> {x.units.toLocaleString('en-IN')}</b> : null}
                          </span>
                        ))}
                        {isBuffer(g.id, d) && <span className="mt-0.5 block rounded-sm border border-dashed border-neutral-500 px-1 text-[9.5px]">+ {fmtHours(data.buffer.hours)} h buffer: ask the supervisor</span>}
                        {!off && hoursOf(id, d) > 0 && <span className="block text-right text-[9px] text-neutral-500">~{fmtHours(hoursOf(id, d))} h</span>}
                      </td>
                    )
                  })}
                </tr>
              )),
            ])}
            {!groups.length && <tr><td colSpan={8} className="p-4 text-center text-neutral-500">No one has work on these days yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  )
}
