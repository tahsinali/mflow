import type { Cell, PlannerResponse, PlannerRow, Step, StepRow } from './types'
import { addDays } from './dates'

// Pure view logic shared by the grid, selection, paste and print. Rows are the VISIBLE sub-task rows:
// bulk actions address (visible row × visible day), so unticked steps and collapsed products are never written.
export type Filter = 'all' | 'short' | 'soon' | 'behind' | 'today'

// People not in MFlow are assigned by name, stored as 'name:<Name>' (mirrors backend plannerMath).
export const GUEST_PREFIX = 'name:'
export const isGuest = (u: string) => u.startsWith(GUEST_PREFIX)
/** An assignee's display name: the employee's name, the typed name, or 'Former employee'. */
export const personName = (u: string, names: Map<string, string>) =>
  names.get(u) ?? (isGuest(u) ? u.slice(GUEST_PREFIX.length) : 'Former employee')

export const cellKey = (ourSku: string, step: Step, date: string) => `${ourSku}|${step}|${date}`
export function parseCellKey(key: string): { ourSku: string; step: Step; date: string } {
  const date = key.slice(-10), rest = key.slice(0, -11), i = rest.lastIndexOf('|')
  return { ourSku: rest.slice(0, i), step: rest.slice(i + 1) as Step, date }
}
export const hasWork = (c?: Cell) => !!c && (c.plannedUnits > 0 || c.assignees.length > 0)
export const cellOf = (row: PlannerRow, step: Step, date: string): Cell | undefined =>
  row.steps.find(s => s.step === step)?.cells.find(c => c.date === date)

/** A day's target from the POs (Tahsin 2026-11-03: typing it in was unnecessary). It covers the orders due by the next
 *  due date from this day (after the last one, every open order), less this step's work already planned on the
 *  other days from today up to that date (Tahsin 2026-11-03: so a split over two days does not ask for it twice).
 *  Past days are left out: their work has mostly shipped already, and shipped units are not in what is still to ship.
 *  Only a suggestion for a line with no plan yet; the box stays editable. null = nothing left to plan. */
export function poTarget(row: PlannerRow, step: Step, date: string, today: string):
  { units: number; due: string; need: number; planned: number; parts: { brand: string; units: number }[] } | null {
  const open = row.sos.filter(s => s.target && s.units > 0)
  const due = open.filter(s => s.target! >= date).map(s => s.target!).sort()[0] ?? open.map(s => s.target!).sort().pop()
  if (!due) return null
  const by = open.filter(s => s.target! <= due)
  const need = by.reduce((a, s) => a + s.units, 0)
  const planned = (row.steps.find(s => s.step === step)?.cells ?? [])
    .filter(c => c.date !== date && c.date >= today && c.date <= due).reduce((a, c) => a + c.plannedUnits, 0)
  const units = need - planned
  if (units <= 0) return null
  const parts = new Map<string, number>()
  for (const s of by) parts.set(s.brand, (parts.get(s.brand) ?? 0) + s.units)
  return { units, due, need, planned, parts: [...parts].map(([brand, units]) => ({ brand, units })) }
}
export const poTargetNote = (t: NonNullable<ReturnType<typeof poTarget>>, fmt: (d: string) => string) =>
  `From the POs due by ${fmt(t.due)}: ${t.parts.map(p => `${p.brand} ${p.units.toLocaleString('en-IN')}`).join(' + ')}` +
  `${t.planned ? `, less ${t.planned.toLocaleString('en-IN')} already planned on other days` : ''}. Change it if needed.`

/** Print drops days nobody has work on. */
export const shownDates = (rows: PlannerRow[], dates: string[], condensed: boolean): string[] =>
  condensed ? dates.filter(d => rows.some(r => r.steps.some(s => s.on && hasWork(s.cells.find(c => c.date === d))))) : dates

/** The sub-task rows under a product: active steps; print keeps only those with work in the shown days. */
export function shownSteps(row: PlannerRow, open: boolean, condensed: boolean, dates: string[]): StepRow[] {
  if (!row.inCatalog || (!open && !condensed)) return []
  // Stickering / batch-coding are one task a day now (Tahsin 2026-10-21), not a line per product: their rows show only
  // while a product still has such a line in view (an older plan, or one added by hand).
  const pouchPrep = (st: string) => st === 'stickering' || st === 'batch_coding'
  return row.steps.filter(s => s.on && (!(condensed || pouchPrep(s.step)) || s.cells.some(c => dates.includes(c.date) && hasWork(c))))
}

export const gridRows = (rows: PlannerRow[], isOpen: (ourSku: string) => boolean, condensed: boolean, dates: string[]) =>
  rows.flatMap(r => shownSteps(r, isOpen(r.ourSku), condensed, dates).map(s => ({ ourSku: r.ourSku, step: s.step })))

