import { useCallback, useEffect, useMemo, useState } from 'react'
import { listLaunches, addItem, getDirectory, type DirectoryUser } from './launchApi'
import LaunchBoard from './LaunchBoard'
import LaunchItemSheet from './LaunchItemSheet'
import LaunchSheet from './LaunchSheet'
import LaunchFilterBar from './LaunchFilterBar'
import LaunchCalendar from './LaunchCalendar'
import SegmentedControl from '../ui/SegmentedControl'
import { applyFilters, categoriesOf, ownerNamesOf, EMPTY_FILTERS, isItemFiltered, isAnyFiltered, type Filters } from './filter'
import { type Launch, type LaunchItem, type LaunchStage, type LaunchStatus } from './types'

// The Product Launch tracker: every launch in flight, each rendered as its own nine-stage board.
//
// ONE PAGE, NO DETAIL VIEW. A launch has no stage — launch work is genuinely parallel (artwork, lab
// tests and buyer sampling run at once), so any rule that collapses a checklist into one current
// stage lies about where a launch is. The stages are columns on each launch's own board instead.

const TABS: { key: LaunchStatus; label: string }[] = [
  { key: 'active', label: 'Active' },
  { key: 'live', label: 'Live' },
  { key: 'parked', label: 'Parked' },
  { key: 'killed', label: 'Killed' },
]

const LEGEND: { cls: string; label: string }[] = [
  { cls: 'border-good-edge bg-good-band', label: 'complete' },
  { cls: 'border-line bg-surface', label: 'open, not yet due' },
  { cls: 'border-[1.5px] border-warn bg-warn', label: 'something overdue' },
  { cls: 'border-[1.5px] border-bad bg-bad', label: 'something blocked' },
  { cls: 'border-line border-dashed bg-transparent', label: 'not applicable' },
]

