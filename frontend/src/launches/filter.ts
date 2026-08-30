import type { Launch, LaunchItem } from './types'

// Filter state + the pure logic over it. Deliberately holds NO React and no API import, so it can be
// reasoned about (and exercised) on its own; LaunchFilterBar imports these rather than owning them.
export interface Filters { q: string; assignee: string; category: string }

export const EMPTY_FILTERS: Filters = { q: '', assignee: '', category: '' }
export const UNASSIGNED = '__unassigned__'
/** Filters that thin the TASKS inside a board (as opposed to hiding whole boards). */
export const isItemFiltered = (f: Filters) => !!(f.q || f.assignee)
export const isAnyFiltered = (f: Filters) => !!(f.q || f.assignee || f.category)

const has = (s: string | null | undefined, q: string) => (s ?? '').toLowerCase().includes(q)

/** Returns the launches to render (with each stage's items already thinned), plus the task tally
 *  behind the "N of M tasks" readout. Pure — no fetching, so filtering never hits the network. */
export function applyFilters(launches: Launch[], f: Filters): { launches: Launch[]; shown: number; total: number } {
  const q = f.q.trim().toLowerCase()
  const itemFiltered = isItemFiltered(f)
  let total = 0
  let shown = 0
  const out: Launch[] = []

  for (const l of launches) {
    total += l.stages.reduce((n, s) => n + s.items.length, 0)
    // Category is a LAUNCH fact — it hides the whole board.
    if (f.category && l.category !== f.category) continue

    // A search that matches the launch itself keeps every one of its tasks; otherwise the search
    // falls through to the tasks. So "pancake" gives you that board intact, "artwork" gives you
    // artwork tasks wherever they live.
    const launchMatches = !q || has(l.name, q) || has(l.targetChannel, q) || has(l.category, q) || has(l.ownerName, q)

    const keep = (i: LaunchItem) => {
      if (f.assignee) {
        const mine = f.assignee === UNASSIGNED
          ? !i.ownerUid && !i.ownerName
          : i.ownerUid === f.assignee || i.ownerName === f.assignee
        if (!mine) return false
      }
      // The link is searchable too, so "canva" finds every task carrying a Canva document.
      if (q && !launchMatches) {
        return has(i.title, q) || has(i.ownerName, q) || has(i.notes, q) || has(i.blockedReason, q) || has(i.link, q)
      }
      return true
    }

    const stages = l.stages.map(s => ({ ...s, items: s.items.filter(keep) }))
    const count = stages.reduce((n, s) => n + s.items.length, 0)
    // A board with nothing left to show is noise once you're filtering tasks — drop it.
    if (itemFiltered && count === 0) continue
    shown += count
    out.push({ ...l, stages })
  }
  return { launches: out, shown, total }
}

/** Filter-dropdown options, derived from the data actually in use — no config collection. */
export function categoriesOf(launches: Launch[]): string[] {
  return [...new Set(launches.map(l => l.category).filter(Boolean))].sort()
}
export function ownerNamesOf(launches: Launch[]): string[] {
  const names = new Set<string>()
  for (const l of launches) for (const s of l.stages) for (const i of s.items) {
    if (!i.ownerUid && i.ownerName) names.add(i.ownerName)
  }
  return [...names].sort()
}
