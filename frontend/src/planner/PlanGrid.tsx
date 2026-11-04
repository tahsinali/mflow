import { memo, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Bot, ChevronDown, ChevronRight, Flag, UserRound } from 'lucide-react'
import Badge from '../ui/Badge'
import { OPTIONAL_STEPS, STEP_LABEL, FILLING_LABEL, type FamilyLite, type Person, type PlannerResponse, type PlannerRow, type Step } from './types'
import { fmtDateMonth, fmtDay, fmtWeekday } from './dates'
import { cellTone, TONE_CLASS } from './cellTone'
import { cellKey, cellOf, fmtHours, hasWork, personName, shownDates, shownSteps, taskLabel, taskTip, type DayTotal } from './view'
import type { Cell } from './types'
import { btn, eyebrow, withPack } from './ui'

// The at-risk mark on an order pill (Tahsin 2026-10-21): worked out on the server from the plan as it stands.
const RISK_TIP = "At risk: not enough is planned to be filled on or before this date for this order (and the product's earlier orders). Change the plan to cover it; the mark goes when it is covered."

export interface PlanGridProps {
  rows: PlannerRow[]; dates: string[]; today: string; people: Person[]
  isOpen: (ourSku: string) => boolean; condensed: boolean; pulse: string | null
  selected: Set<string>
  onToggleOpen: (ourSku: string) => void
  onToggleStep: (ourSku: string, step: Step, on: boolean) => void
  onCellClick: (key: string, e: MouseEvent<HTMLButtonElement>) => void
  onCellOpen?: (key: string, rect: DOMRect) => void
  onDaySheet?: (date: string) => void
  // Weekly-rhythm additions (all optional, so the print view can leave them out).
  families?: FamilyLite[]
  start?: string
  tasks?: PlannerResponse['tasks']
  hours?: PlannerResponse['hours']
  teams?: PlannerResponse['teams']
  buffers?: PlannerResponse['buffers']
  onMaterial?: (familyId: string, material: 'raw' | 'pack', on: boolean) => void
  onTaskOpen?: (date: string, task: PlannerResponse['tasks'][number] | null) => void
  // Dispatch planned vs done per day across ALL products (not just the filtered rows).
  dispatchTotals?: Map<string, DayTotal>
  // Which step those totals are for (the step filter; Dispatch when showing all steps). Family headers follow it.
  totalsStep?: Step
}

const todayBg = 'bg-warn-soft/40'

