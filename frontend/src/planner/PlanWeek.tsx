import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiPost } from '../api/client'
import { STEP_LABEL, type PlannerResponse, type Step } from './types'
import { fmtDayMonth } from './dates'
import { errorText, fmtHours, personName } from './view'
import { btn, btnPrimary, popover, withPack } from './ui'

// Plan the week (Tahsin 2026-10-18): the open orders' quantities, done by the crews of the week before (who did
// which kind of work on which weekday) or of the weekly rhythm. Opens on a preview — overtime, people on a day
// off, work that does not fit — and writes only on "Plan it". Hand-edited lines and lines with a count are kept.
// Replaces Fill from rhythm and Copy last week.
interface Result {
  from: string; to: string; days: number; cells: number; tasks: number; kept: number; crews: number; prepCrews?: number; fromRhythm: string[]
  ot: { person: string; date: string; hours: number; cap: number }[]
  offDay: { person: string; date: string; hours: number }[]
  uncovered: { ourSku: string; displayName: string; packSizeGrams: number | null; step: Step; units: number; by: string; on: string; brand: string | null }[]
  atRisk?: { ourSku: string; displayName: string; brand: string; poNumbers: string[]; due: string; short: number }[]
}

export type PlanFrom = 'last_week' | 'rhythm'
export default function PlanWeek({ data, onDone, onClose }: { data: PlannerResponse; onDone: (r: Result) => void; onClose: () => void }) {
  const [from, setFrom] = useState<PlanFrom>(data.lastWeekHasPlan || !data.hasRhythm ? 'last_week' : 'rhythm')
  const [r, setR] = useState<Result | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pick = (f: PlanFrom) => { if (f === from) return; setFrom(f); setR(null); setErr(null) }
  const names = new Map(data.people.map(p => [p.userId, p.name]))
  const who = (u: string) => personName(u, names)
  useEffect(() => {
    let live = true
    apiPost<Result>('/planner/plan-week', { start: data.start, apply: false, from }).then(x => { if (live) setR(x) }, e => { if (live) setErr(errorText(e)) })
    return () => { live = false }
  }, [data.start, from])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose])

  const apply = async () => {
    setBusy(true)
    try { onDone(await apiPost<Result>('/planner/plan-week', { start: data.start, apply: true, from })) } catch (e) { setErr(errorText(e)); setBusy(false) }
  }
  const days = [...new Set([...(r?.ot ?? []).map(o => o.date), ...(r?.offDay ?? []).map(o => o.date)])].sort()
  const late = (r?.uncovered ?? []).filter(u => u.by < data.dates[0] || u.by < data.today)
  const later = (r?.uncovered ?? []).filter(u => !late.includes(u))
  const unc = (u: Result['uncovered'][number]) => (
    <li key={`${u.ourSku}|${u.step}|${u.by}`}>
      <b>{fmtDayMonth(u.on)}</b> · {STEP_LABEL[u.step]} · {withPack(u.displayName, u.packSizeGrams)} · <b className="font-mono">{u.units.toLocaleString('en-IN')}</b>{u.brand ? <span className="text-ink-faint"> · {u.brand}</span> : ''}
      {u.on !== u.by && <span className="text-ink-faint"> · due {fmtDayMonth(u.by)}</span>}
    </li>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={onClose}>
      <div role="dialog" aria-label="Plan the week" className={`${popover} flex max-h-[88vh] w-full max-w-3xl flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}>
        <div>
          <h2 className="font-display text-base font-bold">Plan the week · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])}</h2>
          <p className="text-xs text-ink-soft">Quantities come from the open orders. Choose who does the work:</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Who does the work">
            <button type="button" role="radio" aria-checked={from === 'last_week'} className={from === 'last_week' ? btnPrimary : btn}
              title="The same people on the same kinds of work on the same weekdays as the 7 days before" onClick={() => pick('last_week')}>
              People from last week</button>
            <button type="button" role="radio" aria-checked={from === 'rhythm'} className={from === 'rhythm' ? btnPrimary : btn} disabled={!data.hasRhythm}
              title={data.hasRhythm ? 'The weekly rhythm: its slots, people, hours and routine tasks' : 'No weekly rhythm set up yet'} onClick={() => pick('rhythm')}>
              People from the weekly rhythm</button>
            {!data.hasRhythm && <Link to="/task-planner/rhythm" className="self-center text-xs font-bold text-accent-ink underline">Set up the rhythm</Link>}
          </div>
          <p className="mt-1.5 text-xs text-ink-faint">
            {from === 'last_week'
              ? <>Each crew of {r ? `${fmtDayMonth(r.from)} – ${fmtDayMonth(r.to)}` : 'the 7 days before'} gets its share of the people's day; what does not fit gets as much overtime as it takes.</>
              : <>The rhythm copied as it is — its slots, people and hours on each day. Each product's total for the week is split over its slots by hours × people; nothing is moved to fit order dates.</>}
            {' '}Lines edited by hand or already counted stay as they are; days before today are not touched.
          </p>
        </div>
        {err && <p role="alert" className="text-xs text-bad">{err}</p>}
        {!r && !err && <p className="text-sm text-ink-faint">Working it out…</p>}
        {r && (r.days === 0 ? <p className="text-sm text-ink-soft">These days are all in the past — nothing to plan.</p> : (
          <div className="flex flex-col gap-3 overflow-y-auto text-sm">
            {/* No line/task counts (Tahsin 2026-10-21: nobody acts on them) — only the notes that change what to check. */}
            {(r.kept > 0 || (from === 'last_week' && r.fromRhythm.length > 0)) && (
              <p className="text-xs">
                {r.kept > 0 && <span className="block text-ink-soft"><b>{r.kept}</b> line{r.kept === 1 ? '' : 's'} edited by hand or already counted stay as they are.</span>}
                {from === 'last_week' && r.fromRhythm.length > 0 && <span className="block text-warn">Nothing was planned on {r.fromRhythm.map(d => fmtDayMonth(d).split(' ')[0]).join(', ')} last week — {r.fromRhythm.length > 1 ? 'those days are' : 'that day is'} planned from the weekly rhythm.</span>}
              </p>
            )}
            <section>
              <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-faint">Overtime and days off</h3>
              {days.length ? (
                <ul className="mt-1 flex flex-col gap-0.5">
                  {days.map(d => {
                    const ot = r.ot.filter(o => o.date === d), off = r.offDay.filter(o => o.date === d)
                    return (
                      <li key={d}>
                        <b>{fmtDayMonth(d)}</b>
                        {ot.length > 0 && <> · overtime <b>{fmtHours(ot.reduce((a, o) => a + o.hours, 0))} h</b>: {ot.map(o => `${who(o.person)} +${fmtHours(o.hours)} h`).join(', ')}</>}
                        {off.length > 0 && <> · <span className="text-bad">on their day off</span>: {off.map(o => `${who(o.person)} ${fmtHours(o.hours)} h`).join(', ')}</>}
                      </li>
                    )
                  })}
                </ul>
              ) : <p className="mt-1 text-ink-soft">No overtime, and nobody works on a day off.</p>}
            </section>
            {from === 'rhythm' && (
              <section>
                <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-faint">POs at risk</h3>
                {(r.atRisk ?? []).length ? (
                  <div className="mt-1 flex flex-col gap-1">
                    <p className="text-xs text-bad">I have laid out the plan according to the rhythm. These POs are at risk — you should modify the plan to accommodate them. Each is marked ⚠ on its order pill until the plan covers it.</p>
                    <ul className="flex flex-col gap-0.5">
                      {r.atRisk!.map(a => (
                        <li key={`${a.ourSku}|${a.due}|${a.poNumbers.join()}`}>
                          <b>{fmtDayMonth(a.due)}</b> · {a.displayName} · <b className="font-mono">{a.short.toLocaleString('en-IN')}</b> short{a.brand ? <span className="text-ink-faint"> · {a.brand}</span> : ''}{a.poNumbers.length ? <span className="font-mono text-ink-faint"> · {a.poNumbers.join(', ')}</span> : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : <p className="mt-1 text-ink-soft">None — every PO is planned to be filled by its date.</p>}
              </section>
            )}
            {from === 'last_week' && <section>
              <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-faint">On the plan with nobody on it — assign someone</h3>
              {r.uncovered.length ? (
                <div className="mt-1 flex flex-col gap-2">
                  {later.length > 0 && <ul className="flex flex-col gap-0.5">{later.map(unc)}</ul>}
                  {late.length > 0 && (
                    <div>
                      <span className="text-xs font-bold text-bad">Already late — put on the first day:</span>
                      <ul className="flex flex-col gap-0.5">{late.map(unc)}</ul>
                    </div>
                  )}
                  <p className="text-xs text-ink-faint">Nobody {from === 'last_week' ? 'did this work on or before its day last week' : 'has a slot for this work on or before its day in the rhythm'} (that product, pack size or step), so it is planned on its day for you to assign.</p>
                </div>
              ) : <p className="mt-1 text-good-ink">Everything has someone on it.</p>}
            </section>}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btnPrimary} disabled={!r || !r.days || busy} title="Write this plan into these 7 days (the app's earlier lines there are replaced; hand edits stay)" onClick={() => void apply()}>
            {busy ? 'Planning…' : 'Plan it'}
          </button>
          <button type="button" className={btn} title="Close without changing anything" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}
