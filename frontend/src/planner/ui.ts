import { buttonClasses } from '../ui/Button'

// The Task Planner's class strings, in one place, built on the shared design system (ui/Button +
// the index.css tokens) so the page matches the rest of MFlow. Reference: challans/SalesOrderDispatcherPage.
// bg-surface is translucent glass. Anything that floats over content or stays stuck while the grid
// scrolls uses bg-surface-solid, or the rows underneath show through.
export const btn = buttonClasses('ghost')
export const btnPrimary = buttonClasses('primary')
export const field = 'rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink backdrop-blur-lg'
export const numField = 'rounded-lg border border-line bg-surface-solid px-2.5 py-1.5 font-mono text-base font-bold text-ink'
// A box you can type in, inside a grid cell: bordered so it reads as editable (Tahsin 2026-11-20). A locked
// (disabled) one loses the border and shows as plain text.
export const cellInput = 'rounded border border-ink/30 bg-surface-solid px-1 py-0.5 text-right font-mono text-[13px] font-semibold text-ink outline-none hover:border-ink/60 focus:border-accent focus:ring-2 focus:ring-accent disabled:cursor-not-allowed disabled:border-transparent disabled:bg-transparent disabled:font-normal disabled:text-ink-soft'
// The planner's go-to action (Dispatch): solid ink, calmer than the gradient primary (Tahsin 2026-11-20).
export const btnGo = 'inline-flex items-center justify-center gap-1 rounded-lg bg-ink px-3 py-1.5 text-xs font-bold text-canvas shadow-sm hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35'
export const eyebrow = 'text-[11px] font-bold uppercase tracking-wide text-ink-faint'
export const popover = 'rounded-2xl border border-line bg-surface-solid text-ink shadow-xl'
export const personChip = 'rounded-full bg-accent-soft px-2.5 py-1 text-xs font-bold text-accent-ink'

// Pack size, for telling apart products that share a name (Khapli Atta 400 g / 1 kg / 2 kg — Tahsin 2026-10-18).
export const fmtPack = (g: number) => (g >= 1000 ? `${g / 1000} kg` : `${g} g`)
// The name with its pack size, unless the name already says it.
export const withPack = (name: string, g: number | null) => (g && !/\d\s*(g|gm|kg)\b/i.test(name) ? `${name} · ${fmtPack(g)}` : name)
