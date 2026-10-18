import type { Cell, Step } from './types'

// Cell colours (spec): purple = planned; green = done ≥ planned; yellow = partly; red = nothing done;
// dashed grey = past day, actual not entered. Completion colours apply to today and past once an
// actual exists. "After the last target" is an outline added separately, never a fill.
export type Tone = 'empty' | 'planned' | 'met' | 'under' | 'zero' | 'nodone'

export function cellTone(c: Cell | undefined, today: string): Tone {
  if (!c || (!c.plannedUnits && !c.assignees.length && c.doneUnits == null)) return 'empty'
  if (c.date <= today && c.doneUnits != null) return c.doneUnits >= c.plannedUnits ? 'met' : c.doneUnits > 0 ? 'under' : 'zero'
  if (c.date < today) return 'nodone'
  return 'planned'
}

export const TONE_CLASS: Record<Tone, string> = {
  empty: 'border border-dashed border-line text-ink-faint hover:border-accent hover:text-accent-ink',
  planned: 'bg-accent-soft text-accent-ink',
  met: 'bg-good-soft text-good-ink',
  under: 'bg-warn-soft text-warn',
  zero: 'bg-bad-soft text-bad',
  nodone: 'border border-dashed border-ink-faint text-ink-soft',
}

// Duty roster cards: the same status colours as a fill (plus a border so a dashed 'not counted' still reads).
export const CARD_TONE: Record<Tone, string> = {
  empty: 'border-transparent bg-accent-soft',
  planned: 'border-transparent bg-accent-soft',
  met: 'border-transparent bg-good-soft',
  under: 'border-transparent bg-warn-soft',
  zero: 'border-transparent bg-bad-soft',
  nodone: 'border-dashed border-ink-faint bg-surface-solid',
}

// What kind of work a card is: a stripe down its left edge, so it never competes with the status fill
// (Tahsin 2026-10-18). Hues kept clear of the status colours (no green / amber / red / purple).
export const STEP_STRIPE: Record<Step, string> = {
  filling_casing: 'border-l-blue-600',
  stickering: 'border-l-sky-400',
  batch_coding: 'border-l-teal-500',
  grinding: 'border-l-stone-500',
  mixing: 'border-l-pink-500',
  making: 'border-l-orange-700',
  dispatch: 'border-l-slate-600',
}
export const TASK_STRIPE = { routine: 'border-l-zinc-300', order: 'border-l-lime-600' } as const
