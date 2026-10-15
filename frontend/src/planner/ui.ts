import { buttonClasses } from '../ui/Button'

// The Task Planner's class strings, in one place, built on the shared design system (ui/Button +
// the index.css tokens) so the page matches the rest of MFlow. Reference: challans/SalesOrderDispatcherPage.
// bg-surface is translucent glass. Anything that floats over content or stays stuck while the grid
// scrolls uses bg-surface-solid, or the rows underneath show through.
export const btn = buttonClasses('ghost')
export const btnPrimary = buttonClasses('primary')
export const field = 'rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink backdrop-blur-lg'
export const numField = 'rounded-lg border border-line bg-surface-solid px-2.5 py-1.5 font-mono text-base font-bold text-ink'
export const eyebrow = 'text-[11px] font-bold uppercase tracking-wide text-ink-faint'
export const popover = 'rounded-2xl border border-line bg-surface-solid text-ink shadow-xl'
export const chip = 'whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-[11px] font-semibold text-ink-soft'
export const personChip = 'rounded-full bg-accent-soft px-2.5 py-1 text-xs font-bold text-accent-ink'