/** The channels (clients, as their order flags name them) with an order in this window, A–Z. */
export const channelsOf = (data: PlannerResponse): string[] =>
  [...new Set(data.products.flatMap(r => [...r.sos, ...(r.closedSos ?? [])].map(s => s.brand)))].sort((a, b) => a.localeCompare(b))

/** A product with an order from any of these channels in the window (Tahsin 2026-11-03); none ticked = every product. */
export const inChannels = (r: PlannerRow, channels: Set<string> | undefined): boolean =>
  !channels?.size || [...r.sos, ...(r.closedSos ?? [])].some(s => channels.has(s.brand))

export function visibleProducts(data: PlannerResponse, o: { query: string; filter: Filter; only: Set<string> | null; condensed: boolean; channels?: Set<string> }): PlannerRow[] {
  // Server order (required units desc, then name) is kept as-is: the grid never re-sorts while editing.
  if (o.condensed) return data.products.filter(r => inChannels(r, o.channels) && r.steps.some(s => s.on && s.cells.some(c => c.assignees.length > 0)))
  if (o.only) return data.products.filter(r => o.only!.has(r.ourSku))
  const q = o.query.trim().toLowerCase()
  const soonBy = addDays(data.today, 2)
  return data.products.filter(r => inChannels(r, o.channels) &&
    (!q || r.displayName.toLowerCase().includes(q) || r.ourSku.toLowerCase().includes(q)) &&
    (o.filter !== 'short' || r.shortSteps.length > 0) &&
    (o.filter !== 'soon' || (!!r.firstTarget && r.firstTarget <= soonBy)) &&
    (o.filter !== 'behind' || r.behind) &&
    (o.filter !== 'today' || dispatchToday(r, data.today)))
}

/** Slated for dispatch today: a dispatch planned for today, or an order due today. */
export const dispatchToday = (r: PlannerRow, today: string): boolean =>
  (cellOf(r, 'dispatch', today)?.plannedUnits ?? 0) > 0 || r.sos.some(s => s.target === today)

// The step filter above the grid: one kind of work across every product (Tahsin 2026-10-17: "how am I doing for
// each task type"). 'all' = every step, the summary row on Dispatch.
export type StepFilter = Step | 'all'

/** One step only: products that do it, each showing just that step's row. */
export function narrowToStep(rows: PlannerRow[], step: StepFilter): PlannerRow[] {
  if (step === 'all') return rows
  return rows.filter(r => r.inCatalog && r.steps.some(s => s.step === step && s.on)).map(r => ({ ...r, steps: r.steps.filter(s => s.step === step) }))
}

/** Per day, across every product, for one step: planned, done (null = no actual entered yet on any of them), and
 *  notEntered = planned units on cells with no actual yet (so a missing count does not read as behind). */
/*  lines = each product's part of the day, for the hover text, so the total can be checked line by line. */
export type DayLine = { ourSku: string; displayName: string; packSizeGrams: number | null; planned: number; done: number | null; shipped: boolean }
export type DayTotal = { planned: number; done: number | null; notEntered: number; lines: DayLine[] }
export function stepTotals(rows: PlannerRow[], dates: string[], step: Step = 'dispatch'): Map<string, DayTotal> {
  const out = new Map(dates.map(d => [d, { planned: 0, done: null as number | null, notEntered: 0, lines: [] as DayLine[] }]))
  for (const r of rows) for (const s of r.steps) if (s.step === step && s.on) for (const c of s.cells) {
    const t = out.get(c.date)
    if (!t) continue
    if (c.plannedUnits || c.doneUnits != null) t.lines.push({ ourSku: r.ourSku, displayName: r.displayName, packSizeGrams: r.packSizeGrams, planned: c.plannedUnits, done: c.doneUnits, shipped: !!c.shipped })
    t.planned += c.plannedUnits
    if (c.doneUnits != null) t.done = (t.done ?? 0) + c.doneUnits
    else t.notEntered += c.plannedUnits
  }
  return out
}
export const dispatchTotals = (rows: PlannerRow[], dates: string[]) => stepTotals(rows, dates, 'dispatch')

