import { useEffect, useState } from 'react'
import { apiPost } from '../api/client'
import { STEP_LABEL, type PlannerResponse, type Step } from './types'
import { fmtDayMonth } from './dates'
import { errorText, fmtHours, personName } from './view'
import { btn, btnPrimary, popover, withPack } from './ui'

// Plan like last week (Tahsin 2026-10-18): the same people on the same kinds of work on the same weekdays as the
// 7 days before, with the open orders' quantities. Opens on a preview — overtime, people on a day off, work that
// does not fit — and writes only on "Plan it". Hand-edited lines and lines with a count are kept.
interface Result {
  from: string; to: string; days: number; cells: number; tasks: number; kept: number; crews: number; fromRhythm: string[]
  ot: { person: string; date: string; hours: number; cap: number }[]
  offDay: { person: string; date: string; hours: number }[]
  uncovered: { ourSku: string; displayName: string; packSizeGrams: number | null; step: Step; units: number; by: string; brand: string | null }[]
}

export default function LikeLastWeek({ data, onDone, onClose }: { data: PlannerResponse; onDone: (r: Result) => void; onClose: () => void }) {
  const [r, setR] = useState<Result | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const names = new Map(data.people.map(p => [p.userId, p.name]))
  const who = (u: string) => personName(u, names)
  useEffect(() => {
    let live = true
    apiPost<Result>('/planner/like-last-week', { start: data.start, apply: false }).then(x => { if (live) setR(x) }, e => { if (live) setErr(errorText(e)) })
    return () => { live = false }
  }, [data.start])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose])

  const apply = async () => {
    setBusy(true)
    try { onDone(await apiPost<Result>('/planner/like-last-week', { start: data.start, apply: true })) } catch (e) { setErr(errorText(e)); setBusy(false) }
  }
  const days = [...new Set([...(r?.ot ?? []).map(o => o.date), ...(r?.offDay ?? []).map(o => o.date)])].sort()
  const late = (r?.uncovered ?? []).filter(u => u.by < data.dates[0] || u.by < data.today)
  const later = (r?.uncovered ?? []).filter(u => !late.includes(u))
  const unc = (u: Result['uncovered'][number]) => (
    <li key={`${u.ourSku}|${u.step}|${u.by}`}>
      <b>{fmtDayMonth(u.by)}</b> · {STEP_LABEL[u.step]} · {withPack(u.displayName, u.packSizeGrams)} · <b className="font-mono">{u.units.toLocaleString('en-IN')}</b>{u.brand ? <span className="text-ink-faint"> · {u.brand}</span> : ''}
    </li>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={onClose}>
      <div role="dialog" aria-label="Plan like last week" className={`${popover} flex max-h-[88vh] w-full max-w-3xl flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}>
        <div>
          <h2 className="font-display text-base font-bold">Plan {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} like the week before</h2>
          <p className="text-xs text-ink-soft">
            The same people on the same kinds of work on the same weekdays as {r ? `${fmtDayMonth(r.from)} – ${fmtDayMonth(r.to)}` : 'the 7 days before'}, with
            the quantities the open orders need. Each crew gets its share of the people's day; what does not fit gets up to 2 h overtime
            each. Lines edited by hand or already counted stay as they are; days before today are not touched.
          </p>
        </div>
        {err && <p role="alert" className="text-xs text-bad">{err}</p>}
        {!r && !err && <p className="text-sm text-ink-faint">Working it out…</p>}
        {r && (r.days === 0 ? <p className="text-sm text-ink-soft">These days are all in the past — nothing to plan.</p> : (
          <div className="flex flex-col gap-3 overflow-y-auto text-sm">
            <p>
              <b>{r.cells}</b> lines and <b>{r.tasks}</b> task{r.tasks === 1 ? '' : 's'} to plan from <b>{r.crews}</b> crews
              {r.kept ? <> · <b>{r.kept}</b> kept as edited by hand</> : ''}.
              {r.fromRhythm.length > 0 && <span className="block text-xs text-warn">Nothing was planned on {r.fromRhythm.map(d => fmtDayMonth(d).split(' ')[0]).join(', ')} last week — {r.fromRhythm.length > 1 ? 'those days are' : 'that day is'} planned from the weekly rhythm.</span>}
            </p>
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
              ) : <p className="mt-1 text-good-ink">None — it fits in everyone's day.</p>}
            </section>
            <section>
              <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-faint">Does not fit, even with overtime</h3>
              {r.uncovered.length ? (
                <div className="mt-1 flex flex-col gap-2">
                  {later.length > 0 && <ul className="flex flex-col gap-0.5">{later.map(unc)}</ul>}
                  {late.length > 0 && (
                    <div>
                      <span className="text-xs font-bold text-bad">Due before these days — already late, plan them by hand:</span>
                      <ul className="flex flex-col gap-0.5">{late.map(unc)}</ul>
                    </div>
                  )}
                  <p className="text-xs text-ink-faint">Prep (stickering, batch-coding, grinding, mixing) shows here when nobody did that step on or before the filling day last week.</p>
                </div>
              ) : <p className="mt-1 text-good-ink">Everything fits.</p>}
            </section>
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
