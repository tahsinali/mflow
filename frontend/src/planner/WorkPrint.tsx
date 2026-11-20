import { useState } from 'react'
import { fmtDateMonth, fmtDay, fmtDayMonth } from './dates'
import { fmtHours } from './view'
import { btn, btnPrimary, field } from './ui'
import { forNote, printDay, type PrintBlock, type WorkSection } from './workView'
import type { DispatchRow } from './dispatchView'

// Printed sheets from the Work tab (2026-11-19): what each crew is handed on the floor. A day's work on one sheet, one
// sheet per section, or one section for a day or its whole week. Every product prints, whatever the filters show, so a
// crew never misses a line. Crew names come from the Who row; nobody named leaves a line to write them in.
export type PrintWhat = 'day' | 'each' | 'one'
export interface PrintChoice { what: PrintWhat; date: string; section: string; week: boolean }
interface Ctx {
  sections: WorkSection[]; dates: string[]; today: string
  crewOf: Map<string, string[][]>; hoursOf: Map<string, number[]>
  dispatchOf: (sku: string) => DispatchRow | undefined; nameOf: (id: string) => string; label: (r: WorkSection['rows'][number]) => string
}

const n = (x: number) => x.toLocaleString('en-IN')
const box = <span className="inline-block h-3.5 w-3.5 border-[1.5px] border-black align-middle" />
const blank = (w = 'w-16') => <span className={`inline-block h-4 ${w} border-b border-black`} />

/** The Print button and its choices. Prints once the sheet has rendered. */
export function PrintMenu({ ctx, onPrint }: { ctx: Ctx; onPrint: (c: PrintChoice | null) => void }) {
  const [open, setOpen] = useState(false)
  const first = ctx.dates.includes(ctx.today) ? ctx.today : ctx.dates[0]
  const [c, setC] = useState<PrintChoice>({ what: 'day', date: first, section: ctx.sections[0]?.def.key ?? '', week: false })
  const choice = { ...c, section: ctx.sections.some(s => s.def.key === c.section) ? c.section : ctx.sections[0]?.def.key ?? '' }
  const blocks = printDay(ctx.sections, choice.date, ctx.dates, { ...ctx, fmt: fmtDay })
  const nothing = choice.what === 'one'
    ? !ctx.sections.find(s => s.def.key === choice.section)?.rows.some(r => (choice.week ? r.days : [r.days[ctx.dates.indexOf(choice.date)]]).some(d => d && d.planned > 0))
    : !blocks.length
  const go = () => {
    const title = document.title
    const what = choice.what === 'one' ? ctx.sections.find(s => s.def.key === choice.section)?.def.name ?? 'Work' : 'Work'
    document.title = `${what} ${choice.what === 'one' && choice.week ? `${fmtDateMonth(ctx.dates[0])} – ${fmtDateMonth(ctx.dates[ctx.dates.length - 1])}` : fmtDateMonth(choice.date)}`
    window.addEventListener('afterprint', () => { document.title = title; onPrint(null) }, { once: true })
    setOpen(false)
    onPrint(choice)
    requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }
  const radio = (what: PrintWhat, text: string, sub: string) => (
    <label className="flex cursor-pointer items-start gap-2 py-1">
      <input type="radio" name="wp-what" className="mt-0.5" checked={choice.what === what} onChange={() => setC({ ...choice, what })} />
      <span><b>{text}</b><span className="block text-[11px] text-ink-soft">{sub}</span></span>
    </label>
  )
  return (
    <span className="relative">
      <button type="button" className={btn} aria-expanded={open} onClick={() => setOpen(!open)}>Print…</button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 flex w-80 flex-col gap-2 rounded-xl border border-line bg-surface-solid p-3 text-xs shadow-xl" role="dialog" aria-label="Print work">
          {radio('day', 'One day, all work', 'Every section on one sheet, for the supervisor')}
          {radio('each', 'One day, a sheet per work type', 'One page per section, for each crew lead')}
          {radio('one', 'One work type', 'A single section, for one day or the next 7 days')}
          {choice.what === 'one' && (
            <div className="flex flex-col gap-1.5 pl-6">
              <select className={field} aria-label="Work type" value={choice.section} onChange={e => setC({ ...choice, section: e.target.value })}>
                {ctx.sections.map(s => <option key={s.def.key} value={s.def.key}>{s.def.name}</option>)}
              </select>
              <span className="flex gap-3">
                <label className="inline-flex items-center gap-1"><input type="radio" name="wp-span" checked={!choice.week} onChange={() => setC({ ...choice, week: false })} /> One day</label>
                <label className="inline-flex items-center gap-1"><input type="radio" name="wp-span" checked={choice.week} onChange={() => setC({ ...choice, week: true })} /> Next 7 days, {fmtDayMonth(ctx.dates[0])} – {fmtDayMonth(ctx.dates[ctx.dates.length - 1])}</label>
              </span>
            </div>
          )}
          {!(choice.what === 'one' && choice.week) && (
            <label className="flex items-center gap-2 font-bold">Day
              <select className={field} value={choice.date} onChange={e => setC({ ...choice, date: e.target.value })}>
                {ctx.dates.map(d => <option key={d} value={d}>{fmtDayMonth(d)}{d === ctx.today ? ' · today' : ''}</option>)}
              </select>
            </label>
          )}
          <p className="text-[11px] text-ink-soft">Prints every product, whatever the filters show.</p>
          {nothing && <p className="text-[11px] font-bold text-warn">Nothing is planned there yet.</p>}
          <span className="flex justify-end gap-2">
            <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={btnPrimary} disabled={nothing} onClick={go}>Print</button>
          </span>
        </div>
      )}
    </span>
  )
}