const ERRORS: Record<string, string> = {
  invalid_reason: 'Pick a close reason from the list.',
  reason_required: 'Pick a close reason.',
  forbidden: 'You do not have access to do that.',
  done_in_future: 'Actual counts can only be entered for today or earlier.',
  unknown_assignee: 'One of those people is not on the employee list for that day.',
  step_off: 'Tick that step under the product first.',
  unknown_product: 'That product is no longer in the plan. Reload the page.',
  too_many_cells: 'Too many cells at once. Paste at most 500.',
  invalid_value: 'That value is not valid.',
  past_day: 'A day gone by keeps its crew.',
  name_is_employee: 'That is the name of an employee. Pick a different name.',
  invalid_name: 'Type a name of at most 40 characters.',
  not_found: 'That name is no longer on any plan. Reload the page.',
}
export function errorText(e: unknown): string {
  try { const code = JSON.parse((e as Error).message)?.error; if (ERRORS[code]) return ERRORS[code] } catch { /* non-JSON */ }
  return 'Could not save. Check the connection and try again.'
}

/** A cell change as the server will apply it — a field left out keeps its value; addAssignees adds to the
 *  people already there. Used to show an edit at once, before the save and reload come back. */
export interface LocalPatch { ourSku: string; step: Step; date: string; plannedUnits?: number; doneUnits?: number | null; assignees?: string[]; addAssignees?: boolean; auto?: boolean; person?: string }

/** The plan with these patches applied. Untouched products keep their identity, so the grid skips them. */
export function withPatches(data: PlannerResponse, patches: LocalPatch[]): PlannerResponse {
  const bySku = new Map<string, LocalPatch[]>()
  for (const p of patches) bySku.set(p.ourSku, [...(bySku.get(p.ourSku) ?? []), p])
  return {
    ...data,
    products: data.products.map(r => {
      const mine = bySku.get(r.ourSku)
      if (!mine) return r
      return {
        ...r,
        steps: r.steps.map(s => {
          const here = mine.filter(p => p.step === s.step)
          if (!here.length) return s
          const cells = [...s.cells]
          for (const p of here) {
            const i = cells.findIndex(c => c.date === p.date)
            const old: Cell = i >= 0 ? cells[i] : { date: p.date, plannedUnits: 0, doneUnits: null, assignees: [] }
            const assignees = p.assignees === undefined ? old.assignees
              : p.addAssignees ? [...old.assignees, ...p.assignees.filter(u => !old.assignees.includes(u))] : p.assignees
            // A change to the plan or people is a person's (system icon → person), unless the app made it; a done
            // count alone keeps who made the cell, as the server does.
            const planEdit = p.plannedUnits !== undefined || p.assignees !== undefined
            const next: Cell = { date: p.date, plannedUnits: p.plannedUnits ?? old.plannedUnits, doneUnits: p.doneUnits === undefined ? old.doneUnits : p.doneUnits, assignees,
              bySystem: planEdit ? !!p.auto : old.bySystem }
            // A split line (as the server keeps it): a person's count goes to their share; a whole-line ✓ / ✗ / clear
            // to every share; a plan edit that clears it ends the split. The cell's count is the shares' sum.
            if (old.shares?.length && !(planEdit && !next.plannedUnits && !next.assignees.length)) {
              const shares = old.shares.map(x => (p.doneUnits === undefined ? x
                : p.person ? (x.person === p.person ? { ...x, doneUnits: p.doneUnits } : x)
                : { ...x, doneUnits: p.doneUnits === null ? null : p.doneUnits === 0 ? 0 : x.plannedUnits }))
              next.shares = shares
              next.plannedUnits = old.plannedUnits
              next.assignees = old.assignees
              next.doneUnits = shares.some(x => x.doneUnits != null) ? shares.reduce((a, x) => a + (x.doneUnits ?? 0), 0) : null
            }
            if (i >= 0) cells[i] = next; else cells.push(next)
          }
          return { ...s, cells }
        }),
      }
    }),
  }
}

/** Products grouped by family, in the families' order; products in no family last. Order inside a family is
 *  the server's (required units desc), so the grid still never re-sorts while editing. */
export function byFamily(rows: PlannerRow[], familyIds: string[]): PlannerRow[] {
  const rank = (r: PlannerRow) => { const i = r.familyId ? familyIds.indexOf(r.familyId) : -1; return i < 0 ? familyIds.length : i }
  return rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map(x => x.r)
}

export const fmtHours = (h: number) => (Math.round(h * 10) / 10).toLocaleString('en-IN', { minimumFractionDigits: h < 10 ? 1 : 0, maximumFractionDigits: 1 })

// Counted tasks (Stickering / Batch-coding, Tahsin 2026-10-21): one a day for all products, with a target and an actual.
export const isCounted = (t: { units?: number | null }) => t.units != null
export const taskLabel = (t: { task: string }) => t.task
export const taskTip = (t: { task: string; units?: number | null }) => t.units != null
  ? `${t.task} for all products in one go. Target ${t.units.toLocaleString('en-IN')}: every unit to be delivered in this plan that this day's ${t.task.toLowerCase()} is for, except NOICE (packed from rolls) and Sharbati 5 kg. Enter the actual like a product line.`
  : undefined
