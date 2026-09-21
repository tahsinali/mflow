import type { LabelWageType } from '../attendance/api'

// Monthly / daily tabs for the two month-end screens.
//
// The two pay models share a month grid and a payout sheet and almost nothing else. A monthly
// employee is priced off a fixed divisor and absorbs holidays; a daily wager is priced off their
// own working days, observes no holidays, earns no grace allowance, and their "Days" and "Day
// rate" columns mean different things from the ones directly above them. Read together the sheet
// invites exactly the arithmetic that does not work — Shobhit, 2026-09-21: "reading both together
// doesn't make sense and throws us off instead".
//
// So the two are SEPARATED, not merged and annotated. What stays whole is anything that is one
// thing for the mill: the close, and the blockers that gate it. A tab is a reading lens, never a
// scope for an action that spans the roster.
//
// Rendered only when BOTH groups are actually on screen. A single-wage-type roster gets no tabs at
// all rather than one tab that does nothing.

export type WageTab = LabelWageType

export const WAGE_TAB_LABELS: Record<WageTab, string> = {
  monthly: 'Monthly staff',
  daily: 'Daily wagers',
}

export function WageTypeTabs({ tab, onPick, counts, flags }: {
  tab: WageTab
  onPick: (t: WageTab) => void
  /** How many people are in each group, so the tab says what is behind it before it is opened. */
  counts: Record<WageTab, number>
  /** Optional per-tab attention count (undecided days, say) — a group with work outstanding must
   *  be visible from the tab the user is NOT on, or the split hides the thing that needs doing. */
  flags?: Partial<Record<WageTab, number>>
}) {
  const shown = (['monthly', 'daily'] as WageTab[]).filter(t => counts[t] > 0)
  if (shown.length < 2) return null

  return (
    <div className="flex flex-wrap gap-1.5">
      {shown.map(t => (
        <button key={t} onClick={() => onPick(t)}
          className={`rounded-lg border px-3 py-1.5 text-sm font-medium ${tab === t
            ? 'border-ink bg-ink text-canvas' : 'border-line bg-surface text-ink-soft'}`}>
          {WAGE_TAB_LABELS[t]}
          <span className={tab === t ? ' opacity-70' : ' text-ink-faint'}> {counts[t]}</span>
          {(flags?.[t] ?? 0) > 0 && (
            <span className={`ml-1.5 rounded-full px-1.5 py-0.5 text-[10px] ${tab === t
              ? 'bg-canvas/20' : 'bg-warn-soft text-warn'}`}>
              {flags?.[t]}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}
