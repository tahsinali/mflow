import type { Cell } from './types'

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