export default function LaunchesPage() {
  const [tab, setTab] = useState<LaunchStatus>('active')
  const [launches, setLaunches] = useState<Launch[]>([])
  const [statusCounts, setStatusCounts] = useState<Record<LaunchStatus, number>>({ active: 0, live: 0, parked: 0, killed: 0 })
  const [directory, setDirectory] = useState<DirectoryUser[]>([])
  const [loading, setLoading] = useState(true)
  const [itemSheet, setItemSheet] = useState<{ launch: Launch; item: LaunchItem } | null>(null)
  const [launchSheet, setLaunchSheet] = useState<{ launch?: Launch } | null>(null)
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  // Every launch starts COLLAPSED: the page is a stack of launches and ten tiles each is a wall.
  // The header row alone (counts, badges, target date) is enough to see where a launch stands.
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // Board = "where does this launch stand". Calendar = "what is coming up across everything".
  // Same page, same filters — so "Priya's week" is just the assignee filter with Calendar selected.
  const [view, setView] = useState<'board' | 'calendar'>('board')

  useEffect(() => { getDirectory().then(setDirectory).catch(() => setDirectory([])) }, [])

  const load = useCallback(() => {
    setLoading(true)
    listLaunches(tab)
      .then(r => { setLaunches(r.launches); setStatusCounts(r.statusCounts) })
      .catch(() => setLaunches([]))
      .finally(() => setLoading(false))
  }, [tab])
  useEffect(() => { load() }, [load])

  // Every write returns the WHOLE launch, so splice it straight in for instant feedback (a ticked
  // item repaints its column without a round trip), then reload to refresh the tab counts. A launch
  // whose status moved off this tab drops out; a newly created one is appended.
  const applySaved = (saved: Launch) => {
    setLaunches(ls => {
      if (saved.status !== tab) return ls.filter(l => l._id !== saved._id)
      return ls.some(l => l._id === saved._id) ? ls.map(l => (l._id === saved._id ? saved : l)) : [...ls, saved]
    })
    // Keep any open sheet pointed at the fresh document, not the stale one it was opened with.
    setItemSheet(s => (s && s.launch._id === saved._id ? { ...s, launch: saved } : s))
    setLaunchSheet(s => (s?.launch && s.launch._id === saved._id ? { launch: saved } : s))
    load()
  }

  // Filtering is client-side over the already-loaded tab: the whole point is instant narrowing, and
  // the data is a handful of launches. Options come from the data in use, not a config collection.
  const categories = useMemo(() => categoriesOf(launches), [launches])
  const externalOwners = useMemo(() => ownerNamesOf(launches), [launches])
  const shown = useMemo(() => applyFilters(launches, filters), [launches, filters])
  const itemFiltered = isItemFiltered(filters)
  // While filtering, everything shown is already a match — collapsing those would make search look
  // broken, since the hits are the whole point of having searched.
  const forceOpen = isAnyFiltered(filters)
  const toggle = (id: string) => setExpanded(s => {
    const next = new Set(s)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })

  return (
    <div className="mx-auto max-w-[1400px] p-4">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold tracking-[-0.4px] text-ink">Product Launches</h1>
          <p className="mt-0.5 text-xs font-medium text-ink-soft">
            {statusCounts.active} active · {statusCounts.live} live
          </p>
        </div>
        <div className="flex items-center gap-2">
          {view === 'board' && !forceOpen && !!shown.launches.length && (
            <button onClick={() => setExpanded(expanded.size ? new Set() : new Set(shown.launches.map(l => l._id)))}
              className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-bold text-ink-soft backdrop-blur-lg hover:border-accent hover:text-ink">
              {expanded.size ? 'Collapse all' : 'Expand all'}
            </button>
          )}
          <button onClick={() => setLaunchSheet({})}
            className="rounded-full bg-linear-to-r from-accent to-accent-2 px-4 py-1.5 text-xs font-extrabold text-white">
            + New launch
          </button>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        {/* Darker track than the default: against the glass cards this row sits on, bg-surface-alt
            barely reads as a control, and the selected pill has nothing to stand out from. */}
        <SegmentedControl className="mr-1" track="bg-line" value={view} onChange={setView}
          options={[{ value: 'board', label: 'Board' }, { value: 'calendar', label: 'Calendar' }]} />
        {TABS.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={`rounded-full border px-3 py-1 text-xs font-bold backdrop-blur-lg ${
              tab === t.key ? 'border-transparent bg-linear-to-r from-accent to-accent-2 text-white'
                            : 'border-line bg-surface text-ink-soft'}`}>
            {t.label} <span className="tabular-nums opacity-70">{statusCounts[t.key]}</span>
          </button>
        ))}
      </div>

      {!!launches.length && (
        <LaunchFilterBar value={filters} onChange={setFilters} directory={directory}
          owners={externalOwners} categories={categories} shown={shown.shown} total={shown.total} />
      )}

      {loading && <p className="text-sm text-ink-soft">Loading…</p>}
      {!loading && !launches.length && (
        <p className="rounded-2xl border border-line bg-surface p-6 text-center text-sm text-ink-soft backdrop-blur-lg">
          No {tab} launches.
        </p>
      )}
      {!loading && !!launches.length && !shown.launches.length && (
        <p className="rounded-2xl border border-line bg-surface p-6 text-center text-sm text-ink-soft backdrop-blur-lg">
          Nothing matches these filters.
        </p>
      )}

      {view === 'calendar' && !loading && !!shown.launches.length && (
        <LaunchCalendar launches={shown.launches}
          onItem={(launch, item) => setItemSheet({ launch, item })} />
      )}

      {view === 'board' && shown.launches.map(l => (
        <LaunchBoard key={l._id} launch={l} filtered={itemFiltered}
          open={forceOpen || expanded.has(l._id)} onToggle={() => toggle(l._id)}
          onItem={item => setItemSheet({ launch: l, item })}
          onHeader={() => setLaunchSheet({ launch: l })}
          onAddItem={async (stage: LaunchStage, title: string) => {
            applySaved((await addItem(l._id, { stage, title })).launch)
          }} />
      ))}

      {view === 'board' && !!shown.launches.length && (
        <div className="mt-1 flex flex-wrap items-center gap-4 border-t border-line pt-3.5 text-[11px] font-semibold text-ink-soft">
          {LEGEND.map(l => (
            <span key={l.label} className="flex items-center gap-1.5">
              <i className={`h-3 w-[22px] rounded border ${l.cls}`} />{l.label}
            </span>
          ))}
          <span className="ml-auto font-medium text-ink-faint">click any item to set owner · due date · block reason</span>
        </div>
      )}

      {itemSheet && (
        <LaunchItemSheet launch={itemSheet.launch} item={itemSheet.item} directory={directory}
          onClose={() => setItemSheet(null)} onSaved={applySaved} />
      )}
      {/* The sheet closes ITSELF on save/go-live — onSaved must not close it, or adding an ad-hoc
          item (which saves without finishing) would dismiss the form mid-edit. */}
      {launchSheet && (
        <LaunchSheet launch={launchSheet.launch} directory={directory} categories={categories} onClose={() => setLaunchSheet(null)} onSaved={applySaved} />
      )}
    </div>
  )
}
