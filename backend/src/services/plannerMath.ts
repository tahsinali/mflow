import { shiftDate } from './attendanceCalendar'

// Pure arithmetic for the Task Planner. No I/O — everything here is unit-tested directly.

// Work order: pouch prep (stickering, batch-coding) first, then grinding / mixing / making, then filling, dispatch.
// making: a product that is made (cooked / fried — Thekua), not mixed (Tahsin 2026-10-18); speed in kg/h like mixing.
export const STEPS = ['stickering', 'batch_coding', 'grinding', 'mixing', 'making', 'filling_casing', 'dispatch'] as const
export type Step = typeof STEPS[number]
export const OPTIONAL_STEPS: readonly Step[] = ['stickering', 'batch_coding', 'grinding', 'mixing', 'making']
// Done on the empty pouch, so never for a product packed from rolls.
export const POUCH_PREP: readonly Step[] = ['stickering', 'batch_coding']
// Pouch prep (stickering, batch-coding) is planned as ONE task a day per step, not per product (Tahsin 2026-10-21).
// Its target counts every pouch except NOICE (packed from rolls — no stickers or codes) and Sharbati 5 kg (needs neither).
export const POUCH_PREP_TASK: Record<'stickering' | 'batch_coding', string> = { stickering: 'Stickering', batch_coding: 'Batch-coding' }
export const needsPouchPrep = (p: { onRolls?: boolean; ourSku: string; displayName?: string | null; packSizeGrams?: number | null }) =>
  !p.onRolls && !isRollKey(p.ourSku) && !(/sharbati/i.test(p.displayName ?? '') && p.packSizeGrams === 5000)
export const ALWAYS_STEPS: readonly Step[] = ['filling_casing', 'dispatch']
export const STEP_LABEL: Record<Step, string> = {
  grinding: 'Grinding', mixing: 'Mixing', making: 'Making', batch_coding: 'Batch-coding', stickering: 'Stickering',
  filling_casing: 'Filling/Casing', dispatch: 'Dispatch',
}

// A catalog product packed from film rolls on the FFS is planned as its own row: '<ourSku>~roll'.
export const ROLL_SUFFIX = '~roll'
export const isRollKey = (k: string): boolean => k.endsWith(ROLL_SUFFIX)
export const baseSku = (k: string): string => (isRollKey(k) ? k.slice(0, -ROLL_SUFFIX.length) : k)

/** Is this step done for this product? In a family the family's steps decide; otherwise the product's own ticks. */
export function stepOn(step: Step, product: { ourSku: string; optionalSteps?: string[] | null; onRolls?: boolean | null }, family?: { steps?: string[] | null } | null): boolean {
  if (ALWAYS_STEPS.includes(step)) return true
  if ((product.onRolls || isRollKey(product.ourSku)) && POUCH_PREP.includes(step)) return false
  return ((family ? family.steps : product.optionalSteps) ?? []).includes(step)
}

/** 0 = Sunday … 6 = Saturday, for a local 'YYYY-MM-DD'. */
export const weekdayOf = (key: string): number => new Date(`${key}T00:00:00Z`).getUTCDay()

// The planner's week runs Wednesday → Tuesday: with no start asked for, the window opens on the most recent
// Wednesday, today if it is one (Tahsin 2026-10-17).
export const WEEK_START_DAY = 3
export const weekStartFor = (today: string): string => shiftDate(today, -((weekdayOf(today) - WEEK_START_DAY + 7) % 7))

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

/** The orders at risk (Tahsin 2026-10-21): not enough filling planned on or before the order's date for it and every
 *  earlier order of the product (a late order counts from today). Worked out from the plan as it stands, so an edit
 *  that covers it clears the mark. */
export function atRiskKeys(targets: Target[], fillCells: CellLite[], today: string, credit: Credit): Set<string> {
  const clamped = targets.map(t => (t.date && t.date < today ? { ...t, date: today } : t))
  return new Set(stepCoverage('filling_casing', clamped, fillCells, today, credit).filter(c => c.short > 0).map(c => c.key))
}

/** Units planned on earlier days that the entered actual says were not done. */
export const behindUnits = (cells: CellLite[], today: string): number =>
  cells.reduce((a, c) => a + (c.date < today && c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : 0), 0)

/** Past cells with a plan but no actual entered yet. */
export const missingActuals = (cells: CellLite[], today: string): CellLite[] =>
  cells.filter(c => c.date < today && c.plannedUnits > 0 && c.doneUnits == null)
