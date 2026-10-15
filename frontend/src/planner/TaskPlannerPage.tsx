import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiGet, apiPatch } from '../api/client'
import PlanGrid from './PlanGrid'
import { STEP_LABEL, type PlannerResponse, type Step } from './types'
import { addDays, fmtDayMonth } from './dates'
import { errorText, hasWork, visibleProducts, type Filter } from './view'
import { btn, eyebrow, field, popover } from './ui'
import './planner.css'

const FILTERS: [Filter, string][] = [['all', 'All products'], ['short', 'Still short'], ['soon', 'Due in next 3 days'], ['behind', 'Behind or missing actuals']]

export default function TaskPlannerPage() {
  const [data, setData] = useState<PlannerResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())        // products start collapsed
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [toast, setToast] = useState<string | null>(null)

  // Returns what it loaded (or null), so a change can compare the grid before and after itself (undo, Task 12).
  const load = useCallback(async (start?: string): Promise<PlannerResponse | null> => {
    try {
      const r = await apiGet<PlannerResponse>(`/planner${start ? `?start=${start}` : ''}`)
      setData(r); setErr(null)
      return r
    } catch { setErr('Could not load the plan. Check the connection and reload.'); return null }
  }, [])
  useEffect(() => { void load() }, [load])
  const reload = useCallback(() => load(data?.start), [load, data?.start])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2600)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelected(new Set()) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const rows = useMemo(() => (data ? visibleProducts(data, { query, filter, only: null, condensed: false }) : []), [data, query, filter])

  const toggleStep = async (ourSku: string, step: Step, on: boolean) => {
    const planned = data?.products.find(r => r.ourSku === ourSku)?.steps.find(s => s.step === step)?.cells
      .some(c => c.date >= data.today && hasWork(c))
    if (!on && planned && !window.confirm(`Untick ${STEP_LABEL[step]}? Its plan for today and later is removed. Past days keep their counts.`)) return
    try {
      await apiPatch(`/planner/products/${encodeURIComponent(ourSku)}/steps`, { step, on })
      await reload()
    } catch (e) { setErr(errorText(e)) }
  }

  if (!data) return <div className="p-4 text-sm text-ink-soft">{err ?? 'Loading the plan…'}</div>
  const shortCount = data.products.filter(r => r.shortSteps.length).length

  return (
    <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-4 p-4 text-ink">
      <header className="flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight">Task Planner</h1>
          <p className="text-xs leading-relaxed text-ink-faint">Who does what, each day · milling is planned in the Milling Planner</p>
        </div>
      </header>
      {err && <p role="alert" className="text-xs text-bad">{err}</p>}

      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <input type="search" className={`${field} w-44`} placeholder="Find a product" aria-label="Find a product" value={query} onChange={e => setQuery(e.target.value)} />
            <select className={field} aria-label="Show" value={filter} onChange={e => setFilter(e.target.value as Filter)}>
              {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <button type="button" className={btn} onClick={() => setOpen(new Set(data.products.map(r => r.ourSku)))}>Expand all</button>
            <button type="button" className={btn} onClick={() => setOpen(new Set())}>Collapse all</button>
            <span className="text-xs text-ink-faint">{data.products.length} products · {shortCount} still short · showing {rows.length}</span>
            <details className="relative">
              <summary className="cursor-pointer list-none text-xs font-bold text-accent-ink underline decoration-line underline-offset-2">ⓘ Colours</summary>
              <div className={`${popover} absolute right-0 top-[calc(100%+6px)] z-40 flex w-64 flex-col gap-2 p-3 text-xs`}>
                {[['bg-accent-soft', 'Planned'], ['bg-good-soft', 'Done in full'], ['bg-warn-soft', 'Partly done'], ['bg-bad-soft', 'Nothing done'],
                  ['border border-dashed border-ink-faint', 'Past day, actual not entered'], ['shadow-[inset_0_0_0_2px_var(--color-bad)]', 'After the last dispatch target']]
                  .map(([cls, label]) => <span key={label} className="inline-flex items-center gap-1.5"><i className={`inline-block h-3.5 w-3.5 rounded ${cls}`} />{label}</span>)}
              </div>
            </details>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-t-2xl border border-b-0 border-line bg-surface px-3 py-2 backdrop-blur-lg print:hidden" aria-label="Dates shown">
          <span className={`mr-auto ${eyebrow}`}>Showing 7 days</span>
          <button type="button" className={btn} aria-label="Previous 7 days" onClick={() => load(addDays(data.start, -7))}>‹</button>
          <label className={`inline-flex items-center gap-1.5 ${eyebrow}`}>
            Start <input type="date" className={field} aria-label="Plan start date" value={data.start} onChange={e => e.target.value && load(e.target.value)} />
          </label>
          <span className="px-1.5 font-display text-sm font-bold">→ {fmtDayMonth(data.dates[6])}</span>
          <button type="button" className={btn} aria-label="Next 7 days" onClick={() => load(addDays(data.start, 7))}>›</button>
        </div>

        <PlanGrid
          rows={rows} dates={data.dates} today={data.today} people={data.people}
          isOpen={s => open.has(s)} condensed={false} pulse={null} selected={selected}
          onToggleOpen={s => setOpen(o => { const n = new Set(o); if (n.has(s)) n.delete(s); else n.add(s); return n })}
          onToggleStep={toggleStep}
          onCellClick={key => setSelected(new Set([key]))}
        />
      </section>

      {toast && (
        <div role="status" aria-live="polite" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] left-1/2 z-50 max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-xs font-bold text-canvas shadow-xl print:hidden">{toast}</div>
      )}
    </div>
  )
}
