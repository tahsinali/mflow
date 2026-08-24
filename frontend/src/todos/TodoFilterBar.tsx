import type { TodoFilters, TodoStatus, TodoView } from './types'

const STATUSES: TodoStatus[] = ['not_started', 'in_progress', 'completed']

export default function TodoFilterBar({ view, value, onChange, assignees }: {
  view: TodoView
  value: TodoFilters
  onChange: (f: TodoFilters) => void
  assignees?: { uid: string; name: string }[]
}) {
  return (
    <div className="bg-surface rounded-lg shadow-sm p-2.5 space-y-2">
      <div className="flex items-center border rounded px-2">
        <span className="text-ink-faint text-sm">⌕</span>
        <input className="w-full py-1.5 px-1.5 text-sm outline-none" placeholder="Search title, notes, assignee…"
          value={value.q ?? ''} onChange={e => onChange({ ...value, q: e.target.value })} />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {view === 'all' && (
          <select className="text-xs border rounded-full px-2 py-1 text-ink-soft bg-surface"
            value={value.assignee ?? ''} onChange={e => onChange({ ...value, assignee: e.target.value || undefined })}>
            <option value="">Assignee: anyone</option>
            {(assignees ?? []).map(a => <option key={a.uid} value={a.uid}>{a.name}</option>)}
          </select>
        )}
        <select className="text-xs border rounded-full px-2 py-1 text-ink-soft bg-surface"
          value={value.status?.[0] ?? ''} onChange={e => onChange({ ...value, status: e.target.value ? [e.target.value as TodoStatus] : undefined })}>
          <option value="">Status: all open</option>
          {STATUSES.map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
        </select>
        <input type="date" className="text-xs border rounded-full px-2 py-1 text-ink-soft"
          value={value.from ?? ''} onChange={e => onChange({ ...value, from: e.target.value || undefined })} />
        <input type="date" className="text-xs border rounded-full px-2 py-1 text-ink-soft"
          value={value.to ?? ''} onChange={e => onChange({ ...value, to: e.target.value || undefined })} />
      </div>
      <p className="text-[10px] text-ink-faint leading-tight">Showing open items + completed in last 30 days. Widen the dates to see older.</p>
    </div>
  )
}
