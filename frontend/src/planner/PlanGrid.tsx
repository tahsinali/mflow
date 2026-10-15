import { memo, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import Badge from '../ui/Badge'
import { OPTIONAL_STEPS, STEP_LABEL, type Person, type PlannerRow, type Step } from './types'
import { fmtDateMonth, fmtDay, fmtWeekday } from './dates'
import { cellTone, TONE_CLASS } from './cellTone'
import { cellKey, cellOf, hasWork, personName, shownDates, shownSteps } from './view'
import type { Cell } from './types'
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
        {p.rows.map(r => (
          <ProductBody key={r.ourSku} r={r} days={days} open={p.isOpen(r.ourSku)} who={who} today={p.today} condensed={p.condensed}
            pulse={p.pulse === r.ourSku} selected={selKeysOf(p.selected, r.ourSku)}
            onToggleOpen={p.onToggleOpen} onToggleStep={p.onToggleStep} onCellClick={p.onCellClick} onCellOpen={p.onCellOpen} />
        ))}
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
  onToggleOpen: PlanGridProps['onToggleOpen']; onToggleStep: PlanGridProps['onToggleStep']
  onCellClick: PlanGridProps['onCellClick']; onCellOpen: PlanGridProps['onCellOpen']
}

const ProductBody = memo(function ProductBody({ r, days, open, who, selected, ...p }: BodyProps) {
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

// Memoised on plain values: a click or an edit re-renders only the cells it changed.
const GridCell = memo(function GridCell({ cellId: key, c, step, date, who, today, isSel, isTarget, lastTarget, packSizeGrams, label, onCellClick, onCellOpen }: CellProps) {
  const tone = cellTone(c, today)
  const late = hasWork(c) && !!lastTarget && date > lastTarget
  const small = (t: ReactNode) => <small className="ml-0.5 text-[10px] font-medium opacity-75">{t}</small>
  let q: ReactNode = null
  if (c && tone !== 'empty') {
    q = date <= today && c.doneUnits != null ? <>{c.doneUnits}{small(`/ ${c.plannedUnits} done`)}</>
      : date < today ? <>{c.plannedUnits}{small('done?')}</>
      : <>{c.plannedUnits || '—'}{(step === 'mixing' || step === 'grinding') && packSizeGrams ? small(`${(c.plannedUnits * packSizeGrams / 1000).toLocaleString('en-IN')} kg`) : null}</>
  }
  return (
    <td className={`border-b border-r border-line-soft p-[3px] ${date === today ? todayBg : ''} ${isTarget ? 'shadow-[inset_-2px_0_0_var(--color-ink-faint)]' : ''}`}>
      <button type="button" data-cell={key} aria-pressed={isSel}
        aria-label={label}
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
})
