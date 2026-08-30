import type { LaunchItem } from './types'

// ONE definition of a task's state, shared by the board and the calendar. The two views paint it
// differently — the board tints a whole stage tile, the calendar tints a single chip — but they must
// never disagree about what the state IS. Share the classification, not the paint.
//
// Same four states the board has always meant: blocked beats overdue beats done. `overdue` is
// computed server-side in IST (services/productLaunch.ts) and arrives on the payload, so this does
// no date maths of its own.
export type ItemTone = 'done' | 'blocked' | 'late' | 'open' | 'na'

export function itemTone(i: Pick<LaunchItem, 'status' | 'overdue'>): ItemTone {
  if (i.status === 'na') return 'na'
  if (i.status === 'blocked') return 'blocked'
  if (i.status === 'done') return 'done'
  return i.overdue ? 'late' : 'open'
}

/** Chip styling for a single dated task — the calendar's vocabulary. */
export const CHIP: Record<ItemTone, string> = {
  done: 'border-good-edge bg-good-soft text-good-ink',
  blocked: 'border-bad bg-bad-soft text-bad',
  late: 'border-warn bg-warn-soft text-warn',
  open: 'border-line bg-surface text-ink-soft',
  na: 'border-line border-dashed bg-transparent text-ink-faint',
}

export const TONE_LABEL: Record<ItemTone, string> = {
  done: 'completed', blocked: 'blocked', late: 'past due', open: 'on track', na: 'n/a',
}

/** Legend order — reads worst-first, matching how the board's colour rule is stated. */
export const TONE_ORDER: ItemTone[] = ['blocked', 'late', 'open', 'done']

const IST_MS = 5.5 * 60 * 60 * 1000
/** IST calendar day of an instant, as 'YYYY-MM-DD'. Matches the server's istDayKey exactly, so a
 *  task lands on the same day here as it does in the due-date email. */
export const istDayKey = (d: Date | string): string =>
  new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10)
