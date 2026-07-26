import type { Todo } from './types'

const BAR: Record<string, string> = { high: 'border-red-500', medium: 'border-amber-400', low: 'border-slate-300' }
const PILL: Record<string, string> = {
  high: 'bg-red-100 text-red-700', medium: 'bg-amber-100 text-amber-700', low: 'bg-slate-100 text-slate-500',
}
function dueBadge(t: Todo) {
  if (!t.dueDate) return null
  const due = new Date(t.dueDate); const today = new Date(); today.setHours(0, 0, 0, 0)
  const overdue = t.status !== 'completed' && due < today
  const label = due.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  return <span className={`text-[11px] rounded-full px-2 py-0.5 ${overdue ? 'bg-red-50 text-red-600 font-medium' : 'bg-slate-100 text-slate-600'}`}>
    {overdue ? `⚠ Overdue · ${label}` : `📅 ${label}`}</span>
}

export default function TodoCard({ todo, onTap, showAssignee }: { todo: Todo; onTap: () => void; showAssignee?: boolean }) {
  return (
    <button onClick={onTap} className={`w-full text-left bg-white rounded-lg shadow-sm p-3 border-l-4 ${BAR[todo.priority]}`}>
      <div className="flex justify-between gap-2">
        <p className="font-medium text-sm text-slate-800 leading-snug">{todo.title}</p>
        <span className={`shrink-0 text-[10px] rounded-full px-2 py-0.5 h-fit ${PILL[todo.priority]}`}>{todo.priority.toUpperCase()}</span>
      </div>
      {todo.notes && <p className="text-xs text-slate-500 mt-1 line-clamp-1">{todo.notes}</p>}
      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        {dueBadge(todo)}
        {showAssignee && (todo.assigneeName
          ? <span className="text-[11px] rounded-full px-2 py-0.5 bg-slate-100 text-slate-600">👤 {todo.assigneeName}</span>
          : todo.scope === 'shared' && <span className="text-[11px] rounded-full px-2 py-0.5 bg-slate-100 text-slate-500 italic">Unassigned</span>)}
      </div>
    </button>
  )
}