function Block({ b, own }: { b: PrintBlock; own: boolean }) {
  return (
    <section className={`wp-block mb-5 ${own ? 'wp-page' : ''}`}>
      <header className="flex items-baseline justify-between border-b-2 border-black pb-1">
        <h2 className="text-lg font-bold">{b.name}</h2>
        <span className="text-sm font-bold">{fmtDayMonth(b.date)} {b.date.slice(0, 4)}</span>
      </header>
      <p className="mt-1.5 text-sm"><b>Crew:</b> {b.crew.length ? b.crew.join(', ') : blank('w-72')}</p>
      <table className="mt-2 w-full border-collapse text-[13px]">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide">
            <th className="w-7 border-b border-black py-1">✓</th>
            <th className="border-b border-black py-1">Product</th>
            <th className="w-20 border-b border-black py-1 text-right">Qty</th>
            <th className="w-24 border-b border-black py-1 pl-4">Done</th>
            <th className="w-[38%] border-b border-black py-1">For</th>
          </tr>
        </thead>
        <tbody>
          {b.lines.map(l => (
            <tr key={l.key} className="wp-line">
              <td className="border-b border-neutral-400 py-1.5">{box}</td>
              <td className="border-b border-neutral-400 py-1.5 font-semibold">{l.name}</td>
              <td className="border-b border-neutral-400 py-1.5 text-right font-mono text-[15px] font-bold">{n(l.units)}</td>
              <td className="border-b border-neutral-400 py-1.5 pl-4">{blank()}</td>
              <td className="border-b border-neutral-400 py-1.5 text-[12px]">{l.note}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-bold">
            <td />
            <td className="py-1.5">Total{b.hours ? <span className="font-normal"> · about {fmtHours(b.hours)} h</span> : null}</td>
            <td className="py-1.5 text-right font-mono">{n(b.total)}</td>
            <td className="py-1.5 pl-4">{blank()}</td>
            <td />
          </tr>
        </tfoot>
      </table>
      <p className="mt-2 text-sm"><b>Remarks:</b> {blank('w-[85%]')}</p>
    </section>
  )
}

function Week({ ctx, section }: { ctx: Ctx; section: string }) {
  const s = ctx.sections.find(x => x.def.key === section)
  if (!s) return null
  const rows = s.rows.filter(r => r.days.some(d => d.planned > 0))
  const crew = (i: number) => (ctx.crewOf.get(section)?.[i] ?? []).map(ctx.nameOf)
  const hours = ctx.hoursOf.get(section) ?? []
  return (
    <section className="wp-week">
      <header className="flex items-baseline justify-between border-b-2 border-black pb-1">
        <h2 className="text-lg font-bold">{s.def.name}</h2>
        <span className="text-sm font-bold">{fmtDayMonth(ctx.dates[0])} – {fmtDayMonth(ctx.dates[ctx.dates.length - 1])} {ctx.dates[0].slice(0, 4)}</span>
      </header>
      <table className="mt-2 w-full border-collapse text-[12px]">
        <thead>
          <tr className="text-left text-[11px]">
            <th className="border border-black px-1.5 py-1">Product</th>
            {ctx.dates.map(d => <th key={d} className="w-[11%] border border-black px-1.5 py-1">{fmtDayMonth(d)}</th>)}
          </tr>
          <tr className="text-left text-[10px] font-normal">
            <th className="border border-black px-1.5 py-1 font-bold">Crew</th>
            {ctx.dates.map((d, i) => <th key={d} className="h-8 border border-black px-1.5 py-1 align-top font-normal">{crew(i).join(', ')}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const firstDay = r.days.find(d => d.planned > 0)!.date
            return (
              <tr key={r.key} className="wp-line">
                <td className="border border-black px-1.5 py-1"><b>{ctx.label(r)}</b><span className="block text-[10px]">{forNote(ctx.dispatchOf(r.ourSku), firstDay, fmtDay)}</span></td>
                {r.days.map(d => (
                  <td key={d.date} className="border border-black px-1.5 py-1 align-top">
                    {d.planned > 0 && <><b className="font-mono text-[13px]">{n(d.planned)}</b><span className="mt-1 block">done {blank('w-10')}</span></>}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
        <tfoot>
          <tr className="font-bold">
            <td className="border border-black px-1.5 py-1">Total</td>
            {ctx.dates.map((d, i) => {
              const t = rows.reduce((a, r) => a + r.days[i].planned, 0)
              return <td key={d} className="border border-black px-1.5 py-1 font-mono">{t ? n(t) : ''}{hours[i] ? <span className="block font-sans text-[10px] font-normal">about {fmtHours(hours[i])} h</span> : null}</td>
            })}
          </tr>
        </tfoot>
      </table>
    </section>
  )
}

/** The sheet itself: hidden on screen, the only thing printed while a choice is set. */
export function WorkPrintSheet({ ctx, choice }: { ctx: Ctx; choice: PrintChoice }) {
  if (choice.what === 'one' && choice.week) return <div className="wp-sheet hidden text-black print:block"><Week ctx={ctx} section={choice.section} /></div>
  const all = printDay(ctx.sections, choice.date, ctx.dates, { ...ctx, fmt: fmtDay })
  const blocks = choice.what === 'one' ? all.filter(b => b.key === choice.section) : all
  return (
    <div className="wp-sheet wp-portrait hidden text-black print:block">
      {choice.what === 'day' && <h1 className="mb-3 text-xl font-bold">Work for {fmtDayMonth(choice.date)} {choice.date.slice(0, 4)}</h1>}
      {blocks.map(b => <Block key={b.key} b={b} own={choice.what === 'each'} />)}
    </div>
  )
}
