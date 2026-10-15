import { shiftDate } from './attendanceCalendar'

// Pure arithmetic for the Task Planner. No I/O — everything here is unit-tested directly.

export const STEPS = ['grinding', 'mixing', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: readonly Step[] = ['grinding', 'mixing', 'batch_coding', 'stickering']
export const ALWAYS_STEPS: readonly Step[] = ['filling_casing', 'dispatch']
export const STEP_LABEL: Record<Step, string> = {
  grinding: 'Grinding', mixing: 'Mixing', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

export const isStep = (s: unknown): s is Step => typeof s === 'string' && (STEPS as readonly string[]).includes(s)
export const isOptionalStep = (s: unknown): s is Step => typeof s === 'string' && (OPTIONAL_STEPS as readonly string[]).includes(s)
export const isDateKey = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s

// People who are not MFlow users (temporary / contract labour) are assigned by name: stored in
// PlanCell.assignees as 'name:<Name>' next to Firebase uids, so every copy / paste / undo path carries
// them unchanged. They are never checked against the roster and have no My Day page (no login).
export const GUEST_PREFIX = 'name:'
export const isGuest = (u: string): boolean => u.startsWith(GUEST_PREFIX)
export const guestName = (u: string): string => u.slice(GUEST_PREFIX.length)
/** 'name:  ravi  kumar ' → 'name:ravi kumar'; null when empty or over 40 characters. */
export function normalizeGuest(u: string): string | null {
  const n = guestName(u).replace(/\s+/g, ' ').trim()
  return n && n.length <= 40 ? GUEST_PREFIX + n : null
}

export const windowDates = (start: string, n = 7): string[] => Array.from({ length: n }, (_, i) => shiftDate(start, i))
export const fmtDay = (key: string): string =>
  new Date(`${key}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).replace(',', '')
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5)

export interface CellLite { date: string; plannedUnits: number; doneUnits: number | null }
export interface Target { key: string; date: string | null; units: number }
export interface Credit { from: string | null; alreadyDispatched: number }
export interface TargetCheck { key: string; date: string; need: number; covered: number; short: number }

// Shortfall for one step against each dated target, walked in date order with CUMULATIVE demand.
// Targets carry REMAINING units (ordered − dispatched), so:
//   - dispatch counts only the plan from today on; past dispatches are already netted out via Challans;
//   - other steps also credit past work (actual once entered, else the plan) done since the earliest
//     open SO arrived, less what has already shipped on those SOs — otherwise units made for a shipped
//     part of an order would be counted against what is still owed.
export function stepCoverage(step: Step, targets: Target[], cells: CellLite[], today: string, credit: Credit): TargetCheck[] {
  const dated = targets
    .filter((t): t is Target & { date: string } => !!t.date)
    .sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key))
  let need = 0
  return dated.map(t => {
    need += t.units
    let past = 0, ahead = 0
    for (const c of cells) {
      if (c.date > t.date) continue
      if (c.date >= today) ahead += c.plannedUnits
      else if (step !== 'dispatch' && (!credit.from || c.date >= credit.from)) past += c.doneUnits ?? c.plannedUnits
    }
    const covered = Math.max(0, past - credit.alreadyDispatched) + ahead
    return { key: t.key, date: t.date, need, covered, short: Math.max(0, need - covered) }
  })
}

/** Units planned on earlier days that the entered actual says were not done. */
export const behindUnits = (cells: CellLite[], today: string): number =>
  cells.reduce((a, c) => a + (c.date < today && c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : 0), 0)

/** Past cells with a plan but no actual entered yet. */
export const missingActuals = (cells: CellLite[], today: string): CellLite[] =>
  cells.filter(c => c.date < today && c.plannedUnits > 0 && c.doneUnits == null)