// The grid scrolls inside its own box (so the header row and first column stay put). The box ends at the
// bottom of the window, wherever the toolbar above leaves its top — a fixed height ran past the window
// and the last rows could never be scrolled into view.
function useFitToWindow() {
  const ref = useRef<HTMLDivElement>(null)
  const [maxHeight, setMaxHeight] = useState<number>()
  useLayoutEffect(() => {
    const fit = () => {
      const el = ref.current
      if (!el) return
      const top = el.getBoundingClientRect().top + window.scrollY
      setMaxHeight(Math.max(320, window.innerHeight - top - 16))
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [])
  return { ref, maxHeight }
}

function PlanGrid(p: PlanGridProps) {
  const days = useMemo(() => shownDates(p.rows, p.dates, p.condensed), [p.rows, p.dates, p.condensed])
  const who = useMemo(() => { const names = new Map(p.people.map(x => [x.userId, x.name])); return (u: string) => personName(u, names) }, [p.people])
  const fit = useFitToWindow()
  return (
    // Opaque, not glass: a backdrop blur under a large scrolling table repaints on every scroll frame.
    // overscroll-x only: at the bottom of the grid, the wheel carries on and scrolls the page.
    <div ref={fit.ref} style={{ maxHeight: fit.maxHeight }} className="planner-grid-scroll overflow-auto overscroll-x-contain rounded-b-2xl border border-line bg-surface-solid shadow-sm">
      <table className="planner-table w-full min-w-[1180px] border-separate border-spacing-0 text-[13px] tabular-nums">
        <thead>
          <tr>
            {/* Sticky header + first column are OPAQUE (bg-surface-solid): glass would let scrolled rows show through. */}
            <th className={`sticky left-0 top-0 z-30 min-w-[230px] max-w-[260px] border-b border-r border-line bg-surface-solid px-3 py-2.5 text-left ${eyebrow}`}>Task / sub-task</th>
            {days.map(d => (
              <th key={d} className={`sticky top-0 z-20 w-32 border-b border-r border-line bg-surface-solid px-2 py-2 text-center align-bottom text-[11px] font-bold uppercase tracking-wide ${d === p.today ? 'text-warn shadow-[inset_0_-2px_0_var(--color-warn)]' : 'text-ink-faint'}`}>
                {fmtWeekday(d)}{d === p.today ? ' · today' : ''}
                <b className={`block font-display text-[15px] normal-case tracking-normal ${d < p.today ? 'text-ink-faint' : 'text-ink'}`}>{fmtDateMonth(d)}</b>
                {p.onDaySheet && (
                  <button type="button" onClick={() => p.onDaySheet!(d)} className={`${btn} mt-1 normal-case tracking-normal print:hidden`}>Day sheet</button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        {p.dispatchTotals && (
          <tbody>
            <tr>
              <td className="sticky left-0 z-10 border-b-2 border-r border-line bg-surface-solid px-3 py-2 align-middle">
                <div className={eyebrow} title="Every product added up, per day: planned at the top of each day's column, actually done (from the counts entered) below it. This box sums the days shown.">{STEP_LABEL[p.totalsStep ?? 'dispatch']} · all products</div>
                <div className="text-[11px] text-ink-faint">planned · done on past days</div>
                {/* The days shown, summed. Done is only checked for days BEFORE today (today is still being worked and
                    counted), so it is set against what was planned for those past days. */}
                {(() => {
                  const ts = days.map(d => ({ d, t: p.dispatchTotals!.get(d) }))
                  const past = ts.filter(x => x.d < p.today)
                  const target = ts.reduce((a, x) => a + (x.t?.planned ?? 0), 0)
                  const duePast = past.reduce((a, x) => a + (x.t?.planned ?? 0), 0)
                  const actual = past.reduce((a, x) => a + (x.t?.done ?? 0), 0)
                  const notEntered = past.reduce((a, x) => a + (x.t?.notEntered ?? 0), 0)
                  const n = (v: number) => v.toLocaleString('en-IN')
                  return (
                    <div className="mt-1 text-[11px] leading-tight text-ink">
                      <b title={`Every product's ${STEP_LABEL[p.totalsStep ?? 'dispatch']} plan, added up over the ${days.length} days shown. Hover a day's number for its products.`}>{n(target)} planned</b> in these days
                      {duePast > 0 && <span className="block" title="Days before today only — today is still being worked. Actual counts against what was planned for those days.">Done before today: <b className={actual >= duePast ? 'text-good' : 'text-warn'}>{n(actual)}</b> of {n(duePast)} planned</span>}
                      {notEntered > 0 && <span className="block text-warn" title="Lines on days before today where nobody has typed what was actually done. Open the line and enter the count (0 if nothing was done).">{n(notEntered)} on past days with no count entered</span>}
                    </div>
                  )
                })()}
              </td>
              {days.map(d => {
                const t = p.dispatchTotals!.get(d)
                const planned = t?.planned ?? 0, done = t?.done ?? null
                const tone = done == null ? '' : done >= planned ? 'text-good' : 'text-warn'
                // Hover text: what the two numbers are, for this day.
                const n = (v: number) => v.toLocaleString('en-IN')
                const stepName = STEP_LABEL[p.totalsStep ?? 'dispatch']
                const isDispatch = (p.totalsStep ?? 'dispatch') === 'dispatch'
                const tip = [
                  `${stepName}, all products, ${fmtWeekday(d)} ${fmtDateMonth(d)}.`,
                  `Planned ${planned ? n(planned) : '—'}: the ${stepName} lines of every product, added up — what the plan says to ${isDispatch ? 'ship' : 'do'} this day.${isDispatch ? ' Not the orders due: those are the ⚑ flags.' : ''}`,
                  d > p.today ? 'Actual: filled in on the day, from each line.'
                    : done == null ? (planned ? 'Actual: no line has a count yet.' : 'Actual: nothing planned.')
                    : `Actual ${n(done)}: ${isDispatch ? 'shipped (recorded dispatches) or the count typed in' : 'the counts entered'}, added up over the lines that have one${t?.notEntered ? `; ${n(t.notEntered)} planned on lines with no count yet is left out` : ''}. Green = at or above plan, amber = below.`,
                  ...(t?.lines.length ? ['', 'By product (planned → actual):', ...t.lines.map(l => `• ${withPack(l.displayName, l.packSizeGrams)}: ${n(l.planned)} → ${l.done == null ? (d > p.today ? '—' : 'no count') : `${n(l.done)}${l.shipped ? ' shipped' : ''}`}`)] : []),
                ].join('\n')
                return (
                  <td key={d} title={tip} className={`border-b-2 border-r border-line px-2 py-2 text-center align-middle ${d === p.today ? todayBg : ''}`}>
                    <div className="font-display text-[15px] font-bold text-ink"><span className="mr-1 text-[11px] font-bold text-ink-faint">Planned</span>{planned ? planned.toLocaleString('en-IN') : '—'}</div>
                    <div className={`text-[11px] font-bold ${tone || 'text-ink-faint'}`}>
                      {d > p.today ? 'Actual —' : done == null ? (planned ? 'Actual not entered' : 'Actual —') : `Actual ${done.toLocaleString('en-IN')}`}
                    </div>
                  </td>
                )
              })}
            </tr>
          </tbody>
        )}
        {p.rows.map((r, i) => {
          const fam = p.families?.find(f => f.id === r.familyId) ?? null
          const newGroup = !!p.families?.length && (i === 0 || p.rows[i - 1].familyId !== r.familyId)
          return [
            newGroup && <FamilyHead key={`fam-${r.familyId ?? 'none'}`} fam={fam} rows={p.rows.filter(x => x.familyId === r.familyId)} days={days} today={p.today} headStep={p.totalsStep && p.totalsStep !== 'dispatch' ? p.totalsStep : 'filling_casing'}
              start={p.start} tasks={p.tasks} condensed={p.condensed} onMaterial={p.onMaterial} />,
            <ProductBody key={r.ourSku} r={r} days={days} open={p.isOpen(r.ourSku)} who={who} today={p.today} condensed={p.condensed}
              pulse={p.pulse === r.ourSku} selected={selKeysOf(p.selected, r.ourSku)} inFamily={!!fam}
              onToggleOpen={p.onToggleOpen} onToggleStep={p.onToggleStep} onCellClick={p.onCellClick} onCellOpen={p.onCellOpen} />,
          ]
        })}
        {p.tasks && (p.onTaskOpen || p.tasks.length > 0) && <TasksBody tasks={p.tasks} days={days} today={p.today} who={who} condensed={p.condensed} onOpen={p.onTaskOpen} />}
        {p.hours && !p.condensed && <HoursBody hours={p.hours} teams={p.teams ?? []} buffers={p.buffers ?? []} families={p.families ?? []} dates={p.dates} days={days} today={p.today} who={who} />}
        {!p.rows.length && (
          <tbody><tr><td colSpan={days.length + 1} className="p-6 text-ink-soft">No products match.</td></tr></tbody>
        )}
      </table>
    </div>
  )
}
export default memo(PlanGrid)

// This product's selected cells as one string, so a product whose selection did not change skips its re-render.
function selKeysOf(selected: Set<string>, ourSku: string): string {
  const pre = `${ourSku}|`
  let out = ''
  for (const k of selected) if (k.startsWith(pre) && k.indexOf('|', pre.length) === k.length - 11) out += k + '\n'
  return out
}

interface BodyProps {
  r: PlannerRow; days: string[]; open: boolean; who: (u: string) => string; today: string; condensed: boolean; pulse: boolean
  selected: string   // this product's selected cell keys, newline-separated
  inFamily: boolean  // its steps come from the family (set on the Rhythm page), so no ticks here
  onToggleOpen: PlanGridProps['onToggleOpen']; onToggleStep: PlanGridProps['onToggleStep']
  onCellClick: PlanGridProps['onCellClick']; onCellOpen: PlanGridProps['onCellOpen']
}

const ProductBody = memo(function ProductBody({ r, days, open, who, selected, inFamily, ...p }: BodyProps) {
  const sel = useMemo(() => new Set(selected.split('\n')), [selected])
  const steps = shownSteps(r, open, p.condensed, days)
  const shortList = r.shortSteps.map(s => STEP_LABEL[s].toLowerCase()).join(', ')
  return (
    // One <tbody> per product so print can keep a product on one page (break-inside: avoid).
    <tbody id={`p-${r.ourSku}`} className="planner-product">
      <tr className={p.pulse ? 'planner-pulse' : ''}>
        <td className="planner-head sticky left-0 z-10 border-r border-t border-line px-3 py-2 align-top">
          <div className="flex gap-1.5">
            {r.inCatalog && !p.condensed && (
              <button type="button" onClick={() => p.onToggleOpen(r.ourSku)} aria-expanded={open}
                aria-label={`${open ? 'Collapse' : 'Expand'} ${r.displayName}`}
                className="-ml-1 flex h-8 w-8 flex-none items-center justify-center rounded-lg text-ink-soft hover:bg-line-soft hover:text-ink print:hidden">
                {open ? <ChevronDown className="h-5 w-5" strokeWidth={2.5} /> : <ChevronRight className="h-5 w-5" strokeWidth={2.5} />}
              </button>
            )}
            <div className="flex min-w-0 flex-col gap-1">
              <div className="font-display text-[15px] font-bold tracking-tight" title={shipTitle(r)}>{withPack(r.displayName, r.packSizeGrams)}</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-bold text-accent-ink"
                  title={shipTitle(r)}>
                  {r.requiredUnits.toLocaleString('en-IN')} to ship{r.requiredKg != null ? ` · ${r.requiredKg.toLocaleString('en-IN')} kg` : ''}
                </span>
                {!r.inCatalog && <Badge tone="warn">not in catalog</Badge>}
                {r.shortSteps.length > 0 && (
                  <span role="img" className="text-warn" title={`Not fully planned: ${shortList}`} aria-label={`Not fully planned: ${shortList}`}>
                    <AlertTriangle className="h-4 w-4" />
                  </span>
                )}
              </div>
              {open && r.inCatalog && !p.condensed && !inFamily && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-ink-soft print:hidden">
                  <span>Also needs:</span>
                  {OPTIONAL_STEPS.map(step => {
                    const on = !!r.steps.find(s => s.step === step)?.on
                    return (
                      <label key={step} className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold ${on ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-surface text-ink-soft'}`}>
                        <input type="checkbox" className="accent-accent" checked={on} onChange={e => p.onToggleStep(r.ourSku, step, e.target.checked)} /> {STEP_LABEL[step]}
                      </label>
                    )
                  })}
                </div>
              )}
              {!r.inCatalog && !p.condensed && (
                <Link to="/finished-goods/config" className="text-xs text-accent-ink underline print:hidden">Set its Our SKU code in SKU Catalog to plan it</Link>
              )}
            </div>
          </div>
        </td>
        {days.map(d => {
          const n = r.steps.filter(s => s.on && hasWork(s.cells.find(c => c.date === d))).length
          return (
            <td key={d} className={`border-r border-t border-line px-1 py-1.5 text-center align-middle ${d === p.today ? todayBg : 'planner-head'}`}>
              {r.sos.filter(s => s.target === d).map(s => (
                <OrderMark key={s.key} tone={s.missed ? 'missed' : 'due'} risk={s.atRisk} brand={s.brand}
                  title={`${s.atRisk ? `${RISK_TIP}\n` : ''}Order due ${fmtWeekday(d)} ${fmtDateMonth(d)}: ${s.brand}, ${s.units.toLocaleString('en-IN')} still to ship${s.missed ? ' · dispatch target missed' : ''}${s.movedFrom ? ` · ✋ ship day moved by hand from ${fmtWeekday(s.movedFrom)} ${fmtDateMonth(s.movedFrom)}` : ''} · ${poTitle(s.poNumbers)}`} />
              ))}
              {(r.closedSos ?? []).filter(s => s.target === d).map(s => (
                <OrderMark key={s.key} brand={s.brand} tone={s.closedShort ? 'closed' : s.expired ? 'expired' : fillTone(s.shipped ?? 0, s.units)} title={`${s.closedShort ? closedShortTitle(s.poNumbers) : s.expired ? expiredTitle(s.poNumbers) : closedTitle(s.poNumbers)} · ${s.brand} · ${(s.shipped ?? 0).toLocaleString('en-IN')} of ${s.units.toLocaleString('en-IN')} shipped (${fillPct(s.shipped ?? 0, s.units)})`} />
              ))}
              {!open && !p.condensed && n > 0 && <span className="mt-1 block text-[11px] font-semibold text-accent-ink" title={`${n} step${n === 1 ? '' : 's'} with work planned this day (${r.steps.filter(s => s.on && hasWork(s.cells.find(c => c.date === d))).map(s => STEP_LABEL[s.step]).join(', ')}). Open the product to see them.`}>{n} step{n === 1 ? '' : 's'} planned</span>}
            </td>
          )
        })}
      </tr>
      {steps.map(s => (
        <tr key={s.step}>
          <td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-10 pr-2 align-middle text-xs font-bold text-ink-soft">{STEP_LABEL[s.step]}</td>
          {days.map(d => {
            const key = cellKey(r.ourSku, s.step, d)
            return (
              <GridCell key={d} cellId={key} c={cellOf(r, s.step, d)} step={s.step} date={d} who={who} today={p.today}
                isSel={sel.has(key)} isTarget={r.sos.some(x => x.target === d)} lastTarget={r.lastTarget}
                packSizeGrams={r.packSizeGrams} label={`${r.displayName}, ${STEP_LABEL[s.step]}, ${fmtDay(d)}`}
                onCellClick={p.onCellClick} onCellOpen={p.onCellOpen} />
            )
          })}
        </tr>
      ))}
    </tbody>
  )
})

interface CellProps {
  cellId: string; c: Cell | undefined; step: Step; date: string; who: (u: string) => string; today: string
  isSel: boolean; isTarget: boolean; lastTarget: string | null; packSizeGrams: number | null; label: string
  onCellClick: PlanGridProps['onCellClick']; onCellOpen: PlanGridProps['onCellOpen']
}

// Where a Dispatch actual came from: the recorded dispatches (challans) or a count typed in by hand.
function ActualBy({ shipped }: { shipped?: boolean }) {
  const Icon = shipped ? Bot : UserRound
  const t = shipped ? 'Actual from recorded dispatches' : 'Actual typed in by hand'
  return <span title={t} aria-label={t} className={`ml-1 inline-flex align-middle print:hidden ${shipped ? 'text-accent-ink' : 'text-ink-faint'}`}><Icon size={11} strokeWidth={2.25} aria-hidden /></span>
}

// Memoised on plain values: a click or an edit re-renders only the cells it changed.
// Who made a tile: the app (Fill from rhythm, prep before a new dispatch) or a person. Any hand edit makes it a person's.
export function MadeBy({ bySystem, className = '' }: { bySystem?: boolean; className?: string }) {
  const Icon = bySystem ? Bot : UserRound
  return (
    <span title={bySystem ? 'Planned by the system' : 'Entered or edited by hand'} aria-label={bySystem ? 'Planned by the system' : 'Entered by hand'}
      className={`pointer-events-none inline-flex print:hidden ${bySystem ? 'text-accent-ink' : 'text-ink-faint'} ${className}`}>
      <Icon size={11} strokeWidth={2.25} aria-hidden />
    </span>
  )
}

const GridCell = memo(function GridCell({ cellId: key, c, step, date, who, today, isSel, isTarget, lastTarget, packSizeGrams, label, onCellClick, onCellOpen }: CellProps) {
  const tone = cellTone(c, today)
  const late = hasWork(c) && !!lastTarget && date > lastTarget
  const small = (t: ReactNode) => <small className="ml-0.5 text-[10px] font-medium opacity-75">{t}</small>
  let q: ReactNode = null
  if (c && tone !== 'empty') {
    q = date <= today && c.doneUnits != null ? <>{c.doneUnits}{small(c.shipped ? 'shipped' : 'done')}{step === 'dispatch' && <ActualBy shipped={c.shipped} />}<span className="block text-[10px] font-medium text-ink-soft">of {c.plannedUnits} planned</span>{c.movedFrom?.length ? <span className="block text-[10px] font-medium text-ink-soft">planned {c.movedFrom.map(m => fmtWeekday(m.date)).join(', ')}</span> : null}</>
      : date < today ? <>{c.plannedUnits}{small('planned')}<span className="block text-[10px] font-medium text-warn">count not entered</span></>
      : <>{c.plannedUnits || '—'}{(step === 'mixing' || step === 'grinding' || step === 'making') && packSizeGrams ? small(`${(c.plannedUnits * packSizeGrams / 1000).toLocaleString('en-IN')} kg`) : null}</>
  }
  // Hover: everything the tile shows, in words.
  const n = (v: number) => v.toLocaleString('en-IN')
  const tip = !c || tone === 'empty' ? `${label}: nothing planned. Click to select, double-click to plan.` : [
    `${label}`,
    `Planned: ${n(c.plannedUnits)} packs${packSizeGrams && c.plannedUnits ? ` (${(c.plannedUnits * packSizeGrams / 1000).toLocaleString('en-IN')} kg)` : ''}`,
    date > today ? 'Actual: entered on the day.'
      : c.doneUnits == null ? 'Actual: no count entered yet — double-click to enter it (0 if nothing was done).'
      : `Actual: ${n(c.doneUnits)} ${c.shipped ? 'shipped (from the recorded dispatches)' : 'done (typed in by hand)'}`,
    ...(c.movedFrom?.length ? [`Planned on ${c.movedFrom.map(m => `${fmtWeekday(m.date)} (${n(m.units)})`).join(', ')}, shipped this day`] : []),
    ...(c.hours ? [`Time: ${fmtHours(c.hours)} h${c.assignees.length > 1 ? ' each' : ''}${c.machine === 'ffs' ? ' on the FFS machine' : c.machine === 'small' ? ` on the small machine${c.handUnits ? ` (${n(c.machineUnits ?? 0)} by machine + ${n(c.handUnits)} by hand)` : ''}` : ''}`] : []),
    `People: ${c.assignees.length ? c.assignees.map(who).join(', ') : 'nobody assigned yet'}`,
    c.bySystem ? 'Planned by the system (Plan the week).' : 'Entered or edited by hand.',
    ...(late ? ['After this product’s last order date — nothing is due after it.'] : []),
  ].join('\n')
  return (
    <td title={tip} className={`border-b border-r border-line-soft p-[3px] ${date === today ? todayBg : ''} ${isTarget ? 'shadow-[inset_-2px_0_0_var(--color-ink-faint)]' : ''}`}>
      <button type="button" data-cell={key} aria-pressed={isSel}
        aria-label={label}
        onClick={e => onCellClick(key, e)}
        onDoubleClick={e => onCellOpen?.(key, e.currentTarget.getBoundingClientRect())}
        className={`planner-slot relative flex min-h-[50px] w-full flex-col justify-center gap-0.5 rounded-xl px-1.5 py-1 text-left text-xs ${TONE_CLASS[tone]} ${tone === 'empty' ? 'items-center' : ''} ${late ? 'shadow-[inset_0_0_0_2px_var(--color-bad)]' : ''} ${isSel ? 'outline-2 outline-offset-0 outline-accent' : ''}`}>
        {tone === 'empty' ? '+' : (
          <>
            <MadeBy bySystem={c!.bySystem} className="absolute right-1 top-1" />
            <span className="font-mono text-[15px] font-bold">{q}</span>
            {!!c!.hours && date >= today && (
              <span className="text-[10px] font-medium text-ink-soft">
                {c!.machine === 'small' && c!.handUnits ? `machine ${c!.machineUnits} + ${c!.handUnits} by hand · ` : c!.machine === 'ffs' ? 'FFS · ' : c!.machine === 'small' ? 'machine · ' : ''}
                {fmtHours(c!.hours)} h{c!.assignees.length > 1 ? ' each' : ''}
              </span>
            )}
            <span className="flex flex-wrap gap-0.5">
              {(c!.assignees.length ? c!.assignees.map(who) : ['Unassigned']).map((n, i) => (
                <span key={i} className="rounded-full bg-surface-solid px-1.5 text-[11px] font-bold text-ink">{n}</span>
              ))}
            </span>
          </>
        )}
      </button>
    </td>
  )
})

// A machine runs as long as someone operates it (Tahsin 2026-10-16), so its day is 24 h; the people on it
// are what limit it, and their hours are checked in their own rows.
const MACHINE_DAY = 24

const poTitle = (pos: string[]) => (pos.length ? `PO ${pos.join(', ')}` : 'No PO number')
// The "to ship" hover (Tahsin 2026-11-03): the total by client first — the row adds up every client's orders, so 135 can be
// FirstClub 130 + Hyperpure 5 — then each order.
function shipTitle(r: PlannerRow): string {
  if (!r.sos.length) return 'No open orders for this product.'
  const by = new Map<string, number>()
  for (const s of r.sos) by.set(s.brand, (by.get(s.brand) ?? 0) + s.units)
  return [`${r.requiredUnits.toLocaleString('en-IN')} still to ship on this product’s open orders, all clients and due dates (orders already shipped or closed are not counted).`,
    'By client:', ...[...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([brand, units]) => `• ${brand}: ${units.toLocaleString('en-IN')}`),
    'Each order:', ...r.sos.map(s => `• ${s.target ? `${fmtWeekday(s.target)} ${fmtDateMonth(s.target)}` : 'no date'} · ${s.brand}: ${s.units.toLocaleString('en-IN')}${s.missed ? ' (target missed)' : ''} · ${poTitle(s.poNumbers)}`)].join('\n')
}
const closedTitle = (pos: string[]) => `Closed: shipped, closed or expired — no longer planned · ${poTitle(pos)}`
// Marked in Incoming demand's PO aggregator (Tahsin 2026-11-03): grey and struck through, never planned.
// The PO lapsed (status expired): dark red, whatever shipped (Tahsin 2026-11-03).
const expiredTitle = (pos: string[]) => `Expired: the PO lapsed — no longer planned · ${poTitle(pos)}`
const closedShortTitle = (pos: string[]) => `Closed before it all shipped (see the reason in Progress) — not planned · ${poTitle(pos)}`
// A past order's fill: ≥ 90% green, 50–89% amber, 1–49% red, 0% grey (Tahsin 2026-10-18).
const fillOf = (shipped: number, units: number) => (units ? Math.min(100, Math.round((shipped / units) * 100)) : 0)
const fillPct = (shipped: number, units: number) => `${fillOf(shipped, units)}%`
const fillTone = (shipped: number, units: number): MarkTone => { const p = fillOf(shipped, units); return p >= 90 ? 'good' : p >= 50 ? 'part' : p > 0 ? 'low' : 'none' }

// An order on its day, as one small mark the size of the made-by icon (Tahsin 2026-10-21: the red pills took too much
// room for what they say). Everything is in the hover text. Open: a solid red flag (ringed = its target is missed) or
// a red ⚠ when it is at risk. Past its date: an outline flag coloured by how much shipped.
export type MarkTone = 'due' | 'missed' | 'good' | 'part' | 'low' | 'none' | 'closed' | 'expired'
const MARK_CLASS: Record<MarkTone, string> = { due: 'text-bad', missed: 'text-bad rounded-full ring-1 ring-bad ring-offset-1 ring-offset-surface-solid', good: 'text-good', part: 'text-warn', low: 'text-bad opacity-70', none: 'text-ink-faint', closed: 'text-ink-faint opacity-60 line-through', expired: 'text-[#991b1b] dark:text-[#e05a5a]' }
export function OrderMark({ tone, risk, title, brand }: { tone: MarkTone; risk?: boolean; title: string; brand?: string }) {
  const Icon = risk ? AlertTriangle : Flag
  const solid = tone === 'due' || tone === 'missed'
  return (
    <span title={title} aria-label={title} className={`mx-0.5 inline-flex items-center gap-px align-middle ${MARK_CLASS[tone]}`}>
      <Icon size={11} strokeWidth={2.25} fill={solid && !risk ? 'currentColor' : 'none'} aria-hidden />
      {brand && <span className="font-mono text-[9px] font-bold leading-none" aria-hidden>{clientCode(brand)}</span>}
    </span>
  )
}

/** Two letters for a client on a mark (Tahsin 2026-10-21): the first two words' initials (Blinkit Hyderabad → BH,
 *  Zomato Hyperpure → ZH), a one-word name's capitals (FirstClub → FC), else its first two letters (NOICE → NO). */
export function clientCode(brand: string): string {
  const words = brand.trim().split(/\s+/).filter(w => /[A-Za-z]/.test(w))
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  const w = words[0] ?? brand
  const caps = w.replace(/[^A-Z]/g, '')
  return (caps.length >= 2 ? caps.slice(0, 2) : w.replace(/[^A-Za-z]/g, '').slice(0, 2)).toUpperCase()
}

// A family's header: name, how it is filled, its Raw / Pack order boxes, and per day the filling planned and
// the orders due (one flag per client; hover lists the PO numbers).
function FamilyHead({ fam, rows, days, today, start, tasks, condensed, onMaterial, headStep = 'filling_casing' }: {
  fam: FamilyLite | null; rows: PlannerRow[]; days: string[]; today: string; start?: string; headStep?: Step
  tasks?: PlannerResponse['tasks']; condensed: boolean; onMaterial?: PlanGridProps['onMaterial']
}) {
  const box = (m: 'raw' | 'pack') => !!tasks?.some(t => t.kind === 'order' && t.familyId === fam?.id && t.material === m && t.forStart === start)
  return (
    <tbody className="planner-family">
      <tr>
        <td className="sticky left-0 z-10 border-r border-t-2 border-line bg-surface-solid px-3 py-2 align-top">
          <div className="font-display text-base font-bold tracking-tight">{fam ? fam.name : 'Not in a family'}</div>
          {fam ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="rounded-full border border-line px-2 py-0.5 font-bold text-ink-soft">{FILLING_LABEL[fam.filling]}</span>
              {!condensed && onMaterial && (['raw', 'pack'] as const).map(m => (
                <label key={m} className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-0.5 font-bold print:hidden ${box(m) ? 'border-warn bg-warn-soft text-warn' : 'border-line text-ink-soft'}`}
                  title={box(m) ? 'An order task is on the buyer’s day sheet. Untick to remove it.' : `Tick if ${m === 'raw' ? 'raw material' : 'packing material'} must be ordered for this week`}>
                  <input type="checkbox" className="accent-warn" checked={box(m)} onChange={e => onMaterial(fam.id, m, e.target.checked)} />
                  {m === 'raw' ? 'Raw' : 'Pack'}: {box(m) ? 'order' : 'in stock'}
                </label>
              ))}
            </div>
          ) : <div className="mt-1 text-[11px] text-ink-faint">Put these in a family on the Rhythm page to plan them from the rhythm.</div>}
        </td>
        {days.map(d => {
          const filled = rows.reduce((a, r) => a + (cellOf(r, headStep, d)?.plannedUnits ?? 0), 0)
          const byBrand = (sos: (r: PlannerRow) => PlannerRow['sos']) => {
            const due = new Map<string, { units: number; shipped: number; pos: Set<string>; risk: boolean }>()
            for (const r of rows) for (const s of sos(r)) if (s.target === d) {
              const x = due.get(s.brand) ?? { units: 0, shipped: 0, pos: new Set<string>(), risk: false }
              x.units += s.units; x.shipped += s.shipped ?? 0; s.poNumbers.forEach(n => x.pos.add(n)); x.risk ||= !!s.atRisk; due.set(s.brand, x)
            }
            return due
          }
          const due = byBrand(r => r.sos), closed = byBrand(r => (r.closedSos ?? []).filter(s => !s.closedShort && !s.expired)), wont = byBrand(r => (r.closedSos ?? []).filter(s => s.closedShort)), expired = byBrand(r => (r.closedSos ?? []).filter(s => s.expired && !s.closedShort))
          return (
            <td key={d} className={`border-r border-t-2 border-line bg-surface-solid px-1 py-1.5 text-center align-top ${d === today ? todayBg : ''}`}>
              {filled > 0 && (
                <span className="block text-[11px] font-bold text-ink-soft"
                  title={[`${STEP_LABEL[headStep]} planned for ${fmtWeekday(d)} ${fmtDateMonth(d)}, every product in ${fam ? fam.name : 'this group'} added up. It can include packing ahead for orders due on later days, so it need not match the ⚑ orders due this day.`,
                    ...rows.flatMap(r => { const c = cellOf(r, headStep, d); return c?.plannedUnits ? [`• ${withPack(r.displayName, r.packSizeGrams)}: ${c.plannedUnits.toLocaleString('en-IN')}`] : [] })].join('\n')}>
                  {headStep === 'filling_casing' ? 'Filling' : STEP_LABEL[headStep]} planned {filled.toLocaleString('en-IN')}
                </span>
              )}
              {[...due].map(([brand, x]) => (
                <OrderMark key={brand} brand={brand} tone="due" risk={x.risk} title={`${x.risk ? 'At risk: at least one of these orders is not planned to be filled by this date — open the products to see which.\n' : ''}Orders due ${fmtWeekday(d)} ${fmtDateMonth(d)} from ${brand}: ${x.units.toLocaleString('en-IN')} still to ship, all products in this family · ${poTitle([...x.pos])}`} />
              ))}
              {[...closed].map(([brand, x]) => (
                <OrderMark key={`c-${brand}`} brand={brand} tone={fillTone(x.shipped, x.units)} title={`${closedTitle([...x.pos])} · ${brand} · ${x.shipped.toLocaleString('en-IN')} of ${x.units.toLocaleString('en-IN')} shipped (${fillPct(x.shipped, x.units)})`} />
              ))}
              {[...expired].map(([brand, x]) => (
                <OrderMark key={`e-${brand}`} brand={brand} tone="expired" title={`${expiredTitle([...x.pos])} · ${brand} · ${x.shipped.toLocaleString('en-IN')} of ${x.units.toLocaleString('en-IN')} shipped (${fillPct(x.shipped, x.units)})`} />
              ))}
              {[...wont].map(([brand, x]) => (
                <OrderMark key={`w-${brand}`} brand={brand} tone="closed" title={`${closedShortTitle([...x.pos])} · ${brand} · ${x.shipped.toLocaleString('en-IN')} of ${x.units.toLocaleString('en-IN')} shipped (${fillPct(x.shipped, x.units)})`} />
              ))}
            </td>
          )
        })}
      </tr>
    </tbody>
  )
}

// Hours per person (by team) and per machine, under the grid in the same day columns.
function HoursBody({ hours, teams, buffers, families, dates, days, today, who }: {
  hours: PlannerResponse['hours']; teams: PlannerResponse['teams']; buffers: PlannerResponse['buffers']; families: FamilyLite[]
  dates: string[]; days: string[]; today: string; who: (u: string) => string
}) {
  const at = (arr: number[], d: string) => arr[dates.indexOf(d)] ?? 0
  const head = (label: string) => (
    <tr><td className={`sticky left-0 z-10 border-r border-t-2 border-line bg-surface-solid px-3 py-2 ${eyebrow}`}>{label}</td>
      {days.map(d => <td key={d} className={`border-r border-t-2 border-line bg-surface-solid ${d === today ? todayBg : ''}`} />)}</tr>
  )
  const bar = (h: number, cap: number, d: string, extra?: ReactNode) => {
    const over = h > cap + 1e-9, cls = over ? 'bg-bad' : cap && h > cap * 0.9 ? 'bg-warn' : 'bg-good'
    return (
      <td key={d} className={`border-b border-r border-line-soft px-2 py-1.5 align-top ${d === today ? todayBg : ''}`}>
        {!cap && !h ? <span className="text-[11px] text-ink-faint">off</span>
          : !cap ? <span className="text-[11px] font-bold text-bad">off · {fmtHours(h)} h booked</span> : (
          <>
            <div className="flex items-center justify-between gap-1 text-[11px]">
              <span className={`font-mono ${over ? 'font-bold text-bad' : 'text-ink-soft'}`}>{fmtHours(h)} / {fmtHours(cap)} h</span>
              {over && <Badge tone="bad">over</Badge>}
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded bg-line-soft"><i className={`block h-full ${cls}`} style={{ width: `${cap ? Math.min(100, (h / cap) * 100) : 100}%` }} /></div>
          </>
        )}
        {extra}
      </td>
    )
  }
  const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay()
  const groups = [...teams.map(t => ({ id: t.id as string | null, name: t.name })), { id: null, name: 'Not on a team' }]
  const anyMachine = { ffs: families.some(f => f.filling === 'ffs'), small: families.some(f => f.filling === 'small') }
  return (
    <tbody className="planner-hours print:hidden">
      {anyMachine.ffs || anyMachine.small ? head('Machines · one product at a time') : null}
      {anyMachine.ffs && (
        <tr><td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-6 pr-2 text-xs font-bold text-ink-soft">FFS</td>
          {days.map(d => bar(at(hours.ffs.hours, d), MACHINE_DAY, d,
            at(hours.ffs.runs, d) > 0 && <span className="mt-0.5 block text-[10px] text-ink-faint">{at(hours.ffs.runs, d)} run{at(hours.ffs.runs, d) > 1 ? 's' : ''}{at(hours.ffs.changeovers, d) ? ` · ${at(hours.ffs.changeovers, d)} changeover${at(hours.ffs.changeovers, d) > 1 ? 's' : ''}` : ''}</span>))}</tr>
      )}
      {anyMachine.small && (
        <tr><td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-6 pr-2 text-xs font-bold text-ink-soft">Small machine</td>
          {days.map(d => bar(at(hours.small.hours, d), MACHINE_DAY, d,
            at(hours.small.units, d) > 0 && <span className="mt-0.5 block text-[10px] text-ink-faint">{at(hours.small.units, d).toLocaleString('en-IN')} / {hours.small.dailyMax.toLocaleString('en-IN')} packs</span>))}</tr>
      )}
      {groups.map(g => {
        const ppl = hours.people.filter(p => p.teamId === g.id && (g.id !== null || p.hours.some(h => h > 0)))
        if (!ppl.length) return null
        return [
          <tr key={`h-${g.id}`}><td className={`sticky left-0 z-10 border-r border-t-2 border-line bg-surface-solid px-3 py-2 ${eyebrow}`}>Hours · {g.name}</td>
            {days.map(d => (
              <td key={d} className={`border-r border-t-2 border-line bg-surface-solid px-2 text-[10px] font-bold text-accent-ink ${d === today ? todayBg : ''}`}>
                {(b => (b ? `+ ${fmtHours(b.hours)} h buffer, kept free` : ''))(buffers.find(x => x.teamId === g.id && x.weekday === weekday(d)))}
              </td>
            ))}</tr>,
          ...ppl.map(p => (
            <tr key={p.id}><td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-6 pr-2 text-xs font-bold text-ink">{who(p.id)}</td>
              {days.map(d => bar(at(p.hours, d), at(p.cap, d), d))}</tr>
          )),
        ]
      })}
    </tbody>
  )
}

// Tasks with no product (routine ones from the rhythm, material orders, anything added) as the last row of
// the task / sub-task section: one square per day, click a task to edit it, + to add one.
function TasksBody({ tasks, days, today, who, condensed, onOpen }: {
  tasks: PlannerResponse['tasks']; days: string[]; today: string; who: (u: string) => string; condensed: boolean
  onOpen?: PlanGridProps['onTaskOpen']
}) {
  return (
    <tbody className="planner-product">
      <tr>
        <td className="planner-head sticky left-0 z-10 border-r border-t-2 border-line px-3 py-2 align-top">
          <div className="font-display text-[15px] font-bold tracking-tight">Other tasks</div>
          <div className="text-[11px] text-ink-faint print:hidden">Routine tasks, material orders and anything added here. They print on day sheets.</div>
        </td>
        {days.map(d => (
          <td key={d} className={`border-r border-t-2 border-line px-1 py-1 align-top ${d === today ? todayBg : 'planner-head'}`}>
            <div className="flex flex-col gap-1">
              {tasks.filter(t => t.date === d).map(t => (
                <button key={t.id} type="button" disabled={!onOpen} onClick={() => onOpen?.(d, t)} title={taskTip(t)}
                  className={`relative flex flex-col rounded-lg border px-1.5 py-1 pr-4 text-left text-[11px] ${t.kind === 'order' ? 'border-warn bg-warn-soft' : 'border-line bg-surface-solid'} ${t.done ? 'opacity-60' : ''}`}>
                  <MadeBy bySystem={t.bySystem} className="absolute right-1 top-1" />
                  <span className={`${t.kind === 'order' ? 'font-bold' : 'italic'} ${t.done ? 'line-through' : ''}`}>{taskLabel(t)}</span>
                  {t.units != null && <span className="font-mono font-bold">{t.units.toLocaleString('en-IN')} <span className={`font-sans text-[10px] font-bold ${t.doneUnits == null ? 'text-ink-faint' : t.doneUnits >= t.units ? 'text-good' : 'text-warn'}`}>{d > today ? '' : t.doneUnits == null ? 'not entered' : `actual ${t.doneUnits.toLocaleString('en-IN')}`}</span></span>}
                  <span className="text-ink-soft">{t.assignees.length ? t.assignees.map(who).join(', ') : 'nobody'}{t.hours ? ` · ${fmtHours(t.hours)} h` : ''}</span>
                </button>
              ))}
              {onOpen && !condensed && (
                <button type="button" onClick={() => onOpen(d, null)} aria-label={`Add a task on ${fmtDay(d)}`}
                  className="rounded-lg border border-dashed border-line py-0.5 text-[11px] text-ink-faint hover:text-ink print:hidden">+</button>
              )}
            </div>
          </td>
        ))}
      </tr>
    </tbody>
  )
}
