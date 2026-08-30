import type { DirectoryUser } from './launchApi'
import { EMPTY_FILTERS, UNASSIGNED, isAnyFiltered, type Filters } from './filter'

// Three filters over the board. They cut on DIFFERENT objects, deliberately:
//   category — a LAUNCH fact (product family), so it hides whole boards.
//   assignee — an ITEM fact, so it thins each board down to one person's tasks.
//   search   — matches a launch (name/channel/category) → the whole board stays; otherwise matches
//              items (title/owner/notes) → only those show. So "pancake" finds a board and
//              "artwork" finds tasks, which is what you mean by each.
const SEL = 'rounded-full border border-line bg-surface px-2.5 py-1 text-xs font-bold text-ink-soft backdrop-blur-lg focus:border-accent focus:outline-none'

export default function LaunchFilterBar({ value, onChange, directory, owners, categories, shown, total }: {
  value: Filters
  onChange: (f: Filters) => void
  directory: DirectoryUser[]
  /** External owner names in use — they have no directory entry, so they'd be unfilterable otherwise. */
  owners: string[]
  categories: string[]
  shown: number
  total: number
}) {
  const set = (patch: Partial<Filters>) => onChange({ ...value, ...patch })
  const uids = new Set(directory.map(u => u.uid))

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <input value={value.q} onChange={e => set({ q: e.target.value })}
        placeholder="Search launches and tasks…"
        className="min-w-[180px] flex-1 rounded-full border border-line bg-surface px-3.5 py-1.5 text-xs font-semibold text-ink placeholder:text-ink-faint backdrop-blur-lg focus:border-accent focus:outline-none" />

      <select className={SEL} value={value.assignee} onChange={e => set({ assignee: e.target.value })}>
        <option value="">Anyone</option>
        <option value={UNASSIGNED}>Unassigned</option>
        {directory.map(u => <option key={u.uid} value={u.uid}>{u.name}</option>)}
        {/* External owners are stored by name only, so they filter by name. */}
        {owners.filter(n => !uids.has(n)).map(n => <option key={n} value={n}>{n}</option>)}
      </select>

      <select className={SEL} value={value.category} onChange={e => set({ category: e.target.value })}>
        <option value="">All categories</option>
        {categories.map(c => <option key={c} value={c}>{c}</option>)}
      </select>

      {isAnyFiltered(value) && (
        <>
          <span className="text-[11px] font-semibold text-ink-soft">
            {shown} of {total} {total === 1 ? 'task' : 'tasks'}
          </span>
          <button onClick={() => onChange(EMPTY_FILTERS)}
            className="rounded-full border border-line px-2.5 py-1 text-[11px] font-bold text-ink-soft hover:border-accent hover:text-ink">
            Clear
          </button>
        </>
      )}
    </div>
  )
}
