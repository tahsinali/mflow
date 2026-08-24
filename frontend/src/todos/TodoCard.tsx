import type { Todo } from './types'

const BAR: Record<string, string> = { high: 'border-bad', medium: 'border-warn', low: 'border-line' }
const PILL: Record<string, string> = {
  high: 'bg-bad-soft text-bad', medium: 'bg-warn-soft text-warn', low: 'bg-surface-alt text-ink-soft',
}
function dueBadge(t: Todo) {
  if (!t.dueDate) return null
  const due = new Date(t.dueDate); const today = new Date(); today.setHours(0, 0, 0, 0)
  const overdue = t.status !== 'completed' && due < today
  const label = due.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  return <span className={`text-[11px] rounded-full px-2 py-0.5 ${overdue ? 'bg-bad-soft text-bad font-medium' : 'bg-surface-alt text-ink-soft'}`}>
    {overdue ? `⚠ Overdue · ${label}` : `📅 ${label}`}</span>
}

export default function TodoCard({ todo, onTap, showAssignee }: { todo: Todo; onTap: () => void; showAssignee?: boolean }) {
  return (
    <button onClick={onTap} className={`w-full text-left bg-surface rounded-lg shadow-sm p-3 border-l-4 ${BAR[todo.priority]}`}>
      <div className="flex justify-between gap-2">
        <p className="font-medium text-sm text-ink leading-snug">{todo.title}</p>
        <span className={`shrink-0 text-[10px] rounded-full px-2 py-0.5 h-fit ${PILL[todo.priority]}`}>{todo.priority.toUpperCase()}</span>
      </div>
      {todo.notes && <p className="text-xs text-ink-soft mt-1 line-clamp-1">{todo.notes}</p>}
      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        {dueBadge(todo)}
        {showAssignee && (todo.assigneeName
          ? <span className="text-[11px] rounded-full px-2 py-0.5 bg-surface-alt text-ink-soft">👤 {todo.assigneeName}</span>
          : todo.scope === 'shared' && <span className="text-[11px] rounded-full px-2 py-0.5 bg-surface-alt text-ink-soft italic">Unassigned</span>)}
      </div>
    </button>
  )
}
