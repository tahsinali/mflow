import type { DayCrew, DayTask, Person } from './types'
import { SECTIONS } from './workView'
import { GUEST_PREFIX, isGuest } from './view'

// The Who row's name matching (Tahsin 2026-11-06, build stage 3). No React here.
export interface NameOption { id: string; name: string; guest: boolean }

/** Employees first, then people not in MFlow, each alphabetical. */
export function nameOptions(people: Person[], guests: string[]): NameOption[] {
  return [
    ...people.map(p => ({ id: p.userId, name: p.name, guest: false })).sort((a, b) => a.name.localeCompare(b.name)),
    ...guests.filter(isGuest).map(g => ({ id: g, name: g.slice(GUEST_PREFIX.length), guest: true })).sort((a, b) => a.name.localeCompare(b.name)),
  ]
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** Suggestions while typing: names starting with the text first, then names with a word starting with it. */
export function suggest(text: string, options: NameOption[], taken: string[], max = 8): NameOption[] {
  const t = norm(text)
  const free = options.filter(o => !taken.includes(o.id))
  if (!t) return free.slice(0, max)
  const starts = free.filter(o => norm(o.name).startsWith(t))
  const words = free.filter(o => !starts.includes(o) && norm(o.name).split(' ').some(w => w.startsWith(t)))
  return [...starts, ...words].slice(0, max)
}

/** The option whose name is exactly the text, ignoring case and spaces. */
export const exactName = (text: string, options: NameOption[]) => options.find(o => norm(o.name) === norm(text))

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return row[b.length]
}

/** Names that look like a typo of the text: up to 2 letters off (1 for short names), or the same first word. Closest first. */
export function closeSpellings(text: string, options: NameOption[], max = 4): NameOption[] {
  const t = norm(text)
  if (!t) return []
  const limit = t.length <= 4 ? 1 : 2
  return options
    .map(o => {
      const n = norm(o.name)
      const d = Math.min(distance(t, n), distance(t, n.split(' ')[0]))
      return { o, d }
    })
    .filter(x => x.d <= limit)
    .sort((a, b) => a.d - b.d || a.o.name.localeCompare(b.o.name))
    .slice(0, max)
    .map(x => x.o)
}

/** A new name as stored: 'name:<Name>', spaces tidied, at most 40 characters. null when empty. */
export function newGuestId(text: string): string | null {
  const n = text.replace(/\s+/g, ' ').trim().slice(0, 40)
  return n ? GUEST_PREFIX + n : null
}

/** Section hours over the day's limit. */
export const overLimit = (hours: number, limit: number) => hours > limit + 1e-9

/** Work tab section names, for the worker views. */
export const SECTION_NAME: Record<string, string> = Object.fromEntries(SECTIONS.map(s => [s.key, s.name]))

/** A person's lines grouped by Work tab section (in the order given), each with its crew. Lines with no section stay ungrouped. */
export function bySection(tasks: DayTask[], crews: DayCrew[] = []): { section: string | null; name: string | null; people: string[]; tasks: DayTask[] }[] {
  const out: { section: string | null; name: string | null; people: string[]; tasks: DayTask[] }[] = []
  for (const t of tasks) {
    const key = t.section ?? null
    const last = out[out.length - 1]
    if (last && last.section === key) { last.tasks.push(t); continue }
    out.push({ section: key, name: key ? SECTION_NAME[key] ?? key : null, people: crews.find(c => c.section === key)?.people ?? [], tasks: [t] })
  }
  return out
}

/** "about 306 yours · crew total 611": hand work by a crew. Display only; the crew enters one count. */
export const shareNote = (t: DayTask) => (t.share != null ? `about ${t.share.toLocaleString('en-IN')} yours · crew total ${t.plannedUnits.toLocaleString('en-IN')}` : null)
