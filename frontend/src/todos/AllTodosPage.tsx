import { useCallback, useEffect, useMemo, useState } from 'react'
import { listTodos, getDirectory, type DirectoryUser } from './api'
import TodoCard from './TodoCard'
import TodoFilterBar from './TodoFilterBar'
import TodoSheet from './TodoSheet'
import { useAuth } from '../auth/AuthContext'
import type { Todo, TodoFilters, TodoStatus } from './types'

const GROUPS: { key: TodoStatus; label: string }[] = [
  { key: 'not_started', label: 'NOT STARTED' },
  { key: 'in_progress', label: 'IN PROGRESS' },
  { key: 'completed', label: 'COMPLETED' },
]

export default function AllTodosPage() {
  const { user } = useAuth()
  const [todos, setTodos] = useState<Todo[]>([])
  const [directory, setDirectory] = useState<DirectoryUser[]>([])
  const [filters, setFilters] = useState<TodoFilters>({})
  const [showCompleted, setShowCompleted] = useState(false)
  const [sheet, setSheet] = useState<{ mode: 'create' | 'edit'; todo?: Todo } | null>(null)
  // The assignee must not delete a task assigned to them — only the creator, or a manager who is not
  // the assignee (oversight). Mirrors the backend canDelete.
  const canDeleteShared = (t: Todo) =>
    t.createdBy === user?.uid
    || ((user?.roles ?? []).some(r => r === 'plant_manager' || r === 'ops_manager') && t.assignedTo !== user?.uid)

  // Fetched once on mount — used both to label TodoFilterBar's assignee <select> and to
  // hydrate each Todo's assigneeName for TodoCard's "👤 name" chip (the API only returns uids).
  useEffect(() => { getDirectory().then(setDirectory).catch(() => setDirectory([])) }, [])

  const load = useCallback(() => { listTodos('all', filters).then(setTodos).catch(() => setTodos([])) }, [filters])
  useEffect(() => { load() }, [load])

  // Derived (not stored) so hydration never races the two independent fetches above —
  // whichever of {todos, directory} arrives second just re-triggers this memo.
  const nameByUid = useMemo(() => new Map(directory.map(u => [u.uid, u.name])), [directory])
  const hydratedTodos = useMemo(
    () => todos.map(t => (t.assignedTo ? { ...t, assigneeName: nameByUid.get(t.assignedTo) ?? t.assigneeName } : t)),
    [todos, nameByUid],
  )

  return (
    <div className="p-3 space-y-3 max-w-xl mx-auto">
      <h1 className="text-lg font-bold text-slate-800">All To-Dos</h1>
      <TodoFilterBar view="all" value={filters} onChange={setFilters} assignees={directory} />
      <button onClick={() => setSheet({ mode: 'create' })} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">+ Add to-do</button>
      {GROUPS.map(g => {
        const items = hydratedTodos.filter(t => t.status === g.key)
        if (g.key === 'completed') {
          return (
            <div key={g.key}>
              <button onClick={() => setShowCompleted(s => !s)} className="w-full text-left px-1 text-xs font-semibold text-slate-500">
                {g.label} {showCompleted ? '▾' : '▸'} <span className="text-slate-400">{items.length} · last 30 days</span>
              </button>
              {showCompleted && <div className="space-y-2 mt-1.5">{items.map(t => <TodoCard key={t._id} todo={t} onTap={() => setSheet({ mode: 'edit', todo: t })} showAssignee />)}</div>}
            </div>
          )
        }
        if (!items.length) return null
        return (
          <div key={g.key}>
            <p className="px-1 mb-1.5 text-xs font-semibold text-slate-500">{g.label} <span className="text-slate-400">{items.length}</span></p>
            <div className="space-y-2">{items.map(t => <TodoCard key={t._id} todo={t} onTap={() => setSheet({ mode: 'edit', todo: t })} showAssignee />)}</div>
          </div>
        )
      })}
      {sheet && <TodoSheet mode={sheet.mode} todo={sheet.todo} defaultScope="shared"
        canDelete={sheet.todo ? canDeleteShared(sheet.todo) : false}
        assignees={directory} onClose={() => setSheet(null)} onSaved={load} />}
    </div>
  )
}
