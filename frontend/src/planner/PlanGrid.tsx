import type { MouseEvent, ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import Badge from '../ui/Badge'
import { OPTIONAL_STEPS, STEP_LABEL, type Person, type PlannerRow, type Step } from './types'
import { fmtDateMonth, fmtDay, fmtWeekday } from './dates'
import { cellTone, TONE_CLASS } from './cellTone'
import { cellKey, cellOf, hasWork, personName, shownDates, shownSteps } from './view'
import { btn, eyebrow } from './ui'

export interface PlanGridProps {
  rows: PlannerRow[]; dates: string[]; today: string; people: Person[]
  isOpen: (ourSku: string) => boolean; condensed: boolean; pulse: string | null
  selected: Set<string>
  onToggleOpen: (ourSku: string) => void
  onToggleStep: (ourSku: string, step: Step, on: boolean) => void
  onCellClick: (key: string, e: MouseEvent<HTMLButtonElement>) => void
  onCellOpen?: (key: string, rect: DOMRect) => void
  onDaySheet?: (date: string) => void
}

const todayBg = 'bg-warn-soft/40'

export default function PlanGrid(p: PlanGridProps) {
  const days = shownDates(p.rows, p.dates, p.condensed)
  const names = new Map(p.people.map(x => [x.userId, x.name]))
  const who = (u: string) => personName(u, names)
  return (
    <div className="planner-grid-scroll max-h-[calc(100vh-120px)] overflow-auto overscroll-contain rounded-b-2xl border border-line bg-surface shadow-sm backdrop-blur-lg">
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
        {p.rows.map(r => <ProductBody key={r.ourSku} r={r} days={days} open={p.isOpen(r.ourSku)} who={who} {...p} />)}
        {!p.rows.length && (
          <tbody><tr><td colSpan={days.length + 1} className="p-6 text-ink-soft">No products match.</td></tr></tbody>
        )}
      </table>
    </div>
  )
}

function ProductBody({ r, days, open, who, ...p }: PlanGridProps & { r: PlannerRow; days: string[]; open: boolean; who: (u: string) => string }) {
  const steps = shownSteps(r, open, p.condensed, days)
  const shortList = r.shortSteps.map(s => STEP_LABEL[s].toLowerCase()).join(', ')
  const undated = r.sos.filter(s => !s.target)
  return (
    // One <tbody> per product so print can keep a product on one page (break-inside: avoid).
    <tbody id={`p-${r.ourSku}`} className="planner-product">
      <tr className={p.pulse === r.ourSku ? 'planner-pulse' : ''}>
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
              <div className="font-display text-[15px] font-bold tracking-tight">{r.displayName}</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-bold text-accent-ink">
                  {r.requiredUnits.toLocaleString('en-IN')} units{r.requiredKg != null ? ` · ${r.requiredKg.toLocaleString('en-IN')} kg` : ''}
                </span>
                {!r.inCatalog && <Badge tone="warn">not in catalog</Badge>}
                {r.shortSteps.length > 0 && (
                  <span role="img" className="text-warn" title={`Not fully planned: ${shortList}`} aria-label={`Not fully planned: ${shortList}`}>
                    <AlertTriangle className="h-4 w-4" />
                  </span>
                )}
              </div>
              {/* Orders show as target flags in the day columns. Only an order with NO dispatch date has
                  no flag, so it is the one thing listed here (Tahsin 2026-10-15: per-order chips made rows too wide). */}
              {undated.length > 0 && (
                <div className="text-[11px] text-ink-faint">
                  + {undated.length} order{undated.length === 1 ? '' : 's'} with no date ({undated.reduce((a, s) => a + s.units, 0).toLocaleString('en-IN')} units: {undated.map(s => s.brand).join(', ')})
                </div>
              )}
              {open && r.inCatalog && !p.condensed && (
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
                <span key={s.key} className={`planner-flag ${s.missed ? 'missed' : ''}`} title={s.missed ? 'Dispatch target missed' : undefined}>
                  ⚑ {s.brand} · {s.units}{s.missed ? ' · missed' : ''}
                </span>
              ))}
              {!open && !p.condensed && n > 0 && <span className="mt-1 block text-[11px] font-semibold text-accent-ink">{n} planned</span>}
            </td>
          )
        })}
      </tr>
      {steps.map(s => (
        <tr key={s.step}>
          <td className="sticky left-0 z-10 border-b border-r border-line-soft bg-surface-solid py-1.5 pl-10 pr-2 align-middle text-xs font-bold text-ink-soft">{STEP_LABEL[s.step]}</td>
          {days.map(d => <GridCell key={d} r={r} step={s.step} date={d} who={who} {...p} />)}
        </tr>
      ))}
    </tbody>
  )
}

function GridCell({ r, step, date, who, today, selected, onCellClick, onCellOpen }: PlanGridProps & { r: PlannerRow; step: Step; date: string; who: (u: string) => string }) {
  const c = cellOf(r, step, date)
  const tone = cellTone(c, today)
  const key = cellKey(r.ourSku, step, date)
  const isSel = selected.has(key)
  const late = hasWork(c) && !!r.lastTarget && date > r.lastTarget
  const isTarget = r.sos.some(s => s.target === date)
  const small = (t: ReactNode) => <small className="ml-0.5 text-[10px] font-medium opacity-75">{t}</small>
  let q: ReactNode = null
  if (c && tone !== 'empty') {
    q = date <= today && c.doneUnits != null ? <>{c.doneUnits}{small(`/ ${c.plannedUnits} done`)}</>
      : date < today ? <>{c.plannedUnits}{small('done?')}</>
      : <>{c.plannedUnits || '—'}{(step === 'mixing' || step === 'grinding') && r.packSizeGrams ? small(`${(c.plannedUnits * r.packSizeGrams / 1000).toLocaleString('en-IN')} kg`) : null}</>
  }
  return (
    <td className={`border-b border-r border-line-soft p-[3px] ${date === today ? todayBg : ''} ${isTarget ? 'shadow-[inset_-2px_0_0_var(--color-ink-faint)]' : ''}`}>
      <button type="button" data-cell={key} aria-pressed={isSel}
        aria-label={`${r.displayName}, ${STEP_LABEL[step]}, ${fmtDay(date)}`}
        onClick={e => onCellClick(key, e)}
        onDoubleClick={e => onCellOpen?.(key, e.currentTarget.getBoundingClientRect())}
        className={`planner-slot flex min-h-[50px] w-full flex-col justify-center gap-0.5 rounded-xl px-1.5 py-1 text-left text-xs ${TONE_CLASS[tone]} ${tone === 'empty' ? 'items-center' : ''} ${late ? 'shadow-[inset_0_0_0_2px_var(--color-bad)]' : ''} ${isSel ? 'outline-2 outline-offset-0 outline-accent' : ''}`}>
        {tone === 'empty' ? '+' : (
          <>
            <span className="font-mono text-[15px] font-bold">{q}</span>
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
}
